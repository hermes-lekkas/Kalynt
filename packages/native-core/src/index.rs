// SPDX-License-Identifier: AGPL-3.0-only
//! Multi-threaded AIME code indexer with linear O(N) symbol extraction across 11+ language families.

use std::fs::File;
use std::io::{self, Read};
use std::path::Path;
use std::sync::atomic::{AtomicUsize, Ordering};
use std::sync::Mutex;
use std::thread;
use std::time::Instant;

use crate::glob::{default_excludes, walk_workspace};
use crate::json::JsonValue;

const DEFAULT_MAX_FILES: usize = 4000;
const MAX_FILES_UPPER: usize = 50_000;
const DEFAULT_MAX_FILE_BYTES: u64 = 262_144;
const BINARY_PROBE_BYTES: usize = 8192;
const MAX_SIGNATURE_CHARS: usize = 160;

#[derive(Debug, Clone)]
pub struct IndexedSymbol {
    pub name: String,
    pub kind: &'static str,
    pub line: usize,
    pub signature: String,
}

#[derive(Debug, Clone)]
pub struct IndexedFile {
    pub path: String,
    pub relative_path: String,
    pub language: &'static str,
    pub mtime_ms: u64,
    pub size: u64,
    pub line_count: usize,
    pub symbols: Vec<IndexedSymbol>,
}

fn detect_language(path: &str) -> Option<&'static str> {
    let ext = path.rsplit('.').next()?.to_ascii_lowercase();
    match ext.as_str() {
        "ts" | "mts" | "cts" => Some("typescript"),
        "tsx" => Some("tsx"),
        "js" | "mjs" | "cjs" => Some("javascript"),
        "jsx" => Some("jsx"),
        "py" | "pyi" => Some("python"),
        "rs" => Some("rust"),
        "go" => Some("go"),
        "c" | "h" => Some("c"),
        "cpp" | "cc" | "cxx" | "hpp" | "hh" | "hxx" => Some("cpp"),
        "java" => Some("java"),
        "cs" => Some("csharp"),
        "rb" => Some("ruby"),
        "php" => Some("php"),
        "swift" => Some("swift"),
        "kt" | "kts" => Some("kotlin"),
        _ => None,
    }
}

fn read_source_guarded(path: &Path, expected_size: u64, max_bytes: u64) -> Option<String> {
    if expected_size > max_bytes {
        return None;
    }
    let mut file = File::open(path).ok()?;
    let probe_cap = (max_bytes.min(BINARY_PROBE_BYTES as u64)) as usize;
    let mut probe = vec![0u8; probe_cap];
    let mut probe_len = 0usize;
    while probe_len < probe_cap {
        match file.read(&mut probe[probe_len..]) {
            Ok(0) => break,
            Ok(n) => probe_len += n,
            Err(e) if e.kind() == io::ErrorKind::Interrupted => continue,
            Err(_) => return None,
        }
    }
    if probe[..probe_len].contains(&0u8) {
        return None;
    }

    let mut buf = Vec::with_capacity((expected_size.min(max_bytes) as usize).max(probe_len));
    buf.extend_from_slice(&probe[..probe_len]);
    let limit = max_bytes as usize;
    let mut chunk = [0u8; 32768];
    loop {
        match file.read(&mut chunk) {
            Ok(0) => break,
            Ok(n) => {
                if buf.len().saturating_add(n) > limit {
                    return None;
                }
                buf.extend_from_slice(&chunk[..n]);
            }
            Err(e) if e.kind() == io::ErrorKind::Interrupted => continue,
            Err(_) => return None,
        }
    }

    Some(match String::from_utf8(buf) {
        Ok(s) => s,
        Err(err) => String::from_utf8_lossy(err.as_bytes()).into_owned(),
    })
}

fn trim_signature(line: &str) -> String {
    let trimmed = line.trim();
    if trimmed.len() <= MAX_SIGNATURE_CHARS && trimmed.is_ascii() {
        return trimmed.to_string();
    }
    let mut out = String::new();
    for (i, ch) in trimmed.chars().enumerate() {
        if i >= MAX_SIGNATURE_CHARS {
            break;
        }
        out.push(ch);
    }
    out
}

#[inline]
fn is_ident_start(c: char) -> bool {
    c.is_ascii_alphabetic() || c == '_' || c == '$'
}

#[inline]
fn is_ident_char(c: char) -> bool {
    c.is_ascii_alphanumeric() || c == '_' || c == '$'
}

fn take_ident(s: &str) -> Option<(&str, &str)> {
    let trimmed = s.trim_start();
    let mut chars = trimmed.char_indices();
    let (_, first) = chars.next()?;
    if !is_ident_start(first) {
        return None;
    }
    let mut end = first.len_utf8();
    for (idx, ch) in chars {
        if is_ident_char(ch) {
            end = idx + ch.len_utf8();
        } else {
            break;
        }
    }
    Some((&trimmed[..end], &trimmed[end..]))
}

fn strip_keyword<'a>(s: &'a str, kw: &str) -> Option<&'a str> {
    let t = s.trim_start();
    let rest = t.strip_prefix(kw)?;
    match rest.chars().next() {
        None => Some(rest),
        Some(c) if !is_ident_char(c) => Some(rest.trim_start()),
        _ => None,
    }
}

fn strip_leading_keywords<'a>(mut s: &'a str, keywords: &[&str]) -> &'a str {
    loop {
        let mut changed = false;
        for kw in keywords {
            if let Some(rest) = strip_keyword(s, kw) {
                s = rest;
                changed = true;
                break;
            }
        }
        if !changed {
            return s.trim_start();
        }
    }
}

