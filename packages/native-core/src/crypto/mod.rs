// SPDX-License-Identifier: AGPL-3.0-only
mod hash;
mod identity;
mod kdf;
mod mls;
pub mod trust;
mod vault;

use base64::{engine::general_purpose::STANDARD, Engine};
use kdf::Key;
use serde::Deserialize;
use serde_json::{json, value::RawValue, Value};
use std::path::Path;
pub use vault::Vault;
use zeroize::{Zeroize, ZeroizeOnDrop, Zeroizing};

#[derive(Default, Deserialize, Zeroize, ZeroizeOnDrop)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct Params {
    path: Option<String>,
    key: Option<String>,
    value: Option<String>,
    data: Option<String>,
    chunks: Option<Vec<String>>,
    scope: Option<String>,
    purpose: Option<String>,
    master_key: Option<String>,
    wrapped_key: Option<String>,
    passphrase: Option<String>,
    #[serde(rename = "memoryKiB")]
    memory_kib: Option<u32>,
    salt: Option<String>,
    ikm: Option<String>,
    info: Option<String>,
    manifest: Option<String>,
    owner: Option<String>,
    signature: Option<String>,
    public_key: Option<String>,
    context: Option<String>,
    kind: Option<String>,
    id: Option<String>,
    version: Option<String>,
    filename: Option<String>,
}

fn text<'a>(field: &'a Option<String>, name: &str) -> Result<&'a str, String> {
    field.as_deref().ok_or_else(|| format!("Missing {name}"))
}

fn bytes(s: &str) -> Result<Zeroizing<Vec<u8>>, String> {
    STANDARD
        .decode(s)
        .map(Zeroizing::new)
        .map_err(|_| "Invalid base64".into())
}

fn encode(v: impl AsRef<[u8]>) -> String {
    STANDARD.encode(v)
}

fn decode<const N: usize>(s: &str) -> Result<Zeroizing<[u8; N]>, String> {
    let v = bytes(s)?;
    Ok(Zeroizing::new(
        v.as_slice().try_into().map_err(|_| "Wrong field length")?,
    ))
}

fn random<const N: usize>() -> Result<[u8; N], String> {
    let mut value = [0; N];
    getrandom::getrandom(&mut value).map_err(|_| "System random source failed")?;
    Ok(value)
}

pub fn handles(method: &str) -> bool {
    [
        "crypto_",
        "vault_",
        "kdf_",
        "hash_",
        "blake3_",
        "trust_",
        "identity_",
        "mls_",
    ]
    .iter()
    .any(|prefix| method.starts_with(prefix))
}

