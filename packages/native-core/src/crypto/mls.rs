// SPDX-License-Identifier: AGPL-3.0-only
//! MLS draft-08 suite 0x0022. Room membership changes require the genesis owner's key.
use super::{bytes, encode, identity, kdf, text, Params, Vault};
use openmls::prelude::tls_codec::{Deserialize as _, Serialize as _};
use openmls::prelude::*;
use openmls_basic_credential::SignatureKeyPair;
use openmls_rust_crypto::OpenMlsRustCrypto;
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use std::collections::BTreeMap;
use sha3::{Digest, Sha3_512};
use zeroize::{Zeroize, Zeroizing};

const SUITE: Ciphersuite = Ciphersuite::MLS_256_MLKEM1024_AES256GCM_SHA384_MLDSA87;
const _: () = assert!(SUITE as u16 == 0x0022);
fn reject<E: std::fmt::Debug>(e: E) -> String {
    #[cfg(test)]
    eprintln!("MLS error: {e:?}");
    format!(
        "MLS rejected operation ({})",
        std::any::type_name_of_val(&e)
    )
}

struct Storage(OpenMlsRustCrypto);
impl Drop for Storage {
    fn drop(&mut self) {
        if let Ok(mut map) = self.0.storage().values.write() {
            for (mut key, mut val) in map.drain() {
                key.zeroize();
                val.zeroize();
            }
        }
    }
}

fn message(data: &Option<String>) -> Result<MlsMessageIn, String> {
    MlsMessageIn::tls_deserialize_exact(bytes(text(data, "MLS message")?)?.as_slice())
        .map_err(reject)
}

fn wire(msg: &MlsMessageOut) -> Result<String, String> {
    Ok(encode(msg.tls_serialize_detached().map_err(reject)?))
}

#[derive(Default, Deserialize, Serialize)]
struct DeliveryState {
    pending: Option<Value>,
    history: BTreeMap<u64, String>,
    admissions: BTreeMap<String, Admission>,
}

#[derive(Deserialize, Serialize)]
struct Admission {
    package_hash: String,
    epoch: u64,
    welcome: Option<String>,
}

fn valid_scope(room: &str, owner: &str) -> bool {
    let Some(uuid) = room.strip_prefix("v3-").and_then(|s| s.strip_suffix(owner)).and_then(|s| s.strip_suffix('-')) else {
        return false;
    };
    let hex = |b: u8| b.is_ascii_digit() || (b'a'..=b'f').contains(&b);
    owner.len() == 64 && owner.bytes().all(hex) && uuid.len() == 36 &&
        uuid.bytes().enumerate().all(|(i, b)| match i {
            8 | 13 | 18 | 23 => b == b'-',
            _ => hex(b),
        })
}

fn candidate(provider: &OpenMlsRustCrypto, p: &Params, context: &str) -> Result<(KeyPackage, String, String), String> {
    let raw = bytes(text(&p.data, "key package")?)?;
    let kp = KeyPackageIn::tls_deserialize_exact(raw.as_slice()).map_err(reject)?
        .validate(provider.crypto(), ProtocolVersion::Mls10).map_err(reject)?;
    let leaf = kp.leaf_node();
    let pk = leaf.credential().serialized_content();
    let peer = identity::peer_id(pk)?;
    if kp.ciphersuite() != SUITE || leaf.signature_key().as_slice() != &pk[32..] ||
        p.key.as_ref().is_some_and(|expected| expected != &peer) ||
        !identity::verify(pk, &bytes(text(&p.signature, "key package signature")?)?, context, &raw)? {
        return Err("Invalid MLS leaf credential".into());
    }
    Ok((kp, peer, encode(Sha3_512::digest(&raw))))
}