fn is_control_keyword(name: &str) -> bool {
    matches!(
        name,
        "if" | "else"
            | "for"
            | "while"
            | "do"
            | "switch"
            | "case"
            | "catch"
            | "try"
            | "finally"
            | "return"
            | "throw"
            | "new"
            | "delete"
            | "typeof"
            | "void"
            | "await"
            | "yield"
            | "import"
            | "export"
            | "from"
            | "sizeof"
            | "match"
            | "loop"
            | "super"
            | "this"
            | "self"
            | "constructor"
            | "assert"
            | "print"
    )
}

fn is_uppercase_component_name(name: &str) -> bool {
    let mut chars = name.chars();
    match chars.next() {
        Some(first) if first.is_ascii_uppercase() => {
            // Avoid classifying ALL_CAPS constants as React components
            chars.any(|c| c.is_ascii_lowercase())
        }
        _ => false,
    }
}

fn is_all_caps_const(name: &str) -> bool {
    name.len() >= 2
        && name.chars().any(|c| c.is_ascii_uppercase())
        && name
            .chars()
            .all(|c| c.is_ascii_uppercase() || c.is_ascii_digit() || c == '_')
}

fn push_symbol(out: &mut Vec<IndexedSymbol>, name: &str, kind: &'static str, line_no: usize, raw: &str) {
    if name.is_empty() {
        return;
    }
    out.push(IndexedSymbol {
        name: name.to_string(),
        kind,
        line: line_no,
        signature: trim_signature(raw),
    });
}

fn extract_js_ts_symbols(content: &str, is_jsx_like: bool) -> Vec<IndexedSymbol> {
    let mut symbols = Vec::new();
    let mut in_block_comment = false;

    for (idx, raw_line) in content.split('\n').enumerate() {
        let line_no = idx + 1;
        let line = raw_line.strip_suffix('\r').unwrap_or(raw_line);
        let trimmed = line.trim_start();
        let indent = line.len() - trimmed.len();

        if in_block_comment {
            if trimmed.contains("*/") {
                in_block_comment = false;
            }
            continue;
        }
        if trimmed.is_empty() || trimmed.starts_with("//") {
            continue;
        }
        if trimmed.starts_with("/*") {
            if !trimmed.contains("*/") {
                in_block_comment = true;
            }
            continue;
        }

        let is_exported = strip_keyword(trimmed, "export").is_some();
        let rest = strip_leading_keywords(
            trimmed,
            &[
                "export",
                "default",
                "declare",
                "async",
                "abstract",
                "public",
                "private",
                "protected",
                "static",
                "readonly",
                "override",
            ],
        );

        // `function Name(` or `function* Name(`
        if let Some(after_fn) = strip_keyword(rest, "function") {
            let after_star = after_fn.trim_start().strip_prefix('*').unwrap_or(after_fn);
            if let Some((name, _)) = take_ident(after_star) {
                let kind = if is_jsx_like && is_uppercase_component_name(name) {
                    "component"
                } else {
                    "function"
                };
                push_symbol(&mut symbols, name, kind, line_no, trimmed);
                continue;
            }
        }

        if let Some(after) = strip_keyword(rest, "class") {
            if let Some((name, _)) = take_ident(after) {
                push_symbol(&mut symbols, name, "class", line_no, trimmed);
                continue;
            }
        }

        if let Some(after) = strip_keyword(rest, "interface") {
            if let Some((name, _)) = take_ident(after) {
                push_symbol(&mut symbols, name, "interface", line_no, trimmed);
                continue;
            }
        }

        if let Some(after) = strip_keyword(rest, "type") {
            if let Some((name, tail)) = take_ident(after) {
                let t = tail.trim_start();
                if t.starts_with('=') || t.starts_with('<') {
                    push_symbol(&mut symbols, name, "type", line_no, trimmed);
                    continue;
                }
            }
        }

        if let Some(after_const_enum) = strip_keyword(rest, "const")
            .and_then(|r| strip_keyword(r, "enum"))
            .or_else(|| strip_keyword(rest, "enum"))
        {
            if let Some((name, _)) = take_ident(after_const_enum) {
                push_symbol(&mut symbols, name, "enum", line_no, trimmed);
                continue;
            }
        }

        if let Some(after_const) = strip_keyword(rest, "const") {
            if let Some((name, tail)) = take_ident(after_const) {
                let is_fn_like = tail.contains("=>")
                    || tail.contains("= function")
                    || tail.contains("= async function")
                    || tail.contains("React.memo(")
                    || tail.contains("memo(")
                    || tail.contains("forwardRef(");
                if is_fn_like {
                    let kind = if is_jsx_like && is_uppercase_component_name(name) {
                        "component"
                    } else {
                        "function"
                    };
                    push_symbol(&mut symbols, name, kind, line_no, trimmed);
                    continue;
                }
                if is_exported || (indent == 0 && (is_all_caps_const(name) || tail.contains('='))) {
                    push_symbol(&mut symbols, name, "const", line_no, trimmed);
                    continue;
                }
            }
        }

        // Indented class method heuristic: `[get|set] name(...) {` or `name<T>(...): Ret {`
        if indent > 0 && trimmed.ends_with('{') && !trimmed.contains("=>") {
            let m_rest = strip_leading_keywords(rest, &["get", "set"]);
            if let Some((name, tail)) = take_ident(m_rest) {
                if !is_control_keyword(name) {
                    let t = tail.trim_start();
                    if t.starts_with('(') || t.starts_with('<') {
                        push_symbol(&mut symbols, name, "method", line_no, trimmed);
                    }
                }
            }
        }
    }

    symbols
}

