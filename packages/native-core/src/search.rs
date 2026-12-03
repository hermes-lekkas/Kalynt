// SPDX-License-Identifier: AGPL-3.0-only
//! Multi-threaded workspace text search with binary detection, oversize guards, and whole-word support.

use std::fs::File;
use std::io::{self, Read};
use std::path::Path;
use std::sync::atomic::{AtomicBool, AtomicUsize, Ordering};
use std::sync::Mutex;
use std::thread;

use crate::glob::{default_excludes, walk_workspace};
use crate::json::JsonValue;

const BINARY_PROBE_BYTES: usize = 8192;
const DEFAULT_MAX_RESULTS: usize = 2000;
const MAX_RESULTS_UPPER: usize = 10_000;
const DEFAULT_MAX_FILE_BYTES: u64 = 4_000_000;
const MAX_LINE_TEXT_CHARS: usize = 512;

#[derive(Debug, Clone)]
pub struct SearchMatch {
    pub file: String,
    pub line: usize,
    pub column: usize,
    pub match_length: usize,
    pub line_text: String,
}

#[derive(Debug)]
enum ReadOutcome {
    Text(String),
    Binary,
    Oversize,
    Unreadable,
}

fn read_text_file_guarded(path: &Path, expected_size: u64, max_bytes: u64) -> ReadOutcome {
    if expected_size > max_bytes {
        return ReadOutcome::Oversize;
    }

    let mut file = match File::open(path) {
        Ok(f) => f,
        Err(_) => return ReadOutcome::Unreadable,
    };

    // Probe first 8192 bytes for NUL byte before reading the rest of the file.
    let probe_cap = (max_bytes.min(BINARY_PROBE_BYTES as u64)) as usize;
    let mut probe = vec![0u8; probe_cap];
    let mut probe_len = 0usize;
    while probe_len < probe_cap {
        match file.read(&mut probe[probe_len..]) {
            Ok(0) => break,
            Ok(n) => probe_len += n,
            Err(e) if e.kind() == io::ErrorKind::Interrupted => continue,
            Err(_) => return ReadOutcome::Unreadable,
        }
    }

    if probe[..probe_len].contains(&0u8) {
        return ReadOutcome::Binary;
    }

    let initial_cap = (expected_size.min(max_bytes) as usize).max(probe_len);
    let mut buf = Vec::with_capacity(initial_cap);
    buf.extend_from_slice(&probe[..probe_len]);

    let limit = max_bytes as usize;
    let mut chunk = [0u8; 65536];
    loop {
        match file.read(&mut chunk) {
            Ok(0) => break,
            Ok(n) => {
                if buf.len().saturating_add(n) > limit {
                    return ReadOutcome::Oversize;
                }
                buf.extend_from_slice(&chunk[..n]);
            }
            Err(e) if e.kind() == io::ErrorKind::Interrupted => continue,
            Err(_) => return ReadOutcome::Unreadable,
        }
    }

    match String::from_utf8(buf) {
        Ok(s) => ReadOutcome::Text(s),
        Err(err) => ReadOutcome::Text(String::from_utf8_lossy(err.as_bytes()).into_owned()),
    }
}

#[inline]
fn is_word_char(c: char) -> bool {
    c.is_alphanumeric() || c == '_'
}

fn check_whole_word(line: &str, start_byte: usize, end_byte: usize) -> bool {
    if start_byte > 0 {
        if let Some(prev) = line[..start_byte].chars().next_back() {
            if is_word_char(prev) {
                return false;
            }
        }
    }
    if end_byte < line.len() {
        if let Some(next) = line[end_byte..].chars().next() {
            if is_word_char(next) {
                return false;
            }
        }
    }
    true
}

fn format_line_snippet(line: &str, match_start_byte: usize, match_end_byte: usize) -> String {
    if line.len() <= MAX_LINE_TEXT_CHARS {
        return line.to_string();
    }
    let char_count = line.chars().count();
    if char_count <= MAX_LINE_TEXT_CHARS {
        return line.to_string();
    }

    // Center a window around the match so long minified lines stay bounded and preserve context
    let match_char_start = line[..match_start_byte].chars().count();
    let match_char_len = line[match_start_byte..match_end_byte].chars().count();
    let context = MAX_LINE_TEXT_CHARS.saturating_sub(match_char_len) / 2;
    let win_start = match_char_start.saturating_sub(context);
    let win_end = (win_start + MAX_LINE_TEXT_CHARS).min(char_count);

    line.chars()
        .skip(win_start)
        .take(win_end - win_start)
        .collect()
}

