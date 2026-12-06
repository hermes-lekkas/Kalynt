// SPDX-License-Identifier: AGPL-3.0-only
//! Kalynt native cryptography and acceleration engine (`kalynt-core`).
//! Communicates via NDJSON JSON-RPC over stdin/stdout and exits cleanly on stdin EOF.

mod crypto;
mod fs_ops;
mod glob;
mod index;
mod json;
mod search;
mod sha256;

use std::io::{self, BufRead, Write};

use json::JsonValue;
use serde::Deserialize;
use serde_json::{value::RawValue, Value};
use zeroize::{Zeroize, Zeroizing};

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

#[derive(Deserialize)]
struct Request<'a> {
    id: Option<u64>,
    method: &'a str,
    #[serde(borrow)]
    params: Option<&'a RawValue>,
}

fn process_request_line(line: &str, vault: &mut Option<crypto::Vault>) -> Zeroizing<String> {
    let mut id = None;
    let result = (|| {
        let req: Request = serde_json::from_str(line).map_err(|_| "Invalid JSON request")?;
        id = req.id;
        if crypto::handles(req.method) {
            return crypto::dispatch(vault, req.method, req.params);
        }
        let params = json::parse(req.params.map_or("{}", RawValue::get))?;
        let result = dispatch_method(req.method, &params)?;
        serde_json::from_str(&result.to_json_string()).map_err(|_| "Invalid native response".into())
    })();
    let mut response = match result {
        Ok(value) => {
            let mut response = serde_json::json!({"id":id,"ok":true});
            response["result"] = value;
            response
        }
        Err(error) => serde_json::json!({"id":id, "ok":false, "error":error}),
    };
    let wire = Zeroizing::new(response.to_string());
    if let Some(Value::String(secret)) = response.get_mut("result") {
        secret.zeroize();
    }
    wire
}

fn main() {
    let args: Vec<_> = std::env::args().skip(1).collect();
    if args.first().is_some_and(|s| s == "trust") {
        if let Err(e) = crypto::trust::cli(&args[1..]) { eprintln!("{e}"); std::process::exit(1); }
        return;
    }
    for arg in args {
        if arg == "--version" || arg == "-V" {
            println!("kalynt-core {VERSION}");
            return;
        }
    }

    let stdin = io::stdin();
    let stdout = io::stdout();
    let mut reader = stdin.lock();
    let mut writer = stdout.lock();
    let mut vault = None;
    let mut line = Zeroizing::new(String::new());

    loop {
        line.zeroize();
        match reader.read_line(&mut line) {
            Ok(0) => break, // Clean exit on stdin EOF
            Ok(_) => {
                let trimmed = line.trim();
                if trimmed.is_empty() {
                    continue;
                }
                let response = process_request_line(trimmed, &mut vault);
                if writeln!(writer, "{}", response.as_str()).is_err() || writer.flush().is_err() {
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
        let ping_resp = process_request_line(r#"{"id":1,"method":"ping","params":{}}"#, &mut None);
        let parsed = json::parse(&ping_resp).unwrap();
        assert_eq!(parsed.get("id").and_then(JsonValue::as_i64), Some(1));
        assert_eq!(parsed.get("ok").and_then(JsonValue::as_bool), Some(true));
        let res = parsed.get("result").unwrap();
        assert_eq!(res.get("pong").and_then(JsonValue::as_bool), Some(true));
        assert_eq!(
            res.get("version").and_then(JsonValue::as_str),
            Some(env!("CARGO_PKG_VERSION"))
        );

        let err_resp = process_request_line(
            r#"{"id":2,"method":"does_not_exist","params":{}}"#,
            &mut None,
        );
        let err_parsed = json::parse(&err_resp).unwrap();
        assert_eq!(err_parsed.get("id").and_then(JsonValue::as_i64), Some(2));
        assert_eq!(
            err_parsed.get("ok").and_then(JsonValue::as_bool),
            Some(false)
        );
        assert!(err_parsed
            .get("error")
            .and_then(JsonValue::as_str)
            .unwrap()
            .contains("Unknown method"));
    }
}