pub fn dispatch(
    active: &mut Option<Vault>,
    method: &str,
    raw: Option<&RawValue>,
) -> Result<Value, String> {
    let p: Params = match raw {
        None => Params::default(),
        Some(raw) => serde_json::from_str(raw.get()).map_err(|_| "Invalid crypto parameters")?,
    };
    let get_path = || text(&p.path, "vault path").map(Path::new);
    let get_key = || -> Result<&str, String> {
        let key = text(&p.key, "entry name")?;
        if key.is_empty() || key.len() > 4096 || key.starts_with("kalynt:internal:") {
            return Err("Invalid entry name".into());
        }
        Ok(key)
    };
    match method {
        "crypto_info" => {
            return Ok(
                json!({"version":3,"vault":"AES-256-GCM-SIV","kdf":"Argon2id","hashes":["SHA3-512","BLAKE3"],"pinnedRoots":trust::root_fingerprints()?}),
            )
        }
        "hash_sha3_512" => return Ok(hash::sha3(&bytes(text(&p.data, "data")?)?).into()),
        "hash_blake3" => {
            return Ok(blake3::hash(&bytes(text(&p.data, "data")?)?)
                .to_hex()
                .to_string()
                .into())
        }
        "blake3_merkle" => {
            let chunks = p.chunks.as_ref().ok_or("Missing chunks")?;
            let mut hasher = blake3::Hasher::new();
            for chunk in chunks {
                hasher.update(&bytes(chunk)?);
            }
            return Ok(hasher.finalize().to_hex().to_string().into());
        }
        "kdf_argon2id" => {
            let salt = decode::<32>(text(&p.salt, "salt")?)?;
            let key = kdf::passphrase_key(
                text(&p.passphrase, "passphrase")?.as_bytes(),
                &salt,
                p.memory_kib.ok_or("Missing memoryKiB")?,
            )?;
            return Ok(encode(key.as_ref()).into());
        }
        "kdf_hkdf_sha512" => {
            let info = text(&p.info, "info")?;
            if !info.starts_with("kalynt:v3:") || !info.is_ascii() {
                return Err("Invalid HKDF domain".into());
            }
            let key = kdf::expand(
                &bytes(text(&p.salt, "salt")?)?,
                &bytes(text(&p.ikm, "ikm")?)?,
                info.as_bytes(),
            );
            return Ok(encode(key.as_ref()).into());
        }
        "vault_status" => return Vault::status(get_path()?, active.as_ref()),
        "vault_init" | "vault_unlock" => {
            if active.is_some() {
                return Err("Lock the open vault first".into());
            }
            let path = get_path()?;
            *active = Some(if method == "vault_init" {
                Vault::init(path, &p)?
            } else {
                Vault::unlock(path, &p)?
            });
            return Ok(true.into());
        }
        "vault_lock" => {
            *active = None;
            return Ok(true.into());
        }
        _ => {}
    }
    if method == "identity_peer_id" {
        return Ok(identity::peer_id(&bytes(text(&p.public_key, "public key")?)?)?.into());
    }
    if method == "identity_verify" {
        return Ok(identity::verify(
            &bytes(text(&p.public_key, "public key")?)?,
            &bytes(text(&p.signature, "signature")?)?,
            text(&p.context, "context")?,
            &bytes(text(&p.data, "data")?)?,
        )?
        .into());
    }
    if matches!(
        method,
        "trust_verify_manifest" | "trust_verify_file" | "trust_verify_directory"
    ) {
        let doc = trust::Manifest::verified(
            text(&p.manifest, "manifest")?,
            text(&p.signature, "signature")?,
        )?;
        doc.check_subject(
            text(&p.kind, "kind")?,
            text(&p.id, "id")?,
            text(&p.version, "version")?,
        )?;
        if method != "trust_verify_manifest" {
            if method == "trust_verify_file" {
                doc.check_file(get_path()?, text(&p.filename, "artifact filename")?)?;
            } else {
                doc.check_directory(get_path()?)?;
            }
            doc.check_sequence(active.as_ref().ok_or("Vault is locked")?)?;
        }
        return Ok(true.into());
    }
    let vault = active.as_ref().ok_or("Vault is locked")?;
    if method.starts_with("mls_") {
        return mls::dispatch(vault, method, &p);
    }
    match method {
        "identity_init" | "identity_public" => {
            Ok(identity::Identity::load(vault, method == "identity_init")?.public())
        }
        "identity_sign" => Ok(identity::Identity::load(vault, false)?
            .sign(
                text(&p.context, "context")?,
                &bytes(text(&p.data, "data")?)?,
            )?
            .into()),
        "vault_set_passphrase" => {
            vault.set_passphrase(
                text(&p.passphrase, "passphrase")?,
                p.memory_kib.ok_or("Missing memoryKiB")?,
            )?;
            Ok(true.into())
        }
        "vault_set" => {
            vault.set(get_key()?, text(&p.value, "entry value")?.as_bytes())?;
            Ok(true.into())
        }
        "vault_get" => match vault.get(get_key()?)? {
            Some(data) => Ok(std::str::from_utf8(&data)
                .map_err(|_| "Invalid UTF-8 entry")?
                .into()),
            None => Ok(Value::Null),
        },
        "vault_has" => Ok(vault.has(get_key()?)?.into()),
        "vault_list" => Ok(vault.list()?.into()),
        "vault_delete" => {
            vault.delete(get_key()?)?;
            Ok(true.into())
        }
        "vault_encrypt_blob" | "vault_decrypt_blob" => Ok(vault
            .blob(
                text(&p.purpose, "purpose")?,
                text(&p.scope, "scope")?,
                text(&p.data, "data")?,
                method == "vault_encrypt_blob",
            )?
            .into()),
        _ => Err("Unknown crypto method".into()),
    }
}

#[cfg(test)]
mod tests;
