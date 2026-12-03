// SPDX-License-Identifier: AGPL-3.0-only
//! Kalynt zero-dependency native Rust acceleration engine (`kalynt-core`).
//! Communicates via NDJSON JSON-RPC over stdin/stdout and exits cleanly on stdin EOF.

mod fs_ops;
mod glob;
mod index;
mod json;
mod search;
mod sha256;

use std::io::{self, BufRead, BufReader, BufWriter, Write};

use json::JsonValue;

const VERSION: &str = env!("CARGO_PKG_VERSION");

fn dispatch_method(method: &str, params: &JsonValue) -> Result<JsonValue, String> {
    match method {
        "ping" => Ok(JsonValue::object(vec![
            ("pong", JsonValue::from(true)),
            ("version", JsonValue::from(VERSION)),
        ])),
        "search" => search::handle_search(params),
        "glob" => glob::handle_glob(params),
        "index_workspace" => index::handle_index_workspace(params),
        "copy_path" => fs_ops::handle_copy_path(params),
        "sha256_file" => sha256::handle_sha256_file(params),
        other => Err(format!("Unknown method: {other}")),
    }
}

fn process_request_line(line: &str) -> String {
    let parsed = match json::parse(line) {
        Ok(v) => v,
        Err(err) => {
            return JsonValue::object(vec![
                ("id", JsonValue::Null),
                ("ok", JsonValue::from(false)),
                ("error", JsonValue::from(format!("Invalid JSON: {err}"))),
            ])
            .to_json_string();
        }
    };

    let id = parsed.get("id").cloned().unwrap_or(JsonValue::Null);
    let method = match parsed.get("method").and_then(JsonValue::as_str) {
        Some(m) => m,
        None => {
            return JsonValue::object(vec![
                ("id", id),
                ("ok", JsonValue::from(false)),
                ("error", JsonValue::from("Missing required string field 'method'")),
            ])
            .to_json_string();
        }
    };

    let empty_params = JsonValue::Object(Vec::new());
    let params = parsed.get("params").unwrap_or(&empty_params);

    match dispatch_method(method, params) {
        Ok(result) => JsonValue::object(vec![
            ("id", id),
            ("ok", JsonValue::from(true)),
            ("result", result),
        ])
        .to_json_string(),
        Err(error) => JsonValue::object(vec![
            ("id", id),
            ("ok", JsonValue::from(false)),
            ("error", JsonValue::from(error)),
        ])
        .to_json_string(),
    }
}

fn main() {
    for arg in std::env::args().skip(1) {
        if arg == "--version" || arg == "-V" {
            println!("kalynt-core {VERSION}");
            return;
        }
    }

    let stdin = io::stdin();
    let stdout = io::stdout();
    let mut reader = BufReader::new(stdin.lock());
    let mut writer = BufWriter::new(stdout.lock());
    let mut line = String::new();

    loop {
        line.clear();
        match reader.read_line(&mut line) {
            Ok(0) => break, // Clean exit on stdin EOF
            Ok(_) => {
                let trimmed = line.trim();
                if trimmed.is_empty() {
                    continue;
                }
                let response = process_request_line(trimmed);
                if writeln!(writer, "{response}").is_err() || writer.flush().is_err() {
                    break; // Broken pipe — exit cleanly
                }
            }
            Err(_) => break,
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn rpc_ping_and_unknown_method() {
        let ping_resp = process_request_line(r#"{"id":1,"method":"ping","params":{}}"#);
        let parsed = json::parse(&ping_resp).unwrap();
        assert_eq!(parsed.get("id").and_then(JsonValue::as_i64), Some(1));
        assert_eq!(parsed.get("ok").and_then(JsonValue::as_bool), Some(true));
        let res = parsed.get("result").unwrap();
        assert_eq!(res.get("pong").and_then(JsonValue::as_bool), Some(true));
        assert_eq!(
            res.get("version").and_then(JsonValue::as_str),
            Some(env!("CARGO_PKG_VERSION"))
        );

        let err_resp = process_request_line(r#"{"id":2,"method":"does_not_exist","params":{}}"#);
        let err_parsed = json::parse(&err_resp).unwrap();
        assert_eq!(err_parsed.get("id").and_then(JsonValue::as_i64), Some(2));
        assert_eq!(err_parsed.get("ok").and_then(JsonValue::as_bool), Some(false));
        assert!(err_parsed
            .get("error")
            .and_then(JsonValue::as_str)
            .unwrap()
            .contains("Unknown method"));
    }
}
