// SPDX-License-Identifier: AGPL-3.0-only
use super::{encode, random, vault::Vault};
use ed25519_dalek::{Signer, SigningKey, VerifyingKey};
use ml_dsa::{EncodedVerifyingKey, MlDsa87};
use serde_json::{json, Value};
use sha3::{Digest, Sha3_512};
use zeroize::Zeroizing;

const SLOT: &str = "kalynt:internal:identity:v3";
const ALG: &str = "kalynt-comp-ed25519-mldsa87-v3";

pub struct Identity {
    ed: SigningKey,
    ml: ml_dsa::SigningKey<MlDsa87>,
}

impl Identity {
    pub fn load(vault: &Vault, create: bool) -> Result<Self, String> {
        let seed = match vault.get(SLOT)? {
            Some(data) => data,
            None if create => {
                let seeds = Zeroizing::new(random::<64>()?);
                vault.set(SLOT, seeds.as_slice())?;
                vault.get(SLOT)?.ok_or("Identity persistence failed")?
            }
            None => return Err("Initialize the peer identity first".into()),
        };
        if seed.len() != 64 {
            return Err("Invalid native identity".into());
        }
        let ed = SigningKey::from_bytes(seed[..32].try_into().unwrap());
        let ml_seed =
            Zeroizing::new(ml_dsa::Seed::try_from(&seed[32..]).map_err(|_| "Invalid ML-DSA seed")?);
        Ok(Self {
            ed,
            ml: ml_dsa::SigningKey::from_seed(&ml_seed),
        })
    }

    pub fn mls_signer(&self) -> openmls_basic_credential::SignatureKeyPair {
        let seed = Zeroizing::new(self.ml.to_seed());
        openmls_basic_credential::SignatureKeyPair::from_raw(
            openmls::prelude::SignatureScheme::MLDSA87,
            seed.to_vec(),
            self.ml.as_ref().encode().to_vec(),
        )
    }

    pub fn wire_public(&self) -> Vec<u8> {
        let mut wire = self.ed.verifying_key().to_bytes().to_vec();
        wire.extend(self.ml.as_ref().encode().iter());
        wire
    }

    pub fn public(&self) -> Value {
        let wire = self.wire_public();
        json!({"version":3, "alg":ALG, "publicKey":encode(&wire), "peerId":peer_id(&wire).expect("native public key")})
    }

    pub fn sign(&self, context: &str, data: &[u8]) -> Result<String, String> {
        let message = prehash(context, data)?;
        let mut sig = self.ed.sign(&message).to_bytes().to_vec();
        let pq = self
            .ml
            .expanded_key()
            .sign_deterministic(&message, b"kalynt-v3")
            .map_err(|_| "ML-DSA signing failed")?;
        sig.extend(pq.encode().iter());
        Ok(encode(sig))
    }
}

fn prehash(context: &str, data: &[u8]) -> Result<Vec<u8>, String> {
    let len = u16::try_from(context.len()).map_err(|_| "Identity context too long")?;
    let mut message =
        b"CompositeAlgorithmSignatures2025kalynt-ed25519-mldsa87-sha3-512-v3".to_vec();
    message.extend(len.to_be_bytes());
    message.extend(context.as_bytes());
    message.extend(Sha3_512::digest(data));
    Ok(message)
}

pub fn peer_id(public: &[u8]) -> Result<String, String> {
    if public.len() != 2624 {
        return Err("Invalid composite public key size".into());
    }
    let ed = VerifyingKey::from_bytes(public[..32].try_into().unwrap())
        .map_err(|_| "Invalid Ed25519 public key")?;
    if ed.is_weak() {
        return Err("Invalid Ed25519 public key".into());
    }
    let mut hash = Sha3_512::new();
    hash.update(b"kalynt:v3:peer-id:");
    hash.update(public);
    Ok(format!("{:x}", hash.finalize())[..64].to_owned())
}

pub fn verify(public: &[u8], sig: &[u8], context: &str, data: &[u8]) -> Result<bool, String> {
    if sig.len() != 4691 || public.len() != 2624 {
        return Ok(false);
    }
    let Ok(ed) = VerifyingKey::from_bytes(public[..32].try_into().unwrap()) else {
        return Ok(false);
    };
    let message = prehash(context, data)?;
    let ed_sig = ed25519_dalek::Signature::from_bytes(sig[..64].try_into().unwrap());
    if ed.verify_strict(&message, &ed_sig).is_err() {
        return Ok(false);
    }
    let Ok(ml_sig) = ml_dsa::Signature::<MlDsa87>::try_from(&sig[64..]) else {
        return Ok(false);
    };
    let pk = EncodedVerifyingKey::<MlDsa87>::try_from(&public[32..])
        .map_err(|_| "Invalid ML-DSA key")?;
    Ok(
        ml_dsa::VerifyingKey::<MlDsa87>::decode(&pk).verify_with_context(
            &message,
            b"kalynt-v3",
            &ml_sig,
        ),
    )
}