/// Fast ASCII case-insensitive substring search returning byte offsets within `haystack`.
fn find_ascii_ci(haystack: &[u8], needle_lower: &[u8], from: usize) -> Option<usize> {
    let nlen = needle_lower.len();
    if nlen == 0 || haystack.len() < from + nlen {
        return None;
    }
    let first_lo = needle_lower[0];
    let first_hi = first_lo.to_ascii_uppercase();
    let limit = haystack.len() - nlen;
    let mut i = from;
    while i <= limit {
        let b = haystack[i];
        if b == first_lo || b == first_hi {
            if haystack[i..i + nlen].eq_ignore_ascii_case(needle_lower) {
                return Some(i);
            }
        }
        i += 1;
    }
    None
}

fn search_in_text(
    rel_path: &str,
    content: &str,
    pattern: &str,
    pattern_lower: &str,
    pattern_is_ascii: bool,
    pattern_char_len: usize,
    case_sensitive: bool,
    whole_word: bool,
    remaining_budget: usize,
    out: &mut Vec<SearchMatch>,
) -> bool {
    let mut hit_limit = false;
    let needle_bytes = pattern_lower.as_bytes();

    for (line_idx, raw_line) in content.split('\n').enumerate() {
        let line = raw_line.strip_suffix('\r').unwrap_or(raw_line);
        if line.is_empty() {
            continue;
        }

        if case_sensitive {
            let mut offset = 0usize;
            while let Some(rel) = line[offset..].find(pattern) {
                let start = offset + rel;
                let end = start + pattern.len();
                if !whole_word || check_whole_word(line, start, end) {
                    if out.len() >= remaining_budget {
                        hit_limit = true;
                        break;
                    }
                    let col = line[..start].chars().count() + 1;
                    out.push(SearchMatch {
                        file: rel_path.to_string(),
                        line: line_idx + 1,
                        column: col,
                        match_length: pattern_char_len,
                        line_text: format_line_snippet(line, start, end),
                    });
                }
                offset = start + pattern.len().max(1);
                if offset > line.len() {
                    break;
                }
            }
        } else if pattern_is_ascii {
            let line_bytes = line.as_bytes();
            let mut offset = 0usize;
            while let Some(start) = find_ascii_ci(line_bytes, needle_bytes, offset) {
                let end = start + needle_bytes.len();
                // ASCII needle can only match at valid UTF-8 char boundaries
                if line.is_char_boundary(start) && line.is_char_boundary(end) {
                    if !whole_word || check_whole_word(line, start, end) {
                        if out.len() >= remaining_budget {
                            hit_limit = true;
                            break;
                        }
                        let col = line[..start].chars().count() + 1;
                        out.push(SearchMatch {
                            file: rel_path.to_string(),
                            line: line_idx + 1,
                            column: col,
                            match_length: pattern_char_len,
                            line_text: format_line_snippet(line, start, end),
                        });
                    }
                }
                offset = start + needle_bytes.len().max(1);
                if offset > line_bytes.len() {
                    break;
                }
            }
        } else {
            // Full Unicode case-insensitive search
            let line_lower = line.to_lowercase();
            let mut offset = 0usize;
            while let Some(rel) = line_lower[offset..].find(pattern_lower) {
                let start = offset + rel;
                let end = start + pattern_lower.len();
                if !whole_word || check_whole_word(&line_lower, start, end) {
                    if out.len() >= remaining_budget {
                        hit_limit = true;
                        break;
                    }
                    let col = line_lower[..start].chars().count() + 1;
                    out.push(SearchMatch {
                        file: rel_path.to_string(),
                        line: line_idx + 1,
                        column: col,
                        match_length: pattern_char_len,
                        line_text: if line.chars().count() <= MAX_LINE_TEXT_CHARS {
                            line.to_string()
                        } else {
                            line.chars().take(MAX_LINE_TEXT_CHARS).collect()
                        },
                    });
                }
                offset = start + pattern_lower.len().max(1);
                if offset > line_lower.len() {
                    break;
                }
            }
        }

        if hit_limit {
            break;
        }
    }

    hit_limit
}