fn extract_python_symbols(content: &str) -> Vec<IndexedSymbol> {
    let mut symbols = Vec::new();
    for (idx, raw_line) in content.split('\n').enumerate() {
        let line_no = idx + 1;
        let line = raw_line.strip_suffix('\r').unwrap_or(raw_line);
        let trimmed = line.trim_start();
        if trimmed.is_empty() || trimmed.starts_with('#') {
            continue;
        }
        let indent = line.len() - trimmed.len();
        let rest = strip_leading_keywords(trimmed, &["async"]);

        if let Some(after) = strip_keyword(rest, "def") {
            if let Some((name, _)) = take_ident(after) {
                let kind = if indent > 0 { "method" } else { "function" };
                push_symbol(&mut symbols, name, kind, line_no, trimmed);
                continue;
            }
        }
        if let Some(after) = strip_keyword(rest, "class") {
            if let Some((name, _)) = take_ident(after) {
                push_symbol(&mut symbols, name, "class", line_no, trimmed);
                continue;
            }
        }
        if indent == 0 {
            if let Some((name, tail)) = take_ident(trimmed) {
                let t = tail.trim_start();
                if is_all_caps_const(name) && (t.starts_with('=') || t.starts_with(':')) {
                    push_symbol(&mut symbols, name, "const", line_no, trimmed);
                }
            }
        }
    }
    symbols
}

fn strip_rust_pub(mut s: &str) -> &str {
    loop {
        let t = s.trim_start();
        if let Some(after_pub) = strip_keyword(t, "pub") {
            if let Some(paren_rest) = after_pub.strip_prefix('(') {
                if let Some(close) = paren_rest.find(')') {
                    s = paren_rest[close + 1..].trim_start();
                    continue;
                }
            }
            s = after_pub;
            continue;
        }
        if let Some(after_ext) = strip_keyword(t, "extern") {
            if let Some(q) = after_ext.strip_prefix('"') {
                if let Some(end_q) = q.find('"') {
                    s = q[end_q + 1..].trim_start();
                    continue;
                }
            }
            s = after_ext;
            continue;
        }
        let next = strip_leading_keywords(t, &["async", "unsafe", "default"]);
        if next.len() == t.len() {
            return next;
        }
        s = next;
    }
}

fn extract_rust_symbols(content: &str) -> Vec<IndexedSymbol> {
    let mut symbols = Vec::new();
    let mut in_block_comment = false;

    for (idx, raw_line) in content.split('\n').enumerate() {
        let line_no = idx + 1;
        let line = raw_line.strip_suffix('\r').unwrap_or(raw_line);
        let trimmed = line.trim_start();
        let indent = line.len() - trimmed.len();

        if in_block_comment {
            if trimmed.contains("*/") {
                in_block_comment = false;
            }
            continue;
        }
        if trimmed.is_empty() || trimmed.starts_with("//") || trimmed.starts_with('#') {
            continue;
        }
        if trimmed.starts_with("/*") {
            if !trimmed.contains("*/") {
                in_block_comment = true;
            }
            continue;
        }

        let rest = strip_rust_pub(trimmed);

        // `const fn NAME` vs `const NAME:`
        if let Some(after_const) = strip_keyword(rest, "const") {
            if let Some(after_fn) = strip_keyword(after_const, "fn") {
                if let Some((name, _)) = take_ident(after_fn) {
                    let kind = if indent > 0 { "method" } else { "function" };
                    push_symbol(&mut symbols, name, kind, line_no, trimmed);
                    continue;
                }
            } else if let Some((name, tail)) = take_ident(after_const) {
                if tail.trim_start().starts_with(':') {
                    push_symbol(&mut symbols, name, "const", line_no, trimmed);
                    continue;
                }
            }
        }

        if let Some(after) = strip_keyword(rest, "static") {
            let after_mut = strip_keyword(after, "mut").unwrap_or(after);
            if let Some((name, tail)) = take_ident(after_mut) {
                if tail.trim_start().starts_with(':') {
                    push_symbol(&mut symbols, name, "const", line_no, trimmed);
                    continue;
                }
            }
        }

        if let Some(after) = strip_keyword(rest, "fn") {
            if let Some((name, _)) = take_ident(after) {
                let kind = if indent > 0 { "method" } else { "function" };
                push_symbol(&mut symbols, name, kind, line_no, trimmed);
                continue;
            }
        }

        if let Some(after) = strip_keyword(rest, "struct") {
            if let Some((name, _)) = take_ident(after) {
                push_symbol(&mut symbols, name, "struct", line_no, trimmed);
                continue;
            }
        }

        if let Some(after) = strip_keyword(rest, "enum") {
            if let Some((name, _)) = take_ident(after) {
                push_symbol(&mut symbols, name, "enum", line_no, trimmed);
                continue;
            }
        }

        if let Some(after) = strip_keyword(rest, "trait") {
            if let Some((name, _)) = take_ident(after) {
                push_symbol(&mut symbols, name, "trait", line_no, trimmed);
                continue;
            }
        }

        if let Some(after) = strip_keyword(rest, "type") {
            if let Some((name, _)) = take_ident(after) {
                push_symbol(&mut symbols, name, "type", line_no, trimmed);
                continue;
            }
        }

        if let Some(after) = strip_keyword(rest, "impl") {
            let header = after
                .split('{')
                .next()
                .unwrap_or(after)
                .split("where")
                .next()
                .unwrap_or(after)
                .trim();
            // Skip optional `<T>` generics right after `impl`
            let target_part = if let Some(after_lt) = header.strip_prefix('<') {
                // Find matching '>'
                let mut depth = 1usize;
                let mut end_idx = 0usize;
                for (i, ch) in after_lt.char_indices() {
                    match ch {
                        '<' => depth += 1,
                        '>' => {
                            depth -= 1;
                            if depth == 0 {
                                end_idx = i + 1;
                                break;
                            }
                        }
                        _ => {}
                    }
                }
                after_lt[end_idx..].trim()
            } else {
                header
            };
            // If `Trait for Type`, extract `Type`, else first ident
            let name_src = if let Some(pos) = target_part.find(" for ") {
                target_part[pos + 5..].trim()
            } else {
                target_part
            };
            if let Some((name, _)) = take_ident(name_src) {
                push_symbol(&mut symbols, name, "impl", line_no, trimmed);
                continue;
            }
        }
    }
    symbols
}

