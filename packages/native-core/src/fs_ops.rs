// SPDX-License-Identifier: AGPL-3.0-only
//! Symlink-safe, cycle-safe, byte-preserving file and directory copy operations.

use std::collections::HashSet;
use std::fs::{self, File};
use std::io::{self, Read, Write};
use std::path::{Component, Path, PathBuf};

use crate::json::JsonValue;

const COPY_BUF_SIZE: usize = 64 * 1024;
const MAX_COPY_DEPTH: usize = 128;

#[derive(Debug, Default, Clone, Copy)]
pub struct CopyStats {
    pub files_copied: u64,
    pub bytes_copied: u64,
}

/// Resolve a path to its canonical form even when the leaf (or several trailing segments)
/// does not exist yet, by canonicalizing the deepest existing ancestor and normalizing the rest.
fn canonicalize_loose(path: &Path) -> Result<PathBuf, String> {
    let abs = if path.is_absolute() {
        path.to_path_buf()
    } else {
        std::env::current_dir()
            .map_err(|e| format!("Failed to get current directory: {e}"))?
            .join(path)
    };

    // Normalize lexical `.` and `..` first when walking upward
    let mut existing = abs.as_path();
    let mut tail: Vec<std::ffi::OsString> = Vec::new();

    while !existing.exists() {
        if let Some(name) = existing.file_name() {
            tail.push(name.to_os_string());
        } else {
            break;
        }
        match existing.parent() {
            Some(p) => existing = p,
            None => break,
        }
    }

    let mut base = if existing.exists() {
        fs::canonicalize(existing)
            .map_err(|e| format!("Failed to canonicalize '{}': {}", existing.display(), e))?
    } else {
        existing.to_path_buf()
    };

    for seg in tail.into_iter().rev() {
        if seg == "." {
            continue;
        }
        if seg == ".." {
            base.pop();
        } else {
            base.push(seg);
        }
    }

    // Final lexical cleanup for any remaining relative components
    let mut clean = PathBuf::new();
    for comp in base.components() {
        match comp {
            Component::CurDir => {}
            Component::ParentDir => {
                clean.pop();
            }
            other => clean.push(other.as_os_str()),
        }
    }
    Ok(clean)
}

fn copy_file_raw_bytes(src: &Path, dst: &Path, overwrite: bool) -> Result<u64, String> {
    if let Ok(dst_meta) = fs::symlink_metadata(dst) {
        if !overwrite {
            return Err(format!(
                "Destination '{}' already exists and overwrite is false",
                dst.display()
            ));
        }
        if dst_meta.file_type().is_symlink() {
            // Never write through an existing symlink at the destination
            fs::remove_file(dst).map_err(|e| {
                format!(
                    "Failed to remove existing symlink at '{}': {}",
                    dst.display(),
                    e
                )
            })?;
        } else if dst_meta.is_dir() {
            return Err(format!(
                "Cannot overwrite directory '{}' with file '{}'",
                dst.display(),
                src.display()
            ));
        }
    }

    if let Some(parent) = dst.parent() {
        if !parent.as_os_str().is_empty() && !parent.exists() {
            fs::create_dir_all(parent).map_err(|e| {
                format!(
                    "Failed to create parent directory '{}': {}",
                    parent.display(),
                    e
                )
            })?;
        }
    }

    let src_meta = fs::metadata(src)
        .map_err(|e| format!("Failed to stat source file '{}': {}", src.display(), e))?;
    let mut reader = File::open(src)
        .map_err(|e| format!("Failed to open source file '{}': {}", src.display(), e))?;
    let mut writer = File::create(dst)
        .map_err(|e| format!("Failed to create destination file '{}': {}", dst.display(), e))?;

    let mut buf = vec![0u8; COPY_BUF_SIZE];
    let mut total: u64 = 0;

    loop {
        match reader.read(&mut buf) {
            Ok(0) => break,
            Ok(n) => {
                writer.write_all(&buf[..n]).map_err(|e| {
                    format!("Failed to write destination '{}': {}", dst.display(), e)
                })?;
                total += n as u64;
            }
            Err(e) if e.kind() == io::ErrorKind::Interrupted => continue,
            Err(e) => {
                return Err(format!("Failed to read source '{}': {}", src.display(), e));
            }
        }
    }

    writer
        .flush()
        .map_err(|e| format!("Failed to flush destination '{}': {}", dst.display(), e))?;

    // Best-effort permission preservation
    let _ = fs::set_permissions(dst, src_meta.permissions());

    Ok(total)
}