pub fn dispatch(v: &Vault, method: &str, p: &Params) -> Result<Value, String> {
    let room = text(&p.scope, "room")?;
    let owner = text(&p.owner, "pinned room owner")?;
    if !valid_scope(room, owner) {
        return Err("Invalid MLS room invite".into());
    }
    let id = GroupId::from_slice(&Sha3_512::digest(format!("kalynt:v3:room:{owner}:{room}")));
    let slot = format!("kalynt:internal:mls:{}", encode(id.as_slice()));
    let storage = Storage(OpenMlsRustCrypto::default());
    let provider = &storage.0;
    let previous = v.get(&slot)?;
    let mut password_bound = false;
    let mut delivery = DeliveryState::default();
    if let Some(record) = previous.as_ref() {
        let (bound, rows, saved): (bool, Vec<(Vec<u8>, Vec<u8>)>, DeliveryState) =
            serde_json::from_slice(record).map_err(reject)?;
        provider
            .storage()
            .values
            .write()
            .map_err(reject)?
            .extend(rows);
        password_bound = bound;
        delivery = saved;
    }
    let mut group = MlsGroup::load(provider.storage(), &id).map_err(reject)?;
    if method == "mls_status" {
        return Ok(json!({"epoch":group.as_ref().map(|g|g.epoch().as_u64()), "suite":SUITE as u16,
            "active":group.as_ref().is_some_and(|g|g.is_active()),"pending":delivery.pending.is_some(),
            "passwordBound":password_bound,"owner":owner}));
    }
    let package_context = format!("mls-key-package:{room}");
    let local = identity::Identity::load(v, true)?;
    let public = local.wire_public();
    let signer: SignatureKeyPair = local.mls_signer();
    let me = identity::peer_id(&public)?;
    let credential = CredentialWithKey {
        credential: BasicCredential::new(public).into(),
        signature_key: signer.to_public_vec().into(),
    };
    let capabilities = Capabilities::builder()
        .credentials(vec![CredentialType::Basic])
        .versions(vec![ProtocolVersion::Mls10])
        .ciphersuites(vec![SUITE])
        .build();
    let config = MlsGroupCreateConfig::builder()
        .ciphersuite(SUITE)
        .capabilities(capabilities.clone())
        .max_past_epochs(0)
        .use_ratchet_tree_extension(true)
        .build();
    let new_psk_id = || {
        PreSharedKeyId::new(
            SUITE,
            provider.crypto(),
            Psk::External(ExternalPsk::new(id.as_slice().to_vec())),
        )
        .map_err(reject)
    };
    if let Some(password) = p.passphrase.as_deref() {
        if (group.is_some() || !matches!(method, "mls_key_package" | "mls_create")) || password.is_empty() || password.len() > 4096 {
            return Err("Room PSK already configured".into());
        }
        let salt = Sha3_512::digest(format!("kalynt:v3:room-psk-salt:{room}"));
        let key = kdf::passphrase_key(password.as_bytes(), salt[..32].try_into().unwrap(), 131072)?;
        new_psk_id()?
            .store(provider, key.as_ref())
            .map_err(reject)?;
        password_bound = true;
    }
    let result = match method {
        "mls_create" if me == owner && previous.is_none() => {
            group = Some(
                MlsGroup::new_with_group_id(provider, &signer, &config, id.clone(), credential)
                    .map_err(reject)?,
            );
            Value::Null
        }
        "mls_key_package" if group.is_none() && me != owner => {
            if let Some(pending) = delivery.pending.as_ref() {
                if p.passphrase.is_none() {
                    return Ok(json!({"result":pending,"epoch":null,"suite":SUITE as u16}));
                }
                pending.clone()
            } else {
            let kp = KeyPackage::builder()
                .leaf_node_capabilities(capabilities)
                .build(SUITE, provider, &signer, credential)
                .map_err(reject)?;
            let raw = kp.key_package().tls_serialize_detached().map_err(reject)?;
            let request = json!({"data":encode(&raw),"signature":local.sign(&package_context,&raw)?,"peerId":me});
            delivery.pending = Some(request.clone());
            request
            }
        }
        "mls_join" if group.is_none() => {
            let MlsMessageBodyIn::Welcome(welcome) = message(&p.data)?.extract() else {
                return Err("Invalid MLS Welcome".into());
            };
            let processed = ProcessedWelcome::new_from_welcome(provider, config.join_config(), welcome).map_err(reject)?;
            let expected_psk = matches!(processed.psks(), [p] if matches!(p.psk(), Psk::External(psk) if psk.psk_id() == id.as_slice()));
            if (password_bound && !expected_psk) || (!password_bound && !processed.psks().is_empty()) {
                return Err("Welcome does not match the room password configuration".into());
            }
            let staged = processed.into_staged_welcome(provider, None).map_err(reject)?;
            let author = staged.welcome_sender().map_err(reject)?;
            let pk = author.credential().serialized_content();
            if identity::peer_id(pk)? != owner || author.signature_key().as_slice() != &pk[32..] {
                return Err("Welcome signer differs from room owner".into());
            }
            let joined = staged.into_group(provider).map_err(reject)?;
            if joined.group_id() != &id || joined.ciphersuite() != SUITE {
                return Err("Wrong group or cipher suite".into());
            }
            group = Some(joined);
            delivery.pending = None;
            Value::Null
        }
        _ => {
            let g = group.as_mut().ok_or("Verified Welcome required")?;
            match method {
                "mls_history" if me == owner => {
                    let after: u64 = text(&p.key, "starting epoch")?.parse().map_err(reject)?;
                    let history: Vec<_> = delivery.history.range((std::ops::Bound::Excluded(after),std::ops::Bound::Unbounded))
                        .take(8).map(|(epoch,commit)|json!({"epoch":epoch,"commit":commit})).collect();
                    return Ok(json!({"result":history,"suite":SUITE as u16,"epoch":g.epoch().as_u64()}));
                }
                "mls_preview_add" | "mls_add" if me == owner => {
                    let (kp, peer, package_hash) = candidate(provider, p, &package_context)?;
                    if let Some(record) = delivery.admissions.get(&peer) {
                        if record.package_hash == package_hash {
                            let welcome = record.welcome.as_ref().ok_or("Removed membership request")?;
                            let commit = delivery.history.get(&record.epoch).ok_or("Missing admission commit")?;
                            let cached = json!({"result":{"peerId":peer,"welcome":welcome,"commit":commit},"epoch":record.epoch,"suite":SUITE as u16});
                            return Ok(if method == "mls_preview_add" {
                                json!({"result":{"peerId":peer,"cached":cached},"epoch":g.epoch().as_u64(),"suite":SUITE as u16})
                            } else { cached });
                        }
                    }
                    if g.members().any(|m| identity::peer_id(m.credential.serialized_content()).is_ok_and(|s| s == peer)) {
                        return Err("Peer already belongs to this room".into());
                    }
                    let epoch = g.epoch().as_u64();
                    if method == "mls_preview_add" {
                        return Ok(json!({"result":{"peerId":peer,"cached":null},"epoch":epoch,"suite":SUITE as u16}));
                    }
                    if p.version.as_ref().is_some_and(|expected| expected != &epoch.to_string()) {
                        return Err("Room membership changed during approval".into());
                    }
                    if password_bound {
                        g.propose_pre_shared_key_by_value(provider, &signer, new_psk_id()?)
                            .map_err(reject)?;
                    }
                    let (commit, welcome, _) =
                        g.add_members(provider, &signer, &[kp]).map_err(reject)?;
                    g.merge_pending_commit(provider).map_err(reject)?;
                    let commit = wire(&commit)?;
                    let welcome = wire(&welcome)?;
                    let epoch = g.epoch().as_u64();
                    delivery.history.insert(epoch, commit.clone());
                    delivery.admissions.insert(peer.clone(), Admission { package_hash, epoch, welcome: Some(welcome.clone()) });
                    json!({"commit":commit,"welcome":welcome,"peerId":peer})
                }
                "mls_remove" if me == owner => {
                    let target = text(&p.key, "member ID")?;
                    if target == owner {
                        return Err("Cannot remove genesis owner".into());
                    }
                    let member = g
                        .members()
                        .find(|m| {
                            identity::peer_id(m.credential.serialized_content())
                                .is_ok_and(|s| s == target)
                        })
                        .ok_or("Unknown MLS member")?;
                    let (commit, _, _) = g
                        .remove_members(provider, &signer, &[member.index])
                        .map_err(reject)?;
                    g.merge_pending_commit(provider).map_err(reject)?;
                    if let Some(admission) = delivery.admissions.get_mut(target) {
                        admission.welcome = None;
                    }
                    let commit = wire(&commit)?;
                    delivery.history.insert(g.epoch().as_u64(), commit.clone());
                    commit.into()
                }
                "mls_update" if me == owner => {
                    let commit = g
                        .self_update(provider, &signer, LeafNodeParameters::default())
                        .map_err(reject)?
                        .into_commit();
                    g.merge_pending_commit(provider).map_err(reject)?;
                    let commit = wire(&commit)?;
                    delivery.history.insert(g.epoch().as_u64(), commit.clone());
                    commit.into()
                }
                "mls_seal" => wire(
                    &g.create_message(provider, &signer, &bytes(text(&p.data, "plaintext")?)?)
                        .map_err(reject)?,
                )?
                .into(),
                "mls_open" | "mls_process_commit" => {
                    let protocol = message(&p.data)?
                        .try_into_protocol_message()
                        .map_err(reject)?;
                    let processed = g.process_message(provider, protocol).map_err(reject)?;
                    let sender = identity::peer_id(processed.credential().serialized_content())?;
                    match processed.into_content() {
                        ProcessedMessageContent::ApplicationMessage(app)
                            if method == "mls_open" =>
                        {
                            json!({"data":encode(app.into_bytes()),"sender":sender})
                        }
                        ProcessedMessageContent::StagedCommitMessage(c)
                            if method == "mls_process_commit" && sender == owner =>
                        {
                            g.merge_staged_commit(provider, *c).map_err(reject)?;
                            Value::Null
                        }
                        _ => return Err("Unauthorized MLS message".into()),
                    }
                }
                _ => return Err("Operation requires the room owner or a valid membership".into()),
            }
        }
    };
    let store = provider.storage().values.read().map_err(reject)?;
    let rows = store.iter().collect::<Vec<_>>();
    let state = Zeroizing::new(serde_json::to_vec(&(password_bound, rows, delivery)).map_err(reject)?);
    v.set(&slot, &state)?;
    Ok(
        json!({"result":result,"epoch":group.as_ref().map(|g|g.epoch().as_u64()),"suite":SUITE as u16}),
    )
}