fn extract_go_symbols(content: &str) -> Vec<IndexedSymbol> {
    let mut symbols = Vec::new();
    for (idx, raw_line) in content.split('\n').enumerate() {
        let line_no = idx + 1;
        let line = raw_line.strip_suffix('\r').unwrap_or(raw_line);
        let trimmed = line.trim_start();
        if trimmed.is_empty() || trimmed.starts_with("//") {
            continue;
        }

        if let Some(after) = strip_keyword(trimmed, "func") {
            if let Some(recv_rest) = after.strip_prefix('(') {
                if let Some(close) = recv_rest.find(')') {
                    if let Some((name, _)) = take_ident(&recv_rest[close + 1..]) {
                        push_symbol(&mut symbols, name, "method", line_no, trimmed);
                        continue;
                    }
                }
            } else if let Some((name, _)) = take_ident(after) {
                push_symbol(&mut symbols, name, "function", line_no, trimmed);
                continue;
            }
        }

        if let Some(after) = strip_keyword(trimmed, "type") {
            if let Some((name, tail)) = take_ident(after) {
                let t = tail.trim_start();
                let kind = if strip_keyword(t, "struct").is_some() {
                    "struct"
                } else if strip_keyword(t, "interface").is_some() {
                    "interface"
                } else {
                    "type"
                };
                push_symbol(&mut symbols, name, kind, line_no, trimmed);
                continue;
            }
        }

        if let Some(after) = strip_keyword(trimmed, "const") {
            if let Some((name, _)) = take_ident(after) {
                push_symbol(&mut symbols, name, "const", line_no, trimmed);
                continue;
            }
        }
    }
    symbols
}

fn extract_c_cpp_symbols(content: &str) -> Vec<IndexedSymbol> {
    let mut symbols = Vec::new();
    let mut in_block_comment = false;

    for (idx, raw_line) in content.split('\n').enumerate() {
        let line_no = idx + 1;
        let line = raw_line.strip_suffix('\r').unwrap_or(raw_line);
        let trimmed = line.trim_start();
        let indent = line.len() - trimmed.len();

        if in_block_comment {
            if trimmed.contains("*/") {
                in_block_comment = false;
            }
            continue;
        }
        if trimmed.is_empty() || trimmed.starts_with("//") {
            continue;
        }
        if trimmed.starts_with("/*") {
            if !trimmed.contains("*/") {
                in_block_comment = true;
            }
            continue;
        }

        if let Some(after_def) = trimmed.strip_prefix("#define") {
            if after_def.starts_with(char::is_whitespace) {
                if let Some((name, _)) = take_ident(after_def) {
                    push_symbol(&mut symbols, name, "const", line_no, trimmed);
                    continue;
                }
            }
        }
        if trimmed.starts_with('#') {
            continue;
        }

        let rest = strip_leading_keywords(
            trimmed,
            &["typedef", "static", "inline", "extern", "virtual", "constexpr", "explicit"],
        );

        if let Some(after) = strip_keyword(rest, "struct") {
            if let Some((name, tail)) = take_ident(after) {
                if tail.contains('{') || tail.trim().is_empty() || tail.trim_start().starts_with(':') {
                    push_symbol(&mut symbols, name, "struct", line_no, trimmed);
                    continue;
                }
            }
        }
        if let Some(after) = strip_keyword(rest, "class") {
            if let Some((name, tail)) = take_ident(after) {
                if tail.contains('{') || tail.trim().is_empty() || tail.trim_start().starts_with(':') {
                    push_symbol(&mut symbols, name, "class", line_no, trimmed);
                    continue;
                }
            }
        }
        if let Some(after) = strip_keyword(rest, "enum") {
            let after_cls = strip_keyword(after, "class").unwrap_or(after);
            if let Some((name, _)) = take_ident(after_cls) {
                push_symbol(&mut symbols, name, "enum", line_no, trimmed);
                continue;
            }
        }
        if let Some(after) = strip_keyword(rest, "using") {
            if let Some((name, tail)) = take_ident(after) {
                if tail.trim_start().starts_with('=') {
                    push_symbol(&mut symbols, name, "type", line_no, trimmed);
                    continue;
                }
            }
        }

        // Function/method definition: `<ret> [Class::]name(...) {`
        if trimmed.ends_with('{') && trimmed.contains('(') && trimmed.contains(')') {
            if let Some(paren_pos) = trimmed.find('(') {
                let before_paren = trimmed[..paren_pos].trim_end();
                let ident_start = before_paren
                    .rfind(|c: char| !is_ident_char(c))
                    .map(|p| p + 1)
                    .unwrap_or(0);
                let name = &before_paren[ident_start..];
                if !name.is_empty()
                    && !is_control_keyword(name)
                    && before_paren[..ident_start].trim().len() > 0
                {
                    let is_method = indent > 0 || before_paren[..ident_start].ends_with("::");
                    let kind = if is_method { "method" } else { "function" };
                    push_symbol(&mut symbols, name, kind, line_no, trimmed);
                }
            }
        }
    }
    symbols
}

