// SPDX-License-Identifier: AGPL-3.0-only
use super::{decode, encode, hash, kdf, random, Key, Params};
use aes_gcm_siv::{
    aead::{AeadInPlace, KeyInit},
    Aes256GcmSiv, Nonce,
};
use serde::{Deserialize, Serialize};
use std::collections::BTreeMap;
use std::fs::{File, OpenOptions};
use std::io::{BufReader, ErrorKind};
use std::path::{Path, PathBuf};
use subtle::ConstantTimeEq;
use tempfile::NamedTempFile;
use zeroize::Zeroizing;

#[derive(Deserialize, Serialize)]
#[serde(tag = "wrapMode", rename_all = "kebab-case", deny_unknown_fields)]
enum Wrapping {
    OsKeychain {
        #[serde(rename = "wrappedKey")]
        wrapped_key: String,
    },
    Passphrase {
        #[serde(rename = "wrappedKey")]
        wrapped_key: String,
        #[serde(rename = "memoryKiB")]
        memory_kib: u32,
        #[serde(rename = "wrapSalt")]
        salt: String,
    },
}

#[derive(Deserialize, Serialize)]
#[serde(deny_unknown_fields)]
struct Entry {
    version: u64,
    sealed: String,
}

#[derive(Deserialize, Serialize)]
struct Document {
    version: u8,
    salt: String,
    #[serde(flatten)]
    wrapping: Wrapping,
    entries: BTreeMap<String, Entry>,
    // Authenticate the entire directory, including absent entries, versions and wrapping metadata.
    authenticator: String,
}

impl Document {
    fn aad(&self) -> Result<Vec<u8>, String> {
        serde_json::to_vec(&(
            "kalynt:v3:vault:directory",
            self.version,
            &self.salt,
            &self.wrapping,
            &self.entries,
        ))
        .map_err(|_| "Cannot encode vault directory".into())
    }

    fn key(&self, vmk: &Key, label: &str) -> Result<Key, String> {
        Ok(kdf::expand(
            &*decode::<32>(&self.salt)?,
            vmk.as_ref(),
            label.as_bytes(),
        ))
    }

    fn authenticate(&self, vmk: &Key) -> Result<(), String> {
        let key = self.key(vmk, "kalynt:v3:vault:directory")?;
        if !open(&key, &self.authenticator, &self.aad()?)?.is_empty() {
            return Err("Vault authentication failed".into());
        }
        Ok(())
    }

    fn read(path: &Path) -> Result<Self, String> {
        let f = File::open(path).map_err(|e| e.to_string())?;
        let doc: Self =
            serde_json::from_reader(BufReader::new(f)).map_err(|_| "Invalid vault document")?;
        if doc.version != 3 {
            return Err("Unsupported vault version".into());
        }
        Ok(doc)
    }

    fn persist(&mut self, path: &Path, vmk: &Key, create: bool) -> Result<(), String> {
        let key = self.key(vmk, "kalynt:v3:vault:directory")?;
        self.authenticator = seal(&key, &[], &self.aad()?)?;
        let dir = path.parent().ok_or("Missing vault directory")?;
        let mut temp = NamedTempFile::new_in(dir).map_err(|e| e.to_string())?;
        serde_json::to_writer(temp.as_file_mut(), self).map_err(|e| e.to_string())?;
        temp.as_file().sync_all().map_err(|e| e.to_string())?;
        let mut retries = 0;
        loop {
            let result = if create {
                temp.persist_noclobber(path)
            } else {
                temp.persist(path)
            };
            match result {
                Ok(_) => break,
                Err(err)
                    if cfg!(windows)
                        && retries < 5
                        && matches!(err.error.raw_os_error(), Some(5 | 32 | 33)) =>
                {
                    retries += 1;
                    temp = err.file;
                    std::thread::sleep(std::time::Duration::from_millis(10 << retries));
                }
                Err(err) => return Err(err.error.to_string()),
            }
        }
        #[cfg(unix)]
        File::open(dir)
            .and_then(|d| d.sync_all())
            .map_err(|e| e.to_string())?;
        Ok(())
    }
}

pub(super) fn seal(key: &Key, text: &[u8], aad: &[u8]) -> Result<String, String> {
    let nonce = random::<12>()?;
    let cipher = Aes256GcmSiv::new(key.as_ref().into());
    let mut buf = Zeroizing::new(text.to_vec());
    let tag = cipher
        .encrypt_in_place_detached(Nonce::from_slice(&nonce), aad, &mut buf)
        .map_err(|_| "Vault encryption failed")?;
    let mut sealed = Vec::with_capacity(12 + buf.len() + 16);
    sealed.extend(nonce);
    sealed.extend_from_slice(&buf);
    sealed.extend(tag);
    Ok(encode(sealed))
}