fn copy_dir_recursive(
    src_dir: &Path,
    dst_dir: &Path,
    canonical_src_root: &Path,
    overwrite: bool,
    depth: usize,
    visited_dirs: &mut HashSet<PathBuf>,
    stats: &mut CopyStats,
) -> Result<(), String> {
    if depth > MAX_COPY_DEPTH {
        return Err("Maximum directory copy depth exceeded".to_string());
    }

    if let Ok(dst_meta) = fs::symlink_metadata(dst_dir) {
        if !overwrite {
            return Err(format!(
                "Destination '{}' already exists and overwrite is false",
                dst_dir.display()
            ));
        }
        if dst_meta.file_type().is_symlink() || !dst_meta.is_dir() {
            return Err(format!(
                "Cannot overwrite non-directory '{}' with directory '{}'",
                dst_dir.display(),
                src_dir.display()
            ));
        }
    } else {
        fs::create_dir_all(dst_dir).map_err(|e| {
            format!(
                "Failed to create destination directory '{}': {}",
                dst_dir.display(),
                e
            )
        })?;
    }

    let entries = fs::read_dir(src_dir)
        .map_err(|e| format!("Failed to read directory '{}': {}", src_dir.display(), e))?;

    for entry in entries {
        let entry =
            entry.map_err(|e| format!("Failed to read entry in '{}': {}", src_dir.display(), e))?;
        let child_src = entry.path();
        let child_dst = dst_dir.join(entry.file_name());

        let sym_meta = fs::symlink_metadata(&child_src)
            .map_err(|e| format!("Failed to stat '{}': {}", child_src.display(), e))?;
        let ft = sym_meta.file_type();

        if ft.is_symlink() {
            // Symlink-safe: resolve target and verify it stays inside canonical_src_root and is not cyclic
            let Ok(canon_target) = fs::canonicalize(&child_src) else {
                continue; // broken symlink -> skip safely
            };
            if !canon_target.starts_with(canonical_src_root) {
                continue; // never follow symlink escaping outside source tree
            }
            let Ok(target_meta) = fs::metadata(&canon_target) else {
                continue;
            };
            if target_meta.is_dir() {
                if !visited_dirs.insert(canon_target.clone()) {
                    continue; // cycle detected -> skip safely
                }
                copy_dir_recursive(
                    &canon_target,
                    &child_dst,
                    canonical_src_root,
                    overwrite,
                    depth + 1,
                    visited_dirs,
                    stats,
                )?;
            } else if target_meta.is_file() {
                let bytes = copy_file_raw_bytes(&canon_target, &child_dst, overwrite)?;
                stats.files_copied += 1;
                stats.bytes_copied += bytes;
            }
        } else if ft.is_dir() {
            let canon_child = fs::canonicalize(&child_src)
                .map_err(|e| format!("Failed to canonicalize '{}': {}", child_src.display(), e))?;
            if !visited_dirs.insert(canon_child) {
                continue;
            }
            copy_dir_recursive(
                &child_src,
                &child_dst,
                canonical_src_root,
                overwrite,
                depth + 1,
                visited_dirs,
                stats,
            )?;
        } else if ft.is_file() {
            let bytes = copy_file_raw_bytes(&child_src, &child_dst, overwrite)?;
            stats.files_copied += 1;
            stats.bytes_copied += bytes;
        }
    }

    Ok(())
}

pub fn copy_path(source: &Path, destination: &Path, overwrite: bool) -> Result<CopyStats, String> {
    let src_sym = fs::symlink_metadata(source)
        .map_err(|e| format!("Source '{}' does not exist or cannot be read: {}", source.display(), e))?;

    let canonical_src = fs::canonicalize(source)
        .map_err(|e| format!("Failed to resolve source '{}': {}", source.display(), e))?;
    let canonical_dst = canonicalize_loose(destination)?;

    // Reject copying into self or any descendant of source
    if canonical_dst == canonical_src || canonical_dst.starts_with(&canonical_src) {
        return Err(format!(
            "Cannot copy '{}' into itself or its descendant '{}'",
            source.display(),
            destination.display()
        ));
    }

    // Check top-level overwrite guard before modifying anything
    if !overwrite && fs::symlink_metadata(destination).is_ok() {
        return Err(format!(
            "Destination '{}' already exists and overwrite is false",
            destination.display()
        ));
    }

    let resolved_meta = if src_sym.file_type().is_symlink() {
        fs::metadata(&canonical_src)
            .map_err(|e| format!("Failed to resolve symlink target '{}': {}", source.display(), e))?
    } else {
        src_sym
    };

    let mut stats = CopyStats::default();
    if resolved_meta.is_file() {
        let bytes = copy_file_raw_bytes(&canonical_src, destination, overwrite)?;
        stats.files_copied = 1;
        stats.bytes_copied = bytes;
    } else if resolved_meta.is_dir() {
        let mut visited = HashSet::new();
        visited.insert(canonical_src.clone());
        copy_dir_recursive(
            &canonical_src,
            destination,
            &canonical_src,
            overwrite,
            0,
            &mut visited,
            &mut stats,
        )?;
    } else {
        return Err(format!(
            "Unsupported source file type for '{}'",
            source.display()
        ));
    }

    Ok(stats)
}