fn extract_java_csharp_symbols(content: &str) -> Vec<IndexedSymbol> {
    let mut symbols = Vec::new();
    let mut in_block_comment = false;

    for (idx, raw_line) in content.split('\n').enumerate() {
        let line_no = idx + 1;
        let line = raw_line.strip_suffix('\r').unwrap_or(raw_line);
        let trimmed = line.trim_start();
        if in_block_comment {
            if trimmed.contains("*/") {
                in_block_comment = false;
            }
            continue;
        }
        if trimmed.is_empty()
            || trimmed.starts_with("//")
            || trimmed.starts_with('@')
            || trimmed.starts_with('[')
        {
            continue;
        }
        if trimmed.starts_with("/*") {
            if !trimmed.contains("*/") {
                in_block_comment = true;
            }
            continue;
        }

        let is_const_mod = trimmed.contains("const ")
            || (trimmed.contains("static ") && trimmed.contains("final "));
        let rest = strip_leading_keywords(
            trimmed,
            &[
                "public",
                "private",
                "protected",
                "internal",
                "static",
                "final",
                "abstract",
                "virtual",
                "override",
                "sealed",
                "readonly",
                "async",
                "synchronized",
                "partial",
                "extern",
                "unsafe",
                "new",
                "const",
            ],
        );

        if let Some(after) = strip_keyword(rest, "class").or_else(|| strip_keyword(rest, "record"))
        {
            if let Some((name, _)) = take_ident(after) {
                push_symbol(&mut symbols, name, "class", line_no, trimmed);
                continue;
            }
        }
        if let Some(after) = strip_keyword(rest, "interface") {
            if let Some((name, _)) = take_ident(after) {
                push_symbol(&mut symbols, name, "interface", line_no, trimmed);
                continue;
            }
        }
        if let Some(after) = strip_keyword(rest, "enum") {
            if let Some((name, _)) = take_ident(after) {
                push_symbol(&mut symbols, name, "enum", line_no, trimmed);
                continue;
            }
        }
        if let Some(after) = strip_keyword(rest, "struct") {
            if let Some((name, _)) = take_ident(after) {
                push_symbol(&mut symbols, name, "struct", line_no, trimmed);
                continue;
            }
        }

        // Method: `<type> name(...)` ending with `{` or `=>`
        if (trimmed.ends_with('{') || trimmed.contains("=>")) && trimmed.contains('(') {
            if let Some(paren_pos) = rest.find('(') {
                let before = rest[..paren_pos].trim_end();
                let before_no_gen = before.split('<').next().unwrap_or(before).trim_end();
                let start = before_no_gen
                    .rfind(|c: char| !is_ident_char(c))
                    .map(|p| p + 1)
                    .unwrap_or(0);
                let name = &before_no_gen[start..];
                if !name.is_empty()
                    && !is_control_keyword(name)
                    && before_no_gen[..start].trim().len() > 0
                {
                    push_symbol(&mut symbols, name, "method", line_no, trimmed);
                    continue;
                }
            }
        }

        if is_const_mod && trimmed.contains('=') && !trimmed.contains('(') {
            if let Some(eq_pos) = rest.find('=') {
                let before_eq = rest[..eq_pos].trim_end();
                let start = before_eq
                    .rfind(|c: char| !is_ident_char(c))
                    .map(|p| p + 1)
                    .unwrap_or(0);
                let name = &before_eq[start..];
                if !name.is_empty() && !is_control_keyword(name) {
                    push_symbol(&mut symbols, name, "const", line_no, trimmed);
                }
            }
        }
    }
    symbols
}

fn extract_ruby_symbols(content: &str) -> Vec<IndexedSymbol> {
    let mut symbols = Vec::new();
    for (idx, raw_line) in content.split('\n').enumerate() {
        let line_no = idx + 1;
        let line = raw_line.strip_suffix('\r').unwrap_or(raw_line);
        let trimmed = line.trim_start();
        if trimmed.is_empty() || trimmed.starts_with('#') {
            continue;
        }
        let indent = line.len() - trimmed.len();
        if let Some(after) = strip_keyword(trimmed, "class") {
            if let Some((name, _)) = take_ident(after) {
                push_symbol(&mut symbols, name, "class", line_no, trimmed);
                continue;
            }
        }
        if let Some(after) = strip_keyword(trimmed, "module") {
            if let Some((name, _)) = take_ident(after) {
                push_symbol(&mut symbols, name, "interface", line_no, trimmed);
                continue;
            }
        }
        if let Some(after) = strip_keyword(trimmed, "def") {
            let after_self = after.strip_prefix("self.").unwrap_or(after);
            if let Some((name, _)) = take_ident(after_self) {
                let kind = if indent > 0 { "method" } else { "function" };
                push_symbol(&mut symbols, name, kind, line_no, trimmed);
                continue;
            }
        }
        if let Some((name, tail)) = take_ident(trimmed) {
            if is_all_caps_const(name) && tail.trim_start().starts_with('=') {
                push_symbol(&mut symbols, name, "const", line_no, trimmed);
            }
        }
    }
    symbols
}

