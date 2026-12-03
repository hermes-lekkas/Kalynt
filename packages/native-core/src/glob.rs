// SPDX-License-Identifier: AGPL-3.0-only
//! Linear/DP zero-ReDoS glob matcher and parallel symlink-safe workspace file walker.

use std::collections::{HashSet, VecDeque};
use std::fs;
use std::path::{Path, PathBuf};
use std::sync::{Condvar, Mutex};
use std::thread;
use std::time::UNIX_EPOCH;

use crate::json::JsonValue;

pub const DEFAULT_EXCLUDES: &[&str] = &[
    ".git",
    "node_modules",
    "dist",
    "build",
    ".next",
    "target",
    "__pycache__",
];

const MAX_WALK_DEPTH: usize = 128;
const MAX_BRACE_ALTERNATIVES: usize = 32;

pub fn default_excludes() -> Vec<String> {
    DEFAULT_EXCLUDES.iter().map(|s| (*s).to_string()).collect()
}

pub fn normalize_slashes(input: &str) -> String {
    if input.contains('\\') {
        input.replace('\\', "/")
    } else {
        input.to_string()
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum GlobToken {
    Literal(char),
    Question,
    Star,
    DoubleStar,
    DoubleStarSlash,
}

fn tokenize_glob(pattern: &str) -> Vec<GlobToken> {
    let chars: Vec<char> = pattern.chars().collect();
    let mut tokens = Vec::with_capacity(chars.len());
    let mut i = 0;
    while i < chars.len() {
        match chars[i] {
            '*' => {
                if i + 1 < chars.len() && chars[i + 1] == '*' {
                    // Collapse consecutive '*'
                    while i < chars.len() && chars[i] == '*' {
                        i += 1;
                    }
                    if i < chars.len() && chars[i] == '/' {
                        i += 1;
                        if tokens.last() != Some(&GlobToken::DoubleStarSlash) {
                            tokens.push(GlobToken::DoubleStarSlash);
                        }
                    } else if tokens.last() != Some(&GlobToken::DoubleStar) {
                        tokens.push(GlobToken::DoubleStar);
                    }
                } else {
                    i += 1;
                    if tokens.last() != Some(&GlobToken::Star) {
                        tokens.push(GlobToken::Star);
                    }
                }
            }
            '?' => {
                tokens.push(GlobToken::Question);
                i += 1;
            }
            c => {
                tokens.push(GlobToken::Literal(c));
                i += 1;
            }
        }
    }
    tokens
}

/// Fast two-pointer O(P + T) wildcard matcher for a single path segment (no `**`, no `/`).
fn match_segment_two_pointer(pat: &[char], text: &[char]) -> bool {
    let (mut pi, mut ti) = (0usize, 0usize);
    let mut star_idx: Option<usize> = None;
    let mut match_idx: usize = 0;

    while ti < text.len() {
        if pi < pat.len() && (pat[pi] == '?' || pat[pi] == text[ti]) {
            pi += 1;
            ti += 1;
        } else if pi < pat.len() && pat[pi] == '*' {
            star_idx = Some(pi);
            match_idx = ti;
            pi += 1;
        } else if let Some(s) = star_idx {
            pi = s + 1;
            match_idx += 1;
            ti = match_idx;
        } else {
            return false;
        }
    }
    while pi < pat.len() && pat[pi] == '*' {
        pi += 1;
    }
    pi == pat.len()
}

/// Deterministic, zero-ReDoS glob matching supporting `*`, `**`, `**/`, and `?`.
/// Uses O(P + T) two-pointer for simple single-segment patterns and O(P * T) DP for multi-segment patterns.
pub fn glob_match(pattern: &str, text: &str) -> bool {
    let norm_pat = normalize_slashes(pattern);
    let norm_text = normalize_slashes(text);

    if !norm_pat.contains('/') && !norm_pat.contains("**") && !norm_text.contains('/') {
        let p_chars: Vec<char> = norm_pat.chars().collect();
        let t_chars: Vec<char> = norm_text.chars().collect();
        return match_segment_two_pointer(&p_chars, &t_chars);
    }

    let tokens = tokenize_glob(&norm_pat);
    let t_chars: Vec<char> = norm_text.chars().collect();
    let n = t_chars.len();

    let mut prev = vec![false; n + 1];
    let mut curr = vec![false; n + 1];
    prev[0] = true;

    for token in tokens {
        curr.fill(false);
        match token {
            GlobToken::Literal(c) => {
                for j in 1..=n {
                    if prev[j - 1] && t_chars[j - 1] == c {
                        curr[j] = true;
                    }
                }
            }
            GlobToken::Question => {
                for j in 1..=n {
                    if prev[j - 1] && t_chars[j - 1] != '/' {
                        curr[j] = true;
                    }
                }
            }
            GlobToken::Star => {
                let mut run = false;
                for j in 0..=n {
                    if j > 0 && t_chars[j - 1] == '/' {
                        run = false;
                    }
                    if prev[j] {
                        run = true;
                    }
                    curr[j] = run;
                }
            }
            GlobToken::DoubleStar => {
                let mut run = false;
                for j in 0..=n {
                    if prev[j] {
                        run = true;
                    }
                    curr[j] = run;
                }
            }
            GlobToken::DoubleStarSlash => {
                let mut seen_prev = false;
                for j in 0..=n {
                    if prev[j] {
                        curr[j] = true;
                    }
                    if j > 0 && seen_prev && t_chars[j - 1] == '/' {
                        curr[j] = true;
                    }
                    if prev[j] {
                        seen_prev = true;
                    }
                }
            }
        }
        std::mem::swap(&mut prev, &mut curr);
    }

    prev[n]
}

/// Expand single-level `{a,b,c}` brace groups and top-level comma lists, bounded to prevent explosion.
fn expand_patterns(pattern: &str) -> Vec<String> {
    let mut top_parts = Vec::new();
    let mut depth = 0usize;
    let mut start = 0usize;
    for (idx, ch) in pattern.char_indices() {
        match ch {
            '{' => depth += 1,
            '}' => depth = depth.saturating_sub(1),
            ',' if depth == 0 => {
                top_parts.push(pattern[start..idx].trim().to_string());
                start = idx + 1;
            }
            _ => {}
        }
    }
    top_parts.push(pattern[start..].trim().to_string());

    let mut expanded = Vec::new();
    for part in top_parts {
        if part.is_empty() {
            continue;
        }
        if let (Some(open), Some(close)) = (part.find('{'), part.find('}')) {
            if open < close {
                let prefix = &part[..open];
                let suffix = &part[close + 1..];
                for alt in part[open + 1..close].split(',') {
                    if expanded.len() >= MAX_BRACE_ALTERNATIVES {
                        break;
                    }
                    let alt_trimmed = alt.trim();
                    if !alt_trimmed.is_empty() {
                        expanded.push(format!("{prefix}{alt_trimmed}{suffix}"));
                    }
                }
                continue;
            }
        }
        if expanded.len() < MAX_BRACE_ALTERNATIVES {
            expanded.push(part);
        }
    }
    expanded
}

/// Match a user-facing file pattern (supports extension shorthand like `.ts`, basename globs like `*.rs`,
/// brace lists like `*.{ts,tsx}`, and full path globs like `src/**/*.ts`).
pub fn match_file_pattern(pattern: &str, rel_path: &str) -> bool {
    let norm_rel = normalize_slashes(rel_path);
    let trimmed_rel = norm_rel.trim_start_matches("./").trim_start_matches('/');
    let basename = trimmed_rel.rsplit('/').next().unwrap_or(trimmed_rel);

    let sub_patterns = expand_patterns(pattern);
    if sub_patterns.is_empty() {
        return true;
    }

    for raw in sub_patterns {
        let mut p = normalize_slashes(&raw);
        while let Some(stripped) = p.strip_prefix("./") {
            p = stripped.to_string();
        }
        let p = p.trim_start_matches('/');
        if p.is_empty() || p == "*" || p == "**" || p == "**/*" {
            return true;
        }
        // Extension shorthand: ".ts", ".rs"
        if p.starts_with('.') && !p.contains('/') && !p.contains('*') && !p.contains('?') {
            if basename.ends_with(p) {
                return true;
            }
            continue;
        }
        if !p.contains('/') {
            if p.contains("**") {
                if glob_match(p, trimmed_rel) {
                    return true;
                }
            } else if glob_match(p, basename) {
                return true;
            }
        } else if glob_match(p, trimmed_rel) {
            return true;
        }
    }
    false
}

/// Check if an entry (file or directory) should be excluded.
pub fn is_excluded(rel_path: &str, name: &str, excludes: &[String]) -> bool {
    if excludes.is_empty() {
        return false;
    }
    for raw in excludes {
        let ex = raw
            .trim()
            .trim_start_matches("./")
            .trim_start_matches('/')
            .trim_end_matches('/');
        if ex.is_empty() {
            continue;
        }
        let norm_ex = normalize_slashes(ex);
        if !norm_ex.contains('/') {
            if !norm_ex.contains('*') && !norm_ex.contains('?') {
                if name == norm_ex {
                    return true;
                }
            } else if glob_match(&norm_ex, name) {
                return true;
            }
        } else if glob_match(&norm_ex, rel_path)
            || glob_match(&format!("**/{norm_ex}"), rel_path)
        {
            return true;
        }
    }
    false
}

#[derive(Debug, Clone)]
pub struct WalkedFile {
    pub abs_path: PathBuf,
    pub rel_path: String,
    pub size: u64,
    pub mtime_ms: u64,
}

struct DirJob {
    abs_path: PathBuf,
    rel_prefix: String,
    canonical_path: PathBuf,
    depth: usize,
}

struct WalkQueue {
    dirs: VecDeque<DirJob>,
    active_workers: usize,
}

pub fn mtime_to_ms(meta: &fs::Metadata) -> u64 {
    meta.modified()
        .ok()
        .and_then(|t| t.duration_since(UNIX_EPOCH).ok())
        .map(|d| d.as_millis() as u64)
        .unwrap_or(0)
}

/// Parallel, symlink-safe, cycle-safe recursive workspace file walker.
pub fn walk_workspace(
    root: &Path,
    excludes: &[String],
    file_pattern: Option<&str>,
) -> Result<Vec<WalkedFile>, String> {
    let canonical_root = fs::canonicalize(root)
        .map_err(|e| format!("Failed to resolve root '{}': {}", root.display(), e))?;
    let root_meta = fs::metadata(&canonical_root)
        .map_err(|e| format!("Failed to stat root '{}': {}", root.display(), e))?;
    if !root_meta.is_dir() {
        return Err(format!("Root path '{}' is not a directory", root.display()));
    }

    let mut initial_dirs = VecDeque::new();
    initial_dirs.push_back(DirJob {
        abs_path: root.to_path_buf(),
        rel_prefix: String::new(),
        canonical_path: canonical_root.clone(),
        depth: 0,
    });

    let queue = Mutex::new(WalkQueue {
        dirs: initial_dirs,
        active_workers: 0,
    });
    let cvar = Condvar::new();

    let mut visited = HashSet::new();
    visited.insert(canonical_root.clone());
    let visited_dirs = Mutex::new(visited);
    let results: Mutex<Vec<WalkedFile>> = Mutex::new(Vec::new());

    let num_threads = thread::available_parallelism()
        .map(|n| n.get())
        .unwrap_or(4)
        .clamp(1, 8);

    thread::scope(|s| {
        for _ in 0..num_threads {
            let queue_ref = &queue;
            let cvar_ref = &cvar;
            let visited_ref = &visited_dirs;
            let results_ref = &results;
            let canon_root_ref = &canonical_root;

            s.spawn(move || loop {
                let job = {
                    let mut q = queue_ref.lock().unwrap();
                    loop {
                        if let Some(j) = q.dirs.pop_front() {
                            q.active_workers += 1;
                            break Some(j);
                        }
                        if q.active_workers == 0 {
                            break None;
                        }
                        q = cvar_ref.wait(q).unwrap();
                    }
                };

                let Some(job) = job else {
                    break;
                };

                let mut local_dirs = Vec::new();
                let mut local_files = Vec::new();

                if let Ok(read_dir) = fs::read_dir(&job.abs_path) {
                    for entry in read_dir.flatten() {
                        let os_name = entry.file_name();
                        let name = os_name.to_string_lossy();
                        let rel_path = if job.rel_prefix.is_empty() {
                            name.to_string()
                        } else {
                            format!("{}/{}", job.rel_prefix, name)
                        };

                        if is_excluded(&rel_path, &name, excludes) {
                            continue;
                        }

                        let entry_path = entry.path();
                        let Ok(sym_meta) = fs::symlink_metadata(&entry_path) else {
                            continue;
                        };
                        let ft = sym_meta.file_type();

                        if ft.is_symlink() {
                            let Ok(canon_target) = fs::canonicalize(&entry_path) else {
                                continue;
                            };
                            // Symlink safety: never escape workspace root
                            if !canon_target.starts_with(canon_root_ref) {
                                continue;
                            }
                            let Ok(target_meta) = fs::metadata(&canon_target) else {
                                continue;
                            };
                            if target_meta.is_dir() {
                                if job.depth < MAX_WALK_DEPTH {
                                    let should_visit =
                                        visited_ref.lock().unwrap().insert(canon_target.clone());
                                    if should_visit {
                                        local_dirs.push(DirJob {
                                            abs_path: entry_path,
                                            rel_prefix: rel_path,
                                            canonical_path: canon_target,
                                            depth: job.depth + 1,
                                        });
                                    }
                                }
                            } else if target_meta.is_file() {
                                if file_pattern
                                    .map(|p| match_file_pattern(p, &rel_path))
                                    .unwrap_or(true)
                                {
                                    local_files.push(WalkedFile {
                                        abs_path: entry_path,
                                        rel_path,
                                        size: target_meta.len(),
                                        mtime_ms: mtime_to_ms(&target_meta),
                                    });
                                }
                            }
                        } else if ft.is_dir() {
                            if job.depth < MAX_WALK_DEPTH {
                                let child_canon = job.canonical_path.join(&os_name);
                                let should_visit =
                                    visited_ref.lock().unwrap().insert(child_canon.clone());
                                if should_visit {
                                    local_dirs.push(DirJob {
                                        abs_path: entry_path,
                                        rel_prefix: rel_path,
                                        canonical_path: child_canon,
                                        depth: job.depth + 1,
                                    });
                                }
                            }
                        } else if ft.is_file() {
                            if file_pattern
                                .map(|p| match_file_pattern(p, &rel_path))
                                .unwrap_or(true)
                            {
                                local_files.push(WalkedFile {
                                    abs_path: entry_path,
                                    rel_path,
                                    size: sym_meta.len(),
                                    mtime_ms: mtime_to_ms(&sym_meta),
                                });
                            }
                        }
                    }
                }

                if !local_files.is_empty() {
                    results_ref.lock().unwrap().extend(local_files);
                }

                let mut q = queue_ref.lock().unwrap();
                q.dirs.extend(local_dirs);
                q.active_workers -= 1;
                cvar_ref.notify_all();
            });
        }
    });

    Ok(results.into_inner().unwrap())
}

pub fn handle_glob(params: &JsonValue) -> Result<JsonValue, String> {
    let root_str = params
        .get("root")
        .and_then(JsonValue::as_str)
        .ok_or_else(|| "Missing required string parameter 'root'".to_string())?;
    let pattern = params
        .get("pattern")
        .and_then(JsonValue::as_str)
        .unwrap_or("**/*");
    let excludes = params
        .get("exclude")
        .and_then(JsonValue::as_string_vec)
        .unwrap_or_else(default_excludes);
    let limit = params
        .get("limit")
        .and_then(JsonValue::as_usize)
        .unwrap_or(5000)
        .clamp(1, 20000);
    let absolute = params
        .get("absolute")
        .and_then(JsonValue::as_bool)
        .unwrap_or(false);

    let mut walked = walk_workspace(Path::new(root_str), &excludes, Some(pattern))?;
    let total = walked.len();
    let truncated = total > limit;

    // Sort by mtime descending, deterministic tie-breaker by relative path ascending
    walked.sort_by(|a, b| {
        b.mtime_ms
            .cmp(&a.mtime_ms)
            .then_with(|| a.rel_path.cmp(&b.rel_path))
    });
    walked.truncate(limit);

    let files: Vec<JsonValue> = walked
        .into_iter()
        .map(|f| {
            if absolute {
                JsonValue::from(f.abs_path.to_string_lossy().to_string())
            } else {
                JsonValue::from(f.rel_path)
            }
        })
        .collect();

    Ok(JsonValue::object(vec![
        ("files", JsonValue::Array(files)),
        ("total", JsonValue::from(total)),
        ("truncated", JsonValue::from(truncated)),
    ]))
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::time::{Instant, SystemTime};

    #[test]
    fn glob_wildcard_edge_cases() {
        assert!(glob_match("*.ts", "index.ts"));
        assert!(!glob_match("*.ts", "src/index.ts"));
        assert!(glob_match("**/*.ts", "index.ts"));
        assert!(glob_match("**/*.ts", "src/index.ts"));
        assert!(glob_match("**/*.ts", "a/b/c/index.ts"));
        assert!(glob_match("src/**/foo.ts", "src/foo.ts"));
        assert!(glob_match("src/**/foo.ts", "src/x/y/foo.ts"));
        assert!(!glob_match("src/**/foo.ts", "src/xfoo.ts"));
        assert!(glob_match("a?c.rs", "abc.rs"));
        assert!(!glob_match("a?c.rs", "a/c.rs"));
        assert!(glob_match("src/**", "src/a/b/c.txt"));
        assert!(match_file_pattern(".ts", "src/nested/app.ts"));
        assert!(match_file_pattern("*.{ts,tsx}", "src/App.tsx"));
        assert!(!match_file_pattern("*.{ts,tsx}", "src/App.rs"));
    }

    #[test]
    fn glob_is_linear_zero_redos() {
        // Classic catastrophic backtracking pattern for naive recursive globs
        let pattern = "*a*a*a*a*a*a*a*a*a*a*a*a*a*a*a*b";
        let text = "a".repeat(2000);
        let start = Instant::now();
        assert!(!glob_match(pattern, &text));
        assert!(
            start.elapsed().as_millis() < 100,
            "glob_match took too long: {:?}",
            start.elapsed()
        );

        let deep_pat = "**/a/**/a/**/a/**/a/**/a/**/b";
        let deep_text = "a/".repeat(500) + "c";
        let start2 = Instant::now();
        assert!(!glob_match(deep_pat, &deep_text));
        assert!(
            start2.elapsed().as_millis() < 100,
            "deep glob_match took too long: {:?}",
            start2.elapsed()
        );
    }

    #[test]
    fn glob_walk_respects_excludes_and_limit() {
        let nanos = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .unwrap()
            .as_nanos();
        let root = std::env::temp_dir().join(format!("kalynt-glob-test-{nanos}"));
        fs::create_dir_all(root.join("src")).unwrap();
        fs::create_dir_all(root.join("node_modules/pkg")).unwrap();
        fs::write(root.join("src/a.ts"), "export const a = 1;").unwrap();
        fs::write(root.join("src/b.ts"), "export const b = 2;").unwrap();
        fs::write(root.join("node_modules/pkg/c.ts"), "export const c = 3;").unwrap();

        let res = handle_glob(&JsonValue::object(vec![
            ("root", JsonValue::from(root.to_string_lossy().to_string())),
            ("pattern", JsonValue::from("**/*.ts")),
            ("limit", JsonValue::from(1usize)),
        ]))
        .unwrap();

        let _ = fs::remove_dir_all(&root);

        assert_eq!(res.get("total").and_then(JsonValue::as_usize), Some(2));
        assert_eq!(res.get("truncated").and_then(JsonValue::as_bool), Some(true));
        let files = res.get("files").and_then(JsonValue::as_string_vec).unwrap();
        assert_eq!(files.len(), 1);
        assert!(!files[0].contains("node_modules"));
    }
}
