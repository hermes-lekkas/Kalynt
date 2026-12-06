// SPDX-License-Identifier: AGPL-3.0-only
use super::{bytes, encode, vault::Vault};
use serde::{Deserialize, Serialize};
use sha3::{Digest, Sha3_512};
use slh_dsa::{
    signature::{Signer, Verifier},
    Shake256s, Signature, SigningKey, VerifyingKey,
};
use std::collections::BTreeSet;
use std::fs::{self, File, OpenOptions};
use std::io::{Read, Write};
use std::path::Path;
use zeroize::Zeroizing;

const PREFIX: &[u8] = b"kalynt:v3:slh-dsa-shake-256s:";
const ROOTS: &str = include_str!("trust-roots.txt");

pub fn root_fingerprints() -> Result<Vec<String>, String> {
    ROOTS.lines().filter(|s| !s.is_empty()).map(|s| {
        let key = bytes(s)?;
        VerifyingKey::<Shake256s>::try_from(key.as_slice()).map_err(|_| "Invalid compiled trust root")?;
        Ok(format!("{:x}", sha3::Sha3_256::digest(&*key)))
    }).collect()
}

#[derive(Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
struct Artifact {
    filename: String,
    bytes: u64,
    sha3_512: String,
    blake3: String,
}

#[derive(Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct Manifest {
    schema: String,
    kind: String,
    id: String,
    version: String,
    release_sequence: u64,
    issued_at: String,
    artifacts: Vec<Artifact>,
}

impl Manifest {
    fn parse(raw: &str) -> Result<Self, String> {
        let doc: Self = serde_json::from_str(raw).map_err(|_| "Invalid trust manifest")?;
        if doc.schema != "kalynt:trust-manifest:v3"
            || !matches!(doc.kind.as_str(), "release" | "plugin")
            || doc.id.is_empty()
            || doc.version.is_empty()
            || doc.issued_at.is_empty()
            || doc.release_sequence == 0
            || doc.release_sequence > (1 << 53) - 1
            || doc.artifacts.is_empty()
        {
            return Err("Invalid manifest metadata".into());
        }
        let mut names = BTreeSet::new();
        for a in &doc.artifacts {
            let hash = |s: &str, len| {
                s.len() == len
                    && s.bytes()
                        .all(|c| c.is_ascii_digit() || (b'a'..=b'f').contains(&c))
            };
            if a.filename.contains(['\\', ':'])
                || a.filename
                    .split('/')
                    .any(|p| p.is_empty() || p == "." || p == "..")
                || !names.insert(&a.filename)
                || a.bytes > (1 << 53) - 1
                || !hash(&a.sha3_512, 128)
                || !hash(&a.blake3, 64)
            {
                return Err("Invalid manifest artifact".into());
            }
        }
        Ok(doc)
    }

    fn signed_bytes(&self) -> Result<Vec<u8>, String> {
        let mut data = PREFIX.to_vec();
        serde_json_canonicalizer::to_writer(self, &mut data)
            .map_err(|_| "Invalid canonical manifest")?;
        Ok(data)
    }

    pub fn verified(raw: &str, signature: &str) -> Result<Self, String> {
        Self::verify_with_roots(raw, signature, ROOTS)
    }

    fn verify_with_roots(raw: &str, signature: &str, roots: &str) -> Result<Self, String> {
        let doc = Self::parse(raw)?;
        let sig = Signature::<Shake256s>::try_from(bytes(signature.trim())?.as_slice())
            .map_err(|_| "Invalid signature length")?;
        let data = doc.signed_bytes()?;
        for root in roots.lines().filter(|line| !line.is_empty()) {
            let vk = VerifyingKey::<Shake256s>::try_from(bytes(root)?.as_slice())
                .map_err(|_| "Invalid compiled trust root")?;
            if vk.verify(&data, &sig).is_ok() {
                return Ok(doc);
            }
        }
        Err("Manifest signature is invalid".into())
    }

    pub fn check_subject(&self, kind: &str, id: &str, version: &str) -> Result<(), String> {
        if self.kind != kind || self.id != id || self.version != version {
            return Err("Signed artifact identity mismatch".into());
        }
        Ok(())
    }

    pub fn check_file(&self, path: &Path, filename: &str) -> Result<(), String> {
        let a = self
            .artifacts
            .iter()
            .find(|a| a.filename == filename)
            .ok_or("Artifact missing from signed manifest")?;
        let mut file = File::open(path).map_err(|e| e.to_string())?;
        let meta = file.metadata().map_err(|e| e.to_string())?;
        if !meta.is_file() || meta.len() != a.bytes {
            return Err("Artifact size mismatch".into());
        }
        let mut sha = Sha3_512::new();
        let mut blake = blake3::Hasher::new();
        let mut buf = [0; 65536];
        let mut size = 0u64;
        loop {
            let n = file.read(&mut buf).map_err(|e| e.to_string())?;
            if n == 0 {
                break;
            }
            sha.update(&buf[..n]);
            blake.update(&buf[..n]);
            size += n as u64;
        }
        if size != a.bytes
            || format!("{:x}", sha.finalize()) != a.sha3_512
            || blake.finalize().to_hex().as_str() != a.blake3
        {
            return Err("Artifact digest mismatch".into());
        }
        Ok(())
    }