fn extract_php_symbols(content: &str) -> Vec<IndexedSymbol> {
    let mut symbols = Vec::new();
    for (idx, raw_line) in content.split('\n').enumerate() {
        let line_no = idx + 1;
        let line = raw_line.strip_suffix('\r').unwrap_or(raw_line);
        let trimmed = line.trim_start();
        if trimmed.is_empty() || trimmed.starts_with("//") || trimmed.starts_with('#') {
            continue;
        }
        let indent = line.len() - trimmed.len();
        let rest = strip_leading_keywords(
            trimmed,
            &["public", "private", "protected", "static", "final", "abstract", "readonly"],
        );
        if let Some(after) = strip_keyword(rest, "class") {
            if let Some((name, _)) = take_ident(after) {
                push_symbol(&mut symbols, name, "class", line_no, trimmed);
                continue;
            }
        }
        if let Some(after) = strip_keyword(rest, "interface") {
            if let Some((name, _)) = take_ident(after) {
                push_symbol(&mut symbols, name, "interface", line_no, trimmed);
                continue;
            }
        }
        if let Some(after) = strip_keyword(rest, "trait") {
            if let Some((name, _)) = take_ident(after) {
                push_symbol(&mut symbols, name, "trait", line_no, trimmed);
                continue;
            }
        }
        if let Some(after) = strip_keyword(rest, "enum") {
            if let Some((name, _)) = take_ident(after) {
                push_symbol(&mut symbols, name, "enum", line_no, trimmed);
                continue;
            }
        }
        if let Some(after) = strip_keyword(rest, "function") {
            if let Some((name, _)) = take_ident(after) {
                let kind = if indent > 0 { "method" } else { "function" };
                push_symbol(&mut symbols, name, kind, line_no, trimmed);
                continue;
            }
        }
        if let Some(after) = strip_keyword(rest, "const") {
            if let Some((name, _)) = take_ident(after) {
                push_symbol(&mut symbols, name, "const", line_no, trimmed);
                continue;
            }
        }
    }
    symbols
}

fn extract_swift_symbols(content: &str) -> Vec<IndexedSymbol> {
    let mut symbols = Vec::new();
    for (idx, raw_line) in content.split('\n').enumerate() {
        let line_no = idx + 1;
        let line = raw_line.strip_suffix('\r').unwrap_or(raw_line);
        let trimmed = line.trim_start();
        if trimmed.is_empty() || trimmed.starts_with("//") {
            continue;
        }
        let indent = line.len() - trimmed.len();
        let rest = strip_leading_keywords(
            trimmed,
            &[
                "public",
                "private",
                "fileprivate",
                "internal",
                "open",
                "static",
                "override",
                "mutating",
                "nonmutating",
                "final",
                "async",
            ],
        );
        if let Some(after) = strip_keyword(rest, "class") {
            if let Some((name, _)) = take_ident(after) {
                push_symbol(&mut symbols, name, "class", line_no, trimmed);
                continue;
            }
        }
        if let Some(after) = strip_keyword(rest, "struct") {
            if let Some((name, _)) = take_ident(after) {
                push_symbol(&mut symbols, name, "struct", line_no, trimmed);
                continue;
            }
        }
        if let Some(after) = strip_keyword(rest, "enum") {
            if let Some((name, _)) = take_ident(after) {
                push_symbol(&mut symbols, name, "enum", line_no, trimmed);
                continue;
            }
        }
        if let Some(after) = strip_keyword(rest, "protocol") {
            if let Some((name, _)) = take_ident(after) {
                push_symbol(&mut symbols, name, "interface", line_no, trimmed);
                continue;
            }
        }
        if let Some(after) = strip_keyword(rest, "extension") {
            if let Some((name, _)) = take_ident(after) {
                push_symbol(&mut symbols, name, "impl", line_no, trimmed);
                continue;
            }
        }
        if let Some(after) = strip_keyword(rest, "typealias") {
            if let Some((name, _)) = take_ident(after) {
                push_symbol(&mut symbols, name, "type", line_no, trimmed);
                continue;
            }
        }
        if let Some(after) = strip_keyword(rest, "func") {
            if let Some((name, _)) = take_ident(after) {
                let kind = if indent > 0 { "method" } else { "function" };
                push_symbol(&mut symbols, name, kind, line_no, trimmed);
                continue;
            }
        }
        if indent == 0 {
            if let Some(after) = strip_keyword(rest, "let") {
                if let Some((name, _)) = take_ident(after) {
                    push_symbol(&mut symbols, name, "const", line_no, trimmed);
                }
            }
        }
    }
    symbols
}