pub fn handle_search(params: &JsonValue) -> Result<JsonValue, String> {
    let root_str = params
        .get("root")
        .and_then(JsonValue::as_str)
        .ok_or_else(|| "Missing required string parameter 'root'".to_string())?;
    let pattern = params
        .get("pattern")
        .and_then(JsonValue::as_str)
        .ok_or_else(|| "Missing required string parameter 'pattern'".to_string())?;

    if pattern.is_empty() {
        return Ok(JsonValue::object(vec![
            ("matches", JsonValue::Array(Vec::new())),
            ("filesSearched", JsonValue::from(0usize)),
            ("skippedOversize", JsonValue::from(0usize)),
            ("skippedBinary", JsonValue::from(0usize)),
            ("truncated", JsonValue::from(false)),
        ]));
    }

    let file_pattern = params.get("filePattern").and_then(JsonValue::as_str);
    let excludes = params
        .get("exclude")
        .and_then(JsonValue::as_string_vec)
        .unwrap_or_else(default_excludes);
    let case_sensitive = params
        .get("caseSensitive")
        .and_then(JsonValue::as_bool)
        .unwrap_or(false);
    let whole_word = params
        .get("wholeWord")
        .and_then(JsonValue::as_bool)
        .unwrap_or(false);
    let max_results = params
        .get("maxResults")
        .and_then(JsonValue::as_usize)
        .unwrap_or(DEFAULT_MAX_RESULTS)
        .clamp(1, MAX_RESULTS_UPPER);
    let max_file_bytes = params
        .get("maxFileBytes")
        .and_then(JsonValue::as_u64)
        .unwrap_or(DEFAULT_MAX_FILE_BYTES);

    let mut walked = walk_workspace(Path::new(root_str), &excludes, file_pattern)?;
    // Sort deterministically so truncation yields stable results across runs
    walked.sort_by(|a, b| a.rel_path.cmp(&b.rel_path));

    let pattern_lower = pattern.to_lowercase();
    let pattern_is_ascii = pattern.is_ascii();
    let pattern_char_len = pattern.chars().count();

    let next_idx = AtomicUsize::new(0);
    let files_searched = AtomicUsize::new(0);
    let skipped_oversize = AtomicUsize::new(0);
    let skipped_binary = AtomicUsize::new(0);
    let global_matches = AtomicUsize::new(0);
    let truncated = AtomicBool::new(false);
    let all_matches: Mutex<Vec<SearchMatch>> = Mutex::new(Vec::new());

    let num_threads = thread::available_parallelism()
        .map(|n| n.get())
        .unwrap_or(4)
        .clamp(1, 16)
        .min(walked.len().max(1));

    thread::scope(|s| {
        for _ in 0..num_threads {
            let walked_ref = &walked;
            let next_ref = &next_idx;
            let searched_ref = &files_searched;
            let oversize_ref = &skipped_oversize;
            let binary_ref = &skipped_binary;
            let global_ref = &global_matches;
            let trunc_ref = &truncated;
            let out_ref = &all_matches;
            let pat_lower_ref = pattern_lower.as_str();

            s.spawn(move || {
                let mut local_matches = Vec::new();
                loop {
                    if trunc_ref.load(Ordering::Relaxed) {
                        break;
                    }
                    let idx = next_ref.fetch_add(1, Ordering::Relaxed);
                    if idx >= walked_ref.len() {
                        break;
                    }

                    let file = &walked_ref[idx];
                    match read_text_file_guarded(&file.abs_path, file.size, max_file_bytes) {
                        ReadOutcome::Oversize => {
                            oversize_ref.fetch_add(1, Ordering::Relaxed);
                        }
                        ReadOutcome::Binary => {
                            binary_ref.fetch_add(1, Ordering::Relaxed);
                        }
                        ReadOutcome::Unreadable => {}
                        ReadOutcome::Text(content) => {
                            searched_ref.fetch_add(1, Ordering::Relaxed);
                            let before = local_matches.len();
                            let already = global_ref.load(Ordering::Relaxed);
                            if already >= max_results {
                                trunc_ref.store(true, Ordering::Relaxed);
                                break;
                            }
                            let remaining = max_results.saturating_sub(already) + 1;
                            let budget = before + remaining;
                            let hit = search_in_text(
                                &file.rel_path,
                                &content,
                                pattern,
                                pat_lower_ref,
                                pattern_is_ascii,
                                pattern_char_len,
                                case_sensitive,
                                whole_word,
                                budget,
                                &mut local_matches,
                            );
                            let added = local_matches.len() - before;
                            if added > 0 {
                                let new_total =
                                    global_ref.fetch_add(added, Ordering::Relaxed) + added;
                                if new_total > max_results || hit {
                                    trunc_ref.store(true, Ordering::Relaxed);
                                }
                            } else if hit {
                                trunc_ref.store(true, Ordering::Relaxed);
                            }
                        }
                    }
                }

                if !local_matches.is_empty() {
                    out_ref.lock().unwrap().extend(local_matches);
                }
            });
        }
    });

    let mut matches = all_matches.into_inner().unwrap();
    matches.sort_by(|a, b| {
        a.file
            .cmp(&b.file)
            .then_with(|| a.line.cmp(&b.line))
            .then_with(|| a.column.cmp(&b.column))
    });

    let mut is_truncated = truncated.load(Ordering::Relaxed);
    if matches.len() > max_results {
        matches.truncate(max_results);
        is_truncated = true;
    }

    let json_matches: Vec<JsonValue> = matches
        .into_iter()
        .map(|m| {
            JsonValue::object(vec![
                ("file", JsonValue::from(m.file)),
                ("line", JsonValue::from(m.line)),
                ("column", JsonValue::from(m.column)),
                ("matchLength", JsonValue::from(m.match_length)),
                ("lineText", JsonValue::from(m.line_text)),
            ])
        })
        .collect();

    Ok(JsonValue::object(vec![
        ("matches", JsonValue::Array(json_matches)),
        (
            "filesSearched",
            JsonValue::from(files_searched.load(Ordering::Relaxed)),
        ),
        (
            "skippedOversize",
            JsonValue::from(skipped_oversize.load(Ordering::Relaxed)),
        ),
        (
            "skippedBinary",
            JsonValue::from(skipped_binary.load(Ordering::Relaxed)),
        ),
        ("truncated", JsonValue::from(is_truncated)),
    ]))
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::fs;
    use std::time::{SystemTime, UNIX_EPOCH};

    #[test]
    fn search_large_1_6mb_file_and_skip_binary_and_oversize() {
        let nanos = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .unwrap()
            .as_nanos();
        let root = std::env::temp_dir().join(format!("kalynt-search-test-{nanos}"));
        fs::create_dir_all(&root).unwrap();

        // > 1.5MB file (~1.65 MB) with needle near the end
        let mut large = String::with_capacity(1_700_000);
        for i in 0..32_000 {
            large.push_str(&format!("const line_{i} = 'padding content for search benchmark';\n"));
        }
        large.push_str("export const KALYNT_LARGE_NEEDLE = 42;\n");
        assert!(large.len() > 1_500_000);
        fs::write(root.join("large.ts"), &large).unwrap();

        // Binary file with NUL byte inside first 8 KiB
        let mut bin = vec![b'K', b'A', b'L', b'Y', b'N', b'T', 0x00, 0xFF, 0xFE];
        bin.extend_from_slice(b"KALYNT_LARGE_NEEDLE");
        fs::write(root.join("binary.dat"), &bin).unwrap();

        // Oversize file (> default 4MB when tested with custom maxFileBytes = 2_000_000)
        let huge = "x".repeat(2_100_000);
        fs::write(root.join("huge.txt"), &huge).unwrap();

        let res = handle_search(&JsonValue::object(vec![
            ("root", JsonValue::from(root.to_string_lossy().to_string())),
            ("pattern", JsonValue::from("kalynt_large_needle")),
            ("caseSensitive", JsonValue::from(false)),
            ("wholeWord", JsonValue::from(true)),
            ("maxFileBytes", JsonValue::from(2_000_000u64)),
        ]))
        .unwrap();

        let _ = fs::remove_dir_all(&root);

        let matches = res.get("matches").and_then(JsonValue::as_array).unwrap();
        assert_eq!(matches.len(), 1);
        assert_eq!(matches[0].get("file").and_then(JsonValue::as_str), Some("large.ts"));
        assert_eq!(matches[0].get("line").and_then(JsonValue::as_usize), Some(32_001));
        assert_eq!(matches[0].get("column").and_then(JsonValue::as_usize), Some(14));
        assert_eq!(matches[0].get("matchLength").and_then(JsonValue::as_usize), Some(19));
        assert_eq!(res.get("filesSearched").and_then(JsonValue::as_usize), Some(1));
        assert_eq!(res.get("skippedBinary").and_then(JsonValue::as_usize), Some(1));
        assert_eq!(res.get("skippedOversize").and_then(JsonValue::as_usize), Some(1));
        assert_eq!(res.get("truncated").and_then(JsonValue::as_bool), Some(false));
    }

    #[cfg(unix)]
    #[test]
    fn search_blocks_symlink_escape_and_symlink_cycle() {
        use std::os::unix::fs::symlink;

        let nanos = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .unwrap()
            .as_nanos();
        let root = std::env::temp_dir().join(format!("kalynt-search-sym-{nanos}"));
        let outside = std::env::temp_dir().join(format!("kalynt-search-out-{nanos}"));
        fs::create_dir_all(root.join("sub")).unwrap();
        fs::create_dir_all(&outside).unwrap();

        fs::write(root.join("sub/inside.ts"), "const SECRET_TOKEN = 'inside';\n").unwrap();
        fs::write(outside.join("outside.ts"), "const SECRET_TOKEN = 'outside';\n").unwrap();
        symlink(outside.join("outside.ts"), root.join("escape.ts")).unwrap();
        symlink(&root, root.join("sub/cycle")).unwrap();

        let res = handle_search(&JsonValue::object(vec![
            ("root", JsonValue::from(root.to_string_lossy().to_string())),
            ("pattern", JsonValue::from("SECRET_TOKEN")),
        ]))
        .unwrap();

        let _ = fs::remove_dir_all(&root);
        let _ = fs::remove_dir_all(&outside);

        let matches = res.get("matches").and_then(JsonValue::as_array).unwrap();
        assert_eq!(matches.len(), 1);
        assert_eq!(matches[0].get("file").and_then(JsonValue::as_str), Some("sub/inside.ts"));
    }
}