fn open(key: &Key, sealed: &str, aad: &[u8]) -> Result<Zeroizing<Vec<u8>>, String> {
    let bytes = super::bytes(sealed)?;
    if bytes.len() < 28 {
        return Err("Invalid encrypted value".into());
    }
    let (nonce, body) = bytes.split_at(12);
    let (ct, tag) = body.split_at(body.len() - 16);
    let mut plain = Zeroizing::new(ct.to_vec());
    Aes256GcmSiv::new(key.as_ref().into())
        .decrypt_in_place_detached(Nonce::from_slice(nonce), aad, &mut plain, tag.into())
        .map_err(|_| "Vault authentication failed")?;
    Ok(plain)
}

pub struct Vault {
    path: PathBuf,
    vmk: Key,
    _lock: File,
}

impl Vault {
    fn lock_path(path: &Path) -> Result<File, String> {
        if !path.is_absolute() {
            return Err("Vault requires an absolute path".into());
        }
        let mut name = path.as_os_str().to_os_string();
        name.push(".lock");
        let mut opts = OpenOptions::new();
        opts.create(true).truncate(false).read(true).write(true);
        #[cfg(unix)]
        {
            use std::os::unix::fs::OpenOptionsExt;
            opts.mode(0o600);
        }
        let file = opts.open(name).map_err(|e| e.to_string())?;
        file.try_lock().map_err(|_| "Vault is already in use")?;
        Ok(file)
    }

    pub fn status(path: &Path, active: Option<&Vault>) -> Result<serde_json::Value, String> {
        use serde_json::json;
        match std::fs::metadata(path) {
            Err(e) if e.kind() == ErrorKind::NotFound => {
                return Ok(json!({"exists":false,"unlocked":false}))
            }
            Err(e) => return Err(e.to_string()),
            Ok(_) => {}
        }
        let doc = Document::read(path)?;
        let unlocked = active.is_some_and(|v| v.path == path);
        Ok(match doc.wrapping {
            Wrapping::OsKeychain { wrapped_key } => {
                json!({"exists":true,"unlocked":unlocked,"wrapMode":"os-keychain","wrappedKey":wrapped_key})
            }
            Wrapping::Passphrase { .. } => {
                json!({"exists":true,"unlocked":unlocked,"wrapMode":"passphrase"})
            }
        })
    }

    pub fn init(path: &Path, p: &Params) -> Result<Self, String> {
        let lock = Self::lock_path(path)?;
        if path.try_exists().map_err(|e| e.to_string())? {
            return Err("Vault already exists".into());
        }
        let (vmk, wrapping) = match p.passphrase.as_deref() {
            Some(password) if p.master_key.is_none() && p.wrapped_key.is_none() => {
                let memory_kib = p.memory_kib.ok_or("Missing Argon2 memory cost")?;
                let salt = random::<32>()?;
                let kek = kdf::passphrase_key(password.as_bytes(), &salt, memory_kib)?;
                let vmk = Zeroizing::new(random::<32>()?);
                let wrapped_key = seal(&kek, vmk.as_ref(), b"kalynt:v3:vault:vmk-wrap")?;
                (
                    vmk,
                    Wrapping::Passphrase {
                        wrapped_key,
                        salt: encode(salt),
                        memory_kib,
                    },
                )
            }
            None => {
                let vmk = decode::<32>(p.master_key.as_deref().ok_or("Missing master key")?)?;
                let wrapped_key = p
                    .wrapped_key
                    .as_ref()
                    .filter(|v| !v.is_empty())
                    .ok_or("Missing OS-wrapped key")?
                    .clone();
                (vmk, Wrapping::OsKeychain { wrapped_key })
            }
            _ => return Err("Ambiguous wrapping mode".into()),
        };
        let mut doc = Document {
            version: 3,
            salt: encode(random::<32>()?),
            wrapping,
            entries: BTreeMap::new(),
            authenticator: String::new(),
        };
        doc.persist(path, &vmk, true)?;
        Ok(Self {
            path: path.into(),
            vmk,
            _lock: lock,
        })
    }