fn extract_kotlin_symbols(content: &str) -> Vec<IndexedSymbol> {
    let mut symbols = Vec::new();
    for (idx, raw_line) in content.split('\n').enumerate() {
        let line_no = idx + 1;
        let line = raw_line.strip_suffix('\r').unwrap_or(raw_line);
        let trimmed = line.trim_start();
        if trimmed.is_empty() || trimmed.starts_with("//") {
            continue;
        }
        let indent = line.len() - trimmed.len();
        let is_const_kw = strip_keyword(trimmed, "const").is_some() || trimmed.contains(" const ");
        let rest = strip_leading_keywords(
            trimmed,
            &[
                "public",
                "private",
                "protected",
                "internal",
                "open",
                "abstract",
                "sealed",
                "data",
                "inner",
                "override",
                "suspend",
                "inline",
                "infix",
                "operator",
                "tailrec",
                "companion",
                "actual",
                "expect",
                "final",
                "const",
            ],
        );
        if let Some(after) = strip_keyword(rest, "enum").and_then(|r| strip_keyword(r, "class")) {
            if let Some((name, _)) = take_ident(after) {
                push_symbol(&mut symbols, name, "enum", line_no, trimmed);
                continue;
            }
        }
        if let Some(after) = strip_keyword(rest, "class").or_else(|| strip_keyword(rest, "object"))
        {
            if let Some((name, _)) = take_ident(after) {
                push_symbol(&mut symbols, name, "class", line_no, trimmed);
                continue;
            }
        }
        if let Some(after) = strip_keyword(rest, "interface") {
            if let Some((name, _)) = take_ident(after) {
                push_symbol(&mut symbols, name, "interface", line_no, trimmed);
                continue;
            }
        }
        if let Some(after) = strip_keyword(rest, "typealias") {
            if let Some((name, _)) = take_ident(after) {
                push_symbol(&mut symbols, name, "type", line_no, trimmed);
                continue;
            }
        }
        if let Some(after) = strip_keyword(rest, "fun") {
            // Skip optional `<T>` generics before fun name
            let mut fn_head = after.trim_start();
            if fn_head.starts_with('<') {
                if let Some(gt) = fn_head.find('>') {
                    fn_head = fn_head[gt + 1..].trim_start();
                }
            }
            // Handle extension receiver `Type.name(`
            if let Some(paren) = fn_head.find('(') {
                let before = &fn_head[..paren];
                let name = before.rsplit('.').next().unwrap_or(before).trim();
                if let Some((ident, _)) = take_ident(name) {
                    let kind = if indent > 0 { "method" } else { "function" };
                    push_symbol(&mut symbols, ident, kind, line_no, trimmed);
                    continue;
                }
            }
        }
        if is_const_kw || indent == 0 {
            if let Some(after) = strip_keyword(rest, "val") {
                if let Some((name, _)) = take_ident(after) {
                    push_symbol(&mut symbols, name, "const", line_no, trimmed);
                }
            }
        }
    }
    symbols
}

pub fn extract_symbols(language: &str, content: &str) -> Vec<IndexedSymbol> {
    match language {
        "typescript" | "javascript" => extract_js_ts_symbols(content, false),
        "tsx" | "jsx" => extract_js_ts_symbols(content, true),
        "python" => extract_python_symbols(content),
        "rust" => extract_rust_symbols(content),
        "go" => extract_go_symbols(content),
        "c" | "cpp" => extract_c_cpp_symbols(content),
        "java" | "csharp" => extract_java_csharp_symbols(content),
        "ruby" => extract_ruby_symbols(content),
        "php" => extract_php_symbols(content),
        "swift" => extract_swift_symbols(content),
        "kotlin" => extract_kotlin_symbols(content),
        _ => Vec::new(),
    }
}

