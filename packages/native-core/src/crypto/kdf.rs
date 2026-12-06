// SPDX-License-Identifier: AGPL-3.0-only
use argon2::{Algorithm, Argon2, Block, Params, Version};
use hkdf::Hkdf;
use sha2::Sha512;
use zeroize::Zeroizing;

pub type Key = Zeroizing<[u8; 32]>;

pub fn expand(salt: &[u8], ikm: &[u8], info: &[u8]) -> Key {
    let mut key = Key::default();
    Hkdf::<Sha512>::new(Some(salt), ikm)
        .expand(info, key.as_mut())
        .expect("32 bytes is within the HKDF output limit");
    key
}

pub fn passphrase_key(password: &[u8], salt: &[u8; 32], memory_kib: u32) -> Result<Key, String> {
    if !(131_072..=262_144).contains(&memory_kib) || password.is_empty() {
        return Err("Expected a nonempty passphrase and 128–256 MiB of Argon2 memory".into());
    }
    let params =
        Params::new(memory_kib, 3, 4, Some(32)).map_err(|_| "Invalid Argon2 parameters")?;
    let mut blocks = Zeroizing::new(Vec::new());
    blocks
        .try_reserve_exact(params.block_count())
        .map_err(|_| "Insufficient Argon2 memory")?;
    blocks.resize(params.block_count(), Block::default());
    let mut key = Key::default();
    Argon2::new(Algorithm::Argon2id, Version::V0x13, params)
        .hash_password_into_with_memory(password, salt, key.as_mut(), &mut *blocks)
        .map_err(|_| "Argon2 derivation failed")?;
    Ok(key)
}