    pub fn unlock(path: &Path, p: &Params) -> Result<Self, String> {
        let lock = Self::lock_path(path)?;
        let doc = Document::read(path)?;
        let vmk = match &doc.wrapping {
            Wrapping::OsKeychain { .. } => {
                decode::<32>(p.master_key.as_deref().ok_or("Missing master key")?)?
            }
            Wrapping::Passphrase {
                wrapped_key,
                salt,
                memory_kib,
            } => {
                let password = p.passphrase.as_deref().ok_or("Passphrase required")?;
                let kek =
                    kdf::passphrase_key(password.as_bytes(), &*decode::<32>(salt)?, *memory_kib)?;
                let plain = open(&kek, wrapped_key, b"kalynt:v3:vault:vmk-wrap")?;
                Key::new(
                    plain
                        .as_slice()
                        .try_into()
                        .map_err(|_| "Invalid master key")?,
                )
            }
        };
        doc.authenticate(&vmk)?;
        Ok(Self {
            path: path.into(),
            vmk,
            _lock: lock,
        })
    }

    fn document(&self) -> Result<Document, String> {
        let doc = Document::read(&self.path)?;
        doc.authenticate(&self.vmk)?;
        Ok(doc)
    }

    pub fn set_passphrase(&self, password: &str, memory_kib: u32) -> Result<(), String> {
        let mut doc = self.document()?;
        let salt = random::<32>()?;
        let kek = kdf::passphrase_key(password.as_bytes(), &salt, memory_kib)?;
        doc.wrapping = Wrapping::Passphrase {
            wrapped_key: seal(&kek, self.vmk.as_ref(), b"kalynt:v3:vault:vmk-wrap")?,
            salt: encode(salt),
            memory_kib,
        };
        doc.persist(&self.path, &self.vmk, false)
    }

    pub fn get(&self, name: &str) -> Result<Option<Zeroizing<Vec<u8>>>, String> {
        let doc = self.document()?;
        let Some(entry) = doc.entries.get(name) else {
            return Ok(None);
        };
        let key = doc.key(&self.vmk, &format!("kalynt:v3:vault:entry:{name}"))?;
        let aad = format!("kalynt:v3:vault-entry:v1|{name}|{}", entry.version);
        open(&key, &entry.sealed, aad.as_bytes()).map(Some)
    }

    pub fn set(&self, name: &str, value: &[u8]) -> Result<(), String> {
        let mut doc = self.document()?;
        let version = doc
            .entries
            .get(name)
            .map_or(0, |e| e.version)
            .checked_add(1)
            .ok_or("Version exhausted")?;
        let key = doc.key(&self.vmk, &format!("kalynt:v3:vault:entry:{name}"))?;
        let aad = format!("kalynt:v3:vault-entry:v1|{name}|{version}");
        doc.entries.insert(
            name.to_owned(),
            Entry {
                version,
                sealed: seal(&key, value, aad.as_bytes())?,
            },
        );
        doc.persist(&self.path, &self.vmk, false)
    }

    pub fn delete(&self, name: &str) -> Result<(), String> {
        let mut doc = self.document()?;
        if doc.entries.remove(name).is_some() {
            doc.persist(&self.path, &self.vmk, false)?;
        }
        Ok(())
    }

    pub fn list(&self) -> Result<Vec<String>, String> {
        Ok(self.document()?.entries.into_keys().collect())
    }
    pub fn has(&self, name: &str) -> Result<bool, String> {
        Ok(self.document()?.entries.contains_key(name))
    }

    pub fn blob(
        &self,
        purpose: &str,
        scope: &str,
        input: &str,
        encrypt: bool,
    ) -> Result<String, String> {
        if scope.trim().is_empty() {
            return Err("Missing blob scope".into());
        }
        let domain = match purpose {
            "aime" => format!("kalynt:v3:vault:aime:{}", hash::sha3(scope.as_bytes())),
            "room-idb" => format!("kalynt:v3:vault:room-idb:{}", scope.trim().to_lowercase()),
            _ => return Err("Unknown blob purpose".into()),
        };
        let key = self.document()?.key(&self.vmk, &domain)?;
        if encrypt {
            let data = super::bytes(input)?;
            let digest = hash::merkle(data.chunks(1024));
            let mut plain = Zeroizing::new(Vec::with_capacity(32 + data.len()));
            plain.extend(digest.as_bytes());
            plain.extend(data.iter());
            seal(&key, &plain, domain.as_bytes())
        } else {
            let plain = open(&key, input, domain.as_bytes())?;
            if plain.len() < 32 {
                return Err("Invalid blob envelope".into());
            }
            let (digest, content) = plain.split_at(32);
            if !bool::from(digest.ct_eq(hash::merkle(content.chunks(1024)).as_bytes())) {
                return Err("BLAKE3 root mismatch".into());
            }
            Ok(encode(content))
        }
    }
}