    pub fn check_directory(&self, root: &Path) -> Result<(), String> {
        let mut found = 0;
        let mut dirs = vec![root.to_owned()];
        while let Some(dir) = dirs.pop() {
            for item in fs::read_dir(dir).map_err(|e| e.to_string())? {
                let item = item.map_err(|e| e.to_string())?;
                let path = item.path();
                let ty = item.file_type().map_err(|e| e.to_string())?;
                if ty.is_dir() {
                    dirs.push(path);
                    continue;
                }
                if !ty.is_file() {
                    return Err("Unsupported signed plugin entry".into());
                }
                let name = path
                    .strip_prefix(root)
                    .map_err(|_| "Invalid plugin path")?
                    .to_str()
                    .ok_or("Invalid signed filename")?
                    .replace(std::path::MAIN_SEPARATOR, "/");
                self.check_file(&path, &name)?;
                found += 1;
            }
        }
        if found != self.artifacts.len() {
            return Err("Incomplete signed plugin contents".into());
        }
        Ok(())
    }

    pub fn check_sequence(&self, vault: &Vault) -> Result<(), String> {
        let slot = format!("kalynt:internal:trust:{}:{}", self.kind, self.id);
        let fingerprint = super::hash::sha3(&self.signed_bytes()?);
        if let Some(record) = vault.get(&slot)? {
            let (seq, digest): (u64, String) =
                serde_json::from_slice(&record).map_err(|_| "Invalid trust sequence")?;
            if seq > self.release_sequence
                || (seq == self.release_sequence && digest != fingerprint)
            {
                return Err("Manifest rollback or conflicting release sequence".into());
            }
            if seq == self.release_sequence {
                return Ok(());
            }
        }
        let record = serde_json::to_vec(&(self.release_sequence, fingerprint))
            .map_err(|_| "Invalid trust record")?;
        vault.set(&slot, &record)
    }
}

fn save_new(path: &str, data: &[u8]) -> Result<(), String> {
    let mut options = OpenOptions::new();
    options.create_new(true).write(true);
    #[cfg(unix)]
    {
        use std::os::unix::fs::OpenOptionsExt;
        options.mode(0o600);
    }
    let mut f = options.open(path).map_err(|e| e.to_string())?;
    f.write_all(data)
        .and_then(|_| f.sync_all())
        .map_err(|e| e.to_string())
}

pub fn cli(args: &[String]) -> Result<(), String> {
    match args {
        [cmd, secret, public] if cmd == "keygen" => {
            let signing = SigningKey::<Shake256s>::new(&mut slh_dsa::signature::rand_core::UnwrapErr(rand::rngs::SysRng));
            let private = Zeroizing::new(signing.to_bytes());
            save_new(secret, private.as_slice())?;
            save_new(public, encode(signing.as_ref().to_bytes()).as_bytes())
        }
        [cmd, secret, manifest, output] if cmd == "sign" => {
            let key = Zeroizing::new(fs::read(secret).map_err(|e| e.to_string())?);
            let signing = SigningKey::<Shake256s>::try_from(key.as_slice()).map_err(|_| "Invalid SLH-DSA signing key")?;
            let doc = Manifest::parse(&fs::read_to_string(manifest).map_err(|e| e.to_string())?)?;
            let sig = signing.try_sign(&doc.signed_bytes()?).map_err(|_| "Signing failed")?;
            save_new(output, encode(sig.to_bytes()).as_bytes())
        }
        [cmd, manifest, signature, artifact] if cmd == "verify" => {
            let doc = Manifest::verified(&fs::read_to_string(manifest).map_err(|e| e.to_string())?,
                &fs::read_to_string(signature).map_err(|e| e.to_string())?)?;
            let path = Path::new(artifact);
            doc.check_file(path, path.file_name().and_then(|n| n.to_str()).ok_or("Invalid filename")?)
        }
        _ => Err("Usage: kalynt-core trust keygen PRIVATE PUBLIC | sign PRIVATE MANIFEST SIG | verify MANIFEST SIG ARTIFACT".into()),
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn signed_manifest_binds_artifact_and_sequence() {
        let dir = tempfile::tempdir().unwrap();
        let data = b"fixture";
        let file = dir.path().join("test.bin");
        std::fs::write(&file, data).unwrap();
        let raw = serde_json::json!({"schema":"kalynt:trust-manifest:v3","kind":"release","id":"test","version":"1",
            "releaseSequence":2,"issuedAt":"2026-12-06T00:00:00Z","artifacts":[{"filename":"test.bin","bytes":data.len(),
            "sha3_512":super::super::hash::sha3(data),"blake3":blake3::hash(data).to_hex().to_string()}]}).to_string();
        let signing = SigningKey::<Shake256s>::new(&mut slh_dsa::signature::rand_core::UnwrapErr(
            rand::rngs::SysRng,
        ));
        let public = encode(signing.as_ref().to_bytes());
        let signed = signing
            .try_sign(&Manifest::parse(&raw).unwrap().signed_bytes().unwrap())
            .unwrap();
        let sig = encode(signed.to_bytes());
        let verified = Manifest::verify_with_roots(&raw, &sig, &public).unwrap();
        assert!(Manifest::verified(&raw, &sig).is_err());
        assert!(
            Manifest::verify_with_roots(&raw.replace("test.bin", "fake.bin"), &sig, &public)
                .is_err()
        );
        verified.check_file(&file, "test.bin").unwrap();
        let mut active = None;
        let setup =
            serde_json::value::to_raw_value(&serde_json::json!({"path":dir.path().join("vault"),
            "masterKey":encode([4;32]),"wrappedKey":"test"}))
            .unwrap();
        super::super::dispatch(&mut active, "vault_init", Some(&setup)).unwrap();
        let vault = active.as_ref().unwrap();
        verified.check_sequence(vault).unwrap();
        verified.check_sequence(vault).unwrap();
        let mut older = Manifest::parse(&raw).unwrap();
        older.release_sequence = 1;
        assert!(older.check_sequence(vault).is_err());
        fs::write(&file, b"changed").unwrap();
        assert!(verified.check_file(&file, "test.bin").is_err());
    }
}
