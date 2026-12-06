// SPDX-License-Identifier: AGPL-3.0-only
use super::*;
use aes_gcm_siv::{
    aead::{Aead, KeyInit},
    Aes256GcmSiv,
};
use serde_json::value::to_raw_value;
use std::fs;
use tempfile::tempdir;

fn rpc(v: &mut Option<Vault>, method: &str, params: Value) -> Result<Value, String> {
    dispatch(v, method, Some(&to_raw_value(&params).unwrap()))
}

#[test]
fn standard_hash_aead_and_kdf_vectors() {
    assert_eq!(hash::sha3(b""), "a69f73cca23a9ac5c8b567dc185a756e97c982164fe25859e0d1dcc1475c80a615b2123af1f5f94c11e3e9402c3ac558f500199d95b6d3e301758586281dcd26");
    assert_eq!(
        hash::merkle([b"".as_slice()]).to_hex().as_str(),
        "af1349b9f5f9a1a6a0404dea36dcc9499bcb25c9adc112b7cc9a93cae41f3262"
    );
    let salt: Vec<u8> = (0..13).collect();
    let info: Vec<u8> = (0xf0..=0xf9).collect();
    assert_eq!(
        encode(kdf::expand(&salt, &[0x0b; 22], &info).as_ref()),
        "gyOQCGzacftHYlu1zrFo5MjiahoW7TTZ/H/pLBSBV5M="
    );
    // RFC 8452 Appendix C.2, zero-length AES-256-GCM-SIV plaintext.
    let mut key = [0; 32];
    key[0] = 1;
    let mut nonce = [0; 12];
    nonce[0] = 3;
    let cipher = Aes256GcmSiv::new((&key).into());
    let tag = cipher.encrypt((&nonce).into(), [].as_slice()).unwrap();
    assert_eq!(
        tag,
        [
            0x07, 0xf5, 0xf4, 0x16, 0x9b, 0xbf, 0x55, 0xa8, 0x40, 0x0c, 0xd4, 0x7e, 0xa6, 0xfd,
            0x40, 0x0f
        ]
    );
    assert_eq!(tag, cipher.encrypt((&nonce).into(), [].as_slice()).unwrap());
    let mut damaged = tag;
    damaged[15] ^= 1;
    assert!(cipher.decrypt((&nonce).into(), damaged.as_slice()).is_err());
    // RFC 9106 section 5.3 includes a secret and associated data.
    use argon2::{Algorithm, Argon2, AssociatedData, ParamsBuilder, Version};
    let params = ParamsBuilder::new()
        .m_cost(32)
        .t_cost(3)
        .p_cost(4)
        .data(AssociatedData::new(&[4; 12]).unwrap())
        .build()
        .unwrap();
    let mut output = [0; 32];
    Argon2::new_with_secret(&[3; 8], Algorithm::Argon2id, Version::V0x13, params)
        .unwrap()
        .hash_password_into(&[1; 32], &[2; 16], &mut output)
        .unwrap();
    assert_eq!(
        encode(output),
        "DWQN9Y14dmwIwDejSotTydAe8EUtdbZetSUg6WsB5lk="
    );
    assert!(kdf::passphrase_key(b"password", &[2; 32], 32).is_err());
}

#[test]
fn durable_vault_scope_and_corruption() {
    let dir = tempdir().unwrap();
    let path = dir.path().join("vault.v3.json");
    let mut v = None;
    let key = encode([1; 32]);
    let setup = json!({"path":path,"masterKey":key,"wrappedKey":"opaque"});
    rpc(&mut v, "vault_init", setup.clone()).unwrap();
    assert!(rpc(&mut None, "vault_init", setup.clone()).is_err());
    rpc(
        &mut v,
        "vault_set",
        json!({"key":"apiKey_test","value":"sensitive test value"}),
    )
    .unwrap();
    assert!(!fs::read_to_string(&path)
        .unwrap()
        .contains("sensitive test value"));
    let data = json!({"purpose":"aime","scope":"/a","data":encode("snapshot")});
    let sealed = rpc(&mut v, "vault_encrypt_blob", data).unwrap();
    let mut payload = json!({"purpose":"aime","scope":"/a","data":sealed});
    assert_eq!(
        rpc(&mut v, "vault_decrypt_blob", payload.clone()).unwrap(),
        encode("snapshot")
    );
    payload["scope"] = "/b".into();
    assert!(rpc(&mut v, "vault_decrypt_blob", payload).is_err());
    rpc(&mut v, "vault_lock", json!({})).unwrap();
    assert!(rpc(&mut v, "vault_get", json!({"key":"apiKey_test"})).is_err());
    assert!(rpc(
        &mut v,
        "vault_unlock",
        json!({"path":path,"masterKey":encode([2;32])})
    )
    .is_err());
    rpc(&mut v, "vault_unlock", json!({"path":path,"masterKey":key})).unwrap();
    assert_eq!(
        rpc(&mut v, "vault_get", json!({"key":"apiKey_test"})).unwrap(),
        "sensitive test value"
    );
    let mut doc: Value = serde_json::from_slice(&fs::read(&path).unwrap()).unwrap();
    doc["entries"] = json!({});
    fs::write(&path, serde_json::to_vec(&doc).unwrap()).unwrap();
    assert!(rpc(&mut v, "vault_list", json!({})).is_err());
}

