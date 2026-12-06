// SPDX-License-Identifier: AGPL-3.0-only
use sha3::{Digest, Sha3_512};

pub fn sha3(data: &[u8]) -> String {
    format!("{:x}", Sha3_512::digest(data))
}

// BLAKE3 already defines a chunked Merkle tree, including a distinct root flag.
pub fn merkle(chunks: impl IntoIterator<Item = impl AsRef<[u8]>>) -> blake3::Hash {
    let mut hasher = blake3::Hasher::new();
    for chunk in chunks {
        hasher.update(chunk.as_ref());
    }
    hasher.finalize()
}