pub fn handle_copy_path(params: &JsonValue) -> Result<JsonValue, String> {
    let source = params
        .get("source")
        .and_then(JsonValue::as_str)
        .ok_or_else(|| "Missing required string parameter 'source'".to_string())?;
    let destination = params
        .get("destination")
        .and_then(JsonValue::as_str)
        .ok_or_else(|| "Missing required string parameter 'destination'".to_string())?;
    let overwrite = params
        .get("overwrite")
        .and_then(JsonValue::as_bool)
        .unwrap_or(false);

    let stats = copy_path(Path::new(source), Path::new(destination), overwrite)?;
    Ok(JsonValue::object(vec![
        ("filesCopied", JsonValue::from(stats.files_copied)),
        ("bytesCopied", JsonValue::from(stats.bytes_copied)),
    ]))
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::time::{SystemTime, UNIX_EPOCH};

    fn unique_temp_dir(prefix: &str) -> PathBuf {
        let nanos = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .unwrap()
            .as_nanos();
        let dir = std::env::temp_dir().join(format!("{prefix}-{nanos}"));
        fs::create_dir_all(&dir).unwrap();
        dir
    }

    #[test]
    fn preserves_non_utf8_binary_bytes_identically() {
        let root = unique_temp_dir("kalynt-copy-bin");
        let src = root.join("payload.dat");
        let dst = root.join("payload-copy.dat");

        // All 256 byte values repeated, heavily featuring invalid UTF-8 sequences 0x80..=0xFF
        let mut payload = Vec::with_capacity(80_000);
        for _ in 0..312 {
            for b in 0u8..=255u8 {
                payload.push(b);
            }
        }
        fs::write(&src, &payload).unwrap();

        let stats = copy_path(&src, &dst, false).unwrap();
        assert_eq!(stats.files_copied, 1);
        assert_eq!(stats.bytes_copied, payload.len() as u64);

        let copied = fs::read(&dst).unwrap();
        assert_eq!(copied, payload);

        // Overwrite false must reject existing destination
        assert!(copy_path(&src, &dst, false).is_err());

        // Overwrite true must succeed
        let stats2 = copy_path(&src, &dst, true).unwrap();
        assert_eq!(stats2.bytes_copied, payload.len() as u64);

        let _ = fs::remove_dir_all(&root);
    }

    #[test]
    fn rejects_copying_into_self_or_descendant() {
        let root = unique_temp_dir("kalynt-copy-self");
        let src = root.join("dir");
        fs::create_dir_all(src.join("nested")).unwrap();
        fs::write(src.join("nested/a.bin"), [0xFFu8, 0xFE, 0x00, 0x80]).unwrap();

        assert!(copy_path(&src, &src, true).is_err());
        assert!(copy_path(&src, &src.join("child"), false).is_err());
        assert!(copy_path(&src, &src.join("nested/deep/copy"), false).is_err());

        let dst = root.join("dir-copy");
        let stats = copy_path(&src, &dst, false).unwrap();
        assert_eq!(stats.files_copied, 1);
        assert_eq!(fs::read(dst.join("nested/a.bin")).unwrap(), vec![0xFF, 0xFE, 0x00, 0x80]);

        let _ = fs::remove_dir_all(&root);
    }

    #[cfg(unix)]
    #[test]
    fn handles_symlink_cycle_and_escaping_symlink_safely() {
        use std::os::unix::fs::symlink;

        let root = unique_temp_dir("kalynt-copy-sym");
        let outside = unique_temp_dir("kalynt-copy-outside");
        fs::write(outside.join("secret.txt"), b"outside").unwrap();

        let src = root.join("src");
        fs::create_dir_all(src.join("sub")).unwrap();
        fs::write(src.join("sub/file.bin"), [0x80u8, 0x81, 0xFF]).unwrap();
        // Cycle symlink pointing back to src
        symlink(&src, src.join("sub/loop")).unwrap();
        // Escaping symlink pointing outside src
        symlink(outside.join("secret.txt"), src.join("escape.txt")).unwrap();

        let dst = root.join("dst");
        let stats = copy_path(&src, &dst, false).unwrap();
        assert_eq!(stats.files_copied, 1);
        assert!(!dst.join("escape.txt").exists());
        assert!(!dst.join("sub/loop").exists());
        assert_eq!(fs::read(dst.join("sub/file.bin")).unwrap(), vec![0x80, 0x81, 0xFF]);

        let _ = fs::remove_dir_all(&root);
        let _ = fs::remove_dir_all(&outside);
    }
}