#[test]
fn composite_identity_requires_both_signatures() {
    let dir = tempdir().unwrap();
    let mut v = None;
    rpc(
        &mut v,
        "vault_init",
        json!({"path":dir.path().join("vault"),"masterKey":encode([7;32]),"wrappedKey":"test"}),
    )
    .unwrap();
    let identity = rpc(&mut v, "identity_init", json!({})).unwrap();
    assert_eq!(identity, rpc(&mut v, "identity_public", json!({})).unwrap());
    let pk = bytes(identity["publicKey"].as_str().unwrap()).unwrap();
    assert_eq!(pk.len(), 2624);
    let response = rpc(
        &mut v,
        "identity_sign",
        json!({"data":encode(b"hello"),"context":"peer-message"}),
    )
    .unwrap();
    let mut sig = bytes(response.as_str().unwrap()).unwrap();
    assert!(identity::verify(&pk, &sig, "peer-message", b"hello").unwrap());
    assert!(!identity::verify(&pk, &sig, "peer-payload", b"hello").unwrap());
    for idx in [0, 64] {
        sig[idx] ^= 1;
        assert!(!identity::verify(&pk, &sig, "peer-message", b"hello").unwrap());
        sig[idx] ^= 1;
    }
    assert!(rpc(
        &mut v,
        "vault_get",
        json!({"key":"kalynt:internal:identity:v3"})
    )
    .is_err());
}