pub fn handle_index_workspace(params: &JsonValue) -> Result<JsonValue, String> {
    let started = Instant::now();
    let root_str = params
        .get("root")
        .and_then(JsonValue::as_str)
        .ok_or_else(|| "Missing required string parameter 'root'".to_string())?;
    let max_files = params
        .get("maxFiles")
        .and_then(JsonValue::as_usize)
        .unwrap_or(DEFAULT_MAX_FILES)
        .clamp(1, MAX_FILES_UPPER);
    let max_file_bytes = params
        .get("maxFileBytes")
        .and_then(JsonValue::as_u64)
        .unwrap_or(DEFAULT_MAX_FILE_BYTES);
    let excludes = params
        .get("exclude")
        .and_then(JsonValue::as_string_vec)
        .unwrap_or_else(default_excludes);

    let mut walked = walk_workspace(Path::new(root_str), &excludes, None)?;
    // Prioritize most recently modified files if workspace exceeds max_files
    walked.sort_by(|a, b| {
        b.mtime_ms
            .cmp(&a.mtime_ms)
            .then_with(|| a.rel_path.cmp(&b.rel_path))
    });

    let mut candidates = Vec::new();
    let mut skipped_initial = 0usize;
    for f in walked {
        if let Some(lang) = detect_language(&f.rel_path) {
            if candidates.len() < max_files {
                candidates.push((f, lang));
            } else {
                skipped_initial += 1;
            }
        } else {
            skipped_initial += 1;
        }
    }

    let next_idx = AtomicUsize::new(0);
    let skipped = AtomicUsize::new(skipped_initial);
    let indexed: Mutex<Vec<IndexedFile>> = Mutex::new(Vec::with_capacity(candidates.len()));

    let num_threads = thread::available_parallelism()
        .map(|n| n.get())
        .unwrap_or(4)
        .clamp(1, 16)
        .min(candidates.len().max(1));

    thread::scope(|s| {
        for _ in 0..num_threads {
            let cand_ref = &candidates;
            let next_ref = &next_idx;
            let skip_ref = &skipped;
            let out_ref = &indexed;

            s.spawn(move || {
                let mut local = Vec::new();
                loop {
                    let i = next_ref.fetch_add(1, Ordering::Relaxed);
                    if i >= cand_ref.len() {
                        break;
                    }
                    let (ref wf, lang) = cand_ref[i];
                    let Some(content) = read_source_guarded(&wf.abs_path, wf.size, max_file_bytes)
                    else {
                        skip_ref.fetch_add(1, Ordering::Relaxed);
                        continue;
                    };
                    let line_count = if content.is_empty() {
                        0
                    } else {
                        content.as_bytes().iter().filter(|&&b| b == b'\n').count() + 1
                    };
                    let symbols = extract_symbols(lang, &content);
                    local.push(IndexedFile {
                        path: wf.abs_path.to_string_lossy().to_string(),
                        relative_path: wf.rel_path.clone(),
                        language: lang,
                        mtime_ms: wf.mtime_ms,
                        size: wf.size,
                        line_count,
                        symbols,
                    });
                }
                if !local.is_empty() {
                    out_ref.lock().unwrap().extend(local);
                }
            });
        }
    });

    let mut files = indexed.into_inner().unwrap();
    files.sort_by(|a, b| a.relative_path.cmp(&b.relative_path));

    let duration_ms = started.elapsed().as_millis() as u64;

    let json_files: Vec<JsonValue> = files
        .into_iter()
        .map(|f| {
            let json_syms: Vec<JsonValue> = f
                .symbols
                .into_iter()
                .map(|sym| {
                    JsonValue::object(vec![
                        ("name", JsonValue::from(sym.name)),
                        ("kind", JsonValue::from(sym.kind)),
                        ("line", JsonValue::from(sym.line)),
                        ("signature", JsonValue::from(sym.signature)),
                    ])
                })
                .collect();

            JsonValue::object(vec![
                ("path", JsonValue::from(f.path)),
                ("relativePath", JsonValue::from(f.relative_path)),
                ("language", JsonValue::from(f.language)),
                ("mtimeMs", JsonValue::from(f.mtime_ms)),
                ("size", JsonValue::from(f.size)),
                ("lineCount", JsonValue::from(f.line_count)),
                ("symbols", JsonValue::Array(json_syms)),
            ])
        })
        .collect();

    Ok(JsonValue::object(vec![
        ("files", JsonValue::Array(json_files)),
        ("skipped", JsonValue::from(skipped.load(Ordering::Relaxed))),
        ("durationMs", JsonValue::from(duration_ms)),
    ]))
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::fs;
    use std::time::{SystemTime, UNIX_EPOCH};

    #[test]
    fn extracts_symbols_across_languages() {
        let tsx = r#"
export interface UserProps { id: string }
export type UserId = string
export const MAX_USERS = 100
export const UserCard = ({ id }: UserProps) => <div>{id}</div>
export async function fetchUser(id: UserId) {
    return id
}
export class UserStore {
    async loadAll() {
        return []
    }
}
"#;
        let tsx_syms = extract_symbols("tsx", tsx);
        let pairs: Vec<(&str, &str)> = tsx_syms
            .iter()
            .map(|s| (s.name.as_str(), s.kind))
            .collect();
        assert!(pairs.contains(&("UserProps", "interface")));
        assert!(pairs.contains(&("UserId", "type")));
        assert!(pairs.contains(&("MAX_USERS", "const")));
        assert!(pairs.contains(&("UserCard", "component")));
        assert!(pairs.contains(&("fetchUser", "function")));
        assert!(pairs.contains(&("UserStore", "class")));
        assert!(pairs.contains(&("loadAll", "method")));

        let rs = r#"
pub const VERSION: &str = "2.1.0";
pub struct Engine { pub id: u64 }
pub enum Mode { Fast, Safe }
pub trait Runner { fn run(&self); }
impl Runner for Engine {
    fn run(&self) {}
}
pub async fn start_engine() {}
"#;
        let rs_syms = extract_symbols("rust", rs);
        let rs_pairs: Vec<(&str, &str)> = rs_syms
            .iter()
            .map(|s| (s.name.as_str(), s.kind))
            .collect();
        assert!(rs_pairs.contains(&("VERSION", "const")));
        assert!(rs_pairs.contains(&("Engine", "struct")));
        assert!(rs_pairs.contains(&("Mode", "enum")));
        assert!(rs_pairs.contains(&("Runner", "trait")));
        assert!(rs_pairs.contains(&("Engine", "impl")));
        assert!(rs_pairs.contains(&("run", "method")));
        assert!(rs_pairs.contains(&("start_engine", "function")));

        let py = r#"
API_VERSION = "1.0"
class Indexer:
    async def scan(self):
        pass
def main():
    pass
"#;
        let py_syms = extract_symbols("python", py);
        let py_pairs: Vec<(&str, &str)> = py_syms
            .iter()
            .map(|s| (s.name.as_str(), s.kind))
            .collect();
        assert!(py_pairs.contains(&("API_VERSION", "const")));
        assert!(py_pairs.contains(&("Indexer", "class")));
        assert!(py_pairs.contains(&("scan", "method")));
        assert!(py_pairs.contains(&("main", "function")));
    }

    #[test]
    fn index_workspace_indexes_multi_language_directory() {
        let nanos = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .unwrap()
            .as_nanos();
        let root = std::env::temp_dir().join(format!("kalynt-index-test-{nanos}"));
        fs::create_dir_all(root.join("src")).unwrap();
        fs::write(
            root.join("src/App.tsx"),
            "export const App = () => <main />;\nexport function helper() { return 1; }\n",
        )
        .unwrap();
        fs::write(
            root.join("src/server.go"),
            "package main\ntype Server struct{}\nfunc (s *Server) Start() {}\nfunc main() {}\n",
        )
        .unwrap();
        fs::write(root.join("notes.bin"), [0x00u8, 0xFF, 0xFE]).unwrap();

        let res = handle_index_workspace(&JsonValue::object(vec![(
            "root",
            JsonValue::from(root.to_string_lossy().to_string()),
        )]))
        .unwrap();
        let _ = fs::remove_dir_all(&root);

        let files = res.get("files").and_then(JsonValue::as_array).unwrap();
        assert_eq!(files.len(), 2);
        assert_eq!(res.get("skipped").and_then(JsonValue::as_usize), Some(1));
        assert!(res.get("durationMs").and_then(JsonValue::as_u64).is_some());
    }
}