#[test]
fn three_peer_room_rejects_replay_and_revoked_member() {
    fn peer(dir: &std::path::Path, name: &str) -> (Option<Vault>, String) {
        let mut v = None;
        rpc(
            &mut v,
            "vault_init",
            json!({"path":dir.join(name),"masterKey":encode([8;32]),"wrappedKey":"fixture"}),
        )
        .unwrap();
        let id = rpc(&mut v, "identity_init", json!({})).unwrap()["peerId"]
            .as_str()
            .unwrap()
            .to_owned();
        (v, id)
    }
    let dir = tempdir().unwrap();
    let (mut owner, id) = peer(dir.path(), "owner");
    let (mut alice, alice_id) = peer(dir.path(), "a");
    let (mut bob, bob_id) = peer(dir.path(), "b");
    let params = |extra: Value| {
        let mut p = json!({"scope":format!("v3-66cdbe91-dd52-4c57-a36d-5485b253b603-{id}"),"owner":id});
        p.as_object_mut()
            .unwrap()
            .extend(extra.as_object().unwrap().clone());
        p
    };
    let admission = |kp: &Value| params(json!({"data":kp["result"]["data"],"signature":kp["result"]["signature"],"key":kp["result"]["peerId"]}));
    let empty = rpc(&mut alice, "mls_status", params(json!({}))).unwrap();
    assert_eq!(empty["epoch"], Value::Null);
    assert_eq!(empty["active"], false);
    assert!(rpc(&mut owner, "mls_status", params(json!({"scope":"v2-room"}))).is_err());
    rpc(
        &mut owner,
        "mls_create",
        params(json!({"passphrase":"room fixture"})),
    )
    .unwrap();
    assert!(rpc(&mut alice, "mls_create", params(json!({}))).is_err());
    let kp = rpc(&mut alice, "mls_key_package", params(json!({"passphrase":"mistyped room password"}))).unwrap();
    assert_eq!(rpc(&mut alice,"mls_key_package",params(json!({}))).unwrap(), kp);
    assert_eq!(rpc(&mut alice,"mls_status",params(json!({}))).unwrap()["pending"], true);
    let mut impersonated = admission(&kp);
    impersonated["key"] = id.clone().into();
    assert!(rpc(&mut owner,"mls_preview_add",impersonated).is_err());
    let preview = rpc(&mut owner,"mls_preview_add",admission(&kp)).unwrap();
    assert_eq!(preview["result"]["peerId"],alice_id);
    assert!(preview["result"]["cached"].is_null());
    let mut stale = admission(&kp);
    stale["version"] = "1".into();
    assert!(rpc(&mut owner,"mls_add",stale).is_err());
    let welcome = rpc(&mut owner, "mls_add", admission(&kp)).unwrap();
    assert_eq!(rpc(&mut owner,"mls_preview_add",admission(&kp)).unwrap()["result"]["cached"],welcome);
    let join = params(json!({"data":welcome["result"]["welcome"]}));
    assert!(rpc(&mut alice,"mls_join",join.clone()).is_err());
    assert_eq!(rpc(&mut alice, "mls_key_package", params(json!({"passphrase":"room fixture"}))).unwrap(),kp);
    rpc(&mut alice, "mls_join", join).unwrap();
    assert_eq!(rpc(&mut alice,"mls_status",params(json!({}))).unwrap()["pending"], false);
    let kp = rpc(
        &mut bob,
        "mls_key_package",
        params(json!({"passphrase":"room fixture"})),
    )
    .unwrap();
    let add = rpc(&mut owner, "mls_add", admission(&kp)).unwrap();
    rpc(
        &mut bob,
        "mls_join",
        params(json!({"data":add["result"]["welcome"]})),
    )
    .unwrap();
    rpc(
        &mut alice,
        "mls_process_commit",
        params(json!({"data":add["result"]["commit"]})),
    )
    .unwrap();
    let update = rpc(&mut owner, "mls_update", params(json!({}))).unwrap();
    for peer in [&mut alice, &mut bob] {
        rpc(
            peer,
            "mls_process_commit",
            params(json!({"data":update["result"]})),
        )
        .unwrap();
    }
    let message = rpc(
        &mut alice,
        "mls_seal",
        params(json!({"data":encode("hello")})),
    )
    .unwrap();
    let frame = params(json!({"data":message["result"]}));
    assert_eq!(
        rpc(&mut bob, "mls_open", frame.clone()).unwrap()["result"]["data"],
        encode("hello")
    );
    assert!(rpc(&mut bob, "mls_open", frame).is_err());
    let remove = rpc(&mut owner, "mls_remove", params(json!({"key":bob_id}))).unwrap();
    rpc(
        &mut alice,
        "mls_process_commit",
        params(json!({"data":remove["result"]})),
    )
    .unwrap();
    assert!(rpc(&mut owner, "mls_preview_add", admission(&kp)).is_err());
    let history = rpc(&mut owner,"mls_history",params(json!({"key":"1"}))).unwrap();
    let history = history["result"].as_array().unwrap();
    assert_eq!(history.len(), 3);
    assert_eq!(history[0]["epoch"], 2);
    assert_eq!(history[2]["commit"], remove["result"]);
    assert!(rpc(&mut alice,"mls_history",params(json!({"key":"1"}))).is_err());
    let next = rpc(
        &mut owner,
        "mls_seal",
        params(json!({"data":encode("after removal")})),
    )
    .unwrap();
    assert!(rpc(&mut bob, "mls_open", params(json!({"data":next["result"]}))).is_err());
    assert_eq!(
        rpc(
            &mut alice,
            "mls_open",
            params(json!({"data":next["result"]}))
        )
        .unwrap()["result"]["data"],
        encode("after removal")
    );
}

#[test]
fn passphrase_wrap_preserves_entries_and_rejects_wrong_keys() {
    let dir = tempdir().unwrap();
    let path = dir.path().join("vault");
    let mut v = None;
    rpc(
        &mut v,
        "vault_init",
        json!({"path":path,"masterKey":encode([4;32]),"wrappedKey":"old"}),
    )
    .unwrap();
    rpc(&mut v, "vault_set", json!({"key":"sample","value":"hello"})).unwrap();
    rpc(
        &mut v,
        "vault_set_passphrase",
        json!({"passphrase":"correct fixture","memoryKiB":131072}),
    )
    .unwrap();
    rpc(&mut v, "vault_lock", json!({})).unwrap();
    assert!(rpc(
        &mut v,
        "vault_unlock",
        json!({"path":path,"masterKey":encode([4;32])})
    )
    .is_err());
    assert!(rpc(
        &mut v,
        "vault_unlock",
        json!({"path":path,"passphrase":"wrong fixture"})
    )
    .is_err());
    rpc(
        &mut v,
        "vault_unlock",
        json!({"path":path,"passphrase":"correct fixture"}),
    )
    .unwrap();
    assert_eq!(
        rpc(&mut v, "vault_get", json!({"key":"sample"})).unwrap(),
        "hello"
    );
}
