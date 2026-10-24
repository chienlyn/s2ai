//! Offline Ed25519 verification. This module never contains or generates signing keys.
use base64::{engine::general_purpose::URL_SAFE_NO_PAD, Engine as _};
use ed25519_dalek::{Signature, VerifyingKey};
use serde::{Deserialize, Serialize};
use std::collections::BTreeSet;

pub const PRODUCT: &str = "hupomnema-pro";
pub const MAX_LICENSE_BYTES: usize = 32 * 1024;
const MAX_PAYLOAD_BYTES: usize = 16 * 1024;
const MAX_UNIX_SECONDS: u64 = 253_402_300_799;
pub const MODULE_IDS: [&str; 4] = ["mcp", "local-agents", "hermes", "obsidian"];

#[derive(Clone, Debug, Deserialize, Serialize)]
#[serde(deny_unknown_fields)]
pub struct LicenseEnvelope {
    pub payload: String,
    pub signature: String,
    #[serde(rename = "keyId")]
    pub key_id: String,
}

#[derive(Clone, Debug, Deserialize, Serialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct LicenseClaims {
    pub schema_version: u32,
    pub product: String,
    pub subject: String,
    pub issued_at: u64,
    pub expires_at: u64,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub not_before: Option<u64>,
    pub modules: Vec<String>,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum LicenseError {
    Unconfigured,
    Invalid,
    NotYetValid,
    Expired,
}

impl std::fmt::Display for LicenseError {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.write_str(match self {
            Self::Unconfigured => "License verification key is not configured",
            Self::Invalid => "Invalid license envelope, claims, or signature",
            Self::NotYetValid => "License is not valid yet",
            Self::Expired => "License has expired",
        })
    }
}
impl std::error::Error for LicenseError {}

#[derive(Clone, Debug)]
pub struct VerifiedLicense {
    claims: LicenseClaims,
}

impl VerifiedLicense {
    pub fn claims(&self) -> &LicenseClaims {
        &self.claims
    }

    pub fn valid_at(&self, now: u64) -> Result<(), LicenseError> {
        if now < self.claims.issued_at || now < self.claims.not_before.unwrap_or(self.claims.issued_at) {
            return Err(LicenseError::NotYetValid);
        }
        if now >= self.claims.expires_at {
            return Err(LicenseError::Expired);
        }
        Ok(())
    }

    pub fn allows(&self, id: &str) -> bool {
        self.claims.modules.iter().any(|module| module == id)
    }
}

#[derive(Clone, Debug, Default)]
pub struct LicenseVerifier {
    key: Option<(String, VerifyingKey)>,
}

impl LicenseVerifier {
    /// Missing configuration is supported and always fails closed. Malformed
    /// configured keys are startup errors, never development authorization.
    pub fn from_embedded_key() -> Result<Self, String> {
        match option_env!("HUPOMNEMA_LICENSE_PUBLIC_KEY") {
            Some(key) => Self::from_public_key(
                option_env!("HUPOMNEMA_LICENSE_KEY_ID").unwrap_or("local-v1"),
                key,
            ),
            None => Ok(Self::default()),
        }
    }

    /// `public_key` is canonical, unpadded base64url of the raw 32-byte key.
    pub fn from_public_key(key_id: &str, public_key: &str) -> Result<Self, String> {
        if key_id.is_empty() || key_id.len() > 128 || key_id.trim() != key_id {
            return Err("Invalid license verification key ID".into());
        }
        let bytes = decode_canonical(public_key, 32)
            .map_err(|_| "Invalid license verification public key".to_string())?;
        let bytes: [u8; 32] = bytes.try_into()
            .map_err(|_| "License verification public key must be 32 bytes".to_string())?;
        let key = VerifyingKey::from_bytes(&bytes)
            .map_err(|_| "Invalid Ed25519 verification public key".to_string())?;
        if key.is_weak() {
            return Err("Weak Ed25519 verification public key".into());
        }
        Ok(Self { key: Some((key_id.to_owned(), key)) })
    }

    pub fn is_configured(&self) -> bool {
        self.key.is_some()
    }

    /// Verify authenticated claims without applying the wall clock. Persisted
    /// licenses retain their identity when expired or before their start date.
    pub fn verify(&self, text: &str) -> Result<VerifiedLicense, LicenseError> {
        if text.is_empty() || text.len() > MAX_LICENSE_BYTES {
            return Err(LicenseError::Invalid);
        }
        let (key_id, key) = self.key.as_ref().ok_or(LicenseError::Unconfigured)?;
        let envelope: LicenseEnvelope = serde_json::from_str(text).map_err(|_| LicenseError::Invalid)?;
        if &envelope.key_id != key_id {
            return Err(LicenseError::Invalid);
        }
        let payload = decode_canonical(&envelope.payload, MAX_PAYLOAD_BYTES)?;
        let signature = decode_canonical(&envelope.signature, 64)?;
        let signature = Signature::from_slice(&signature).map_err(|_| LicenseError::Invalid)?;
        key.verify_strict(&payload, &signature).map_err(|_| LicenseError::Invalid)?;
        let claims: LicenseClaims = serde_json::from_slice(&payload).map_err(|_| LicenseError::Invalid)?;
        let start = claims.not_before.unwrap_or(claims.issued_at);
        if claims.schema_version != 1
            || claims.product != PRODUCT
            || claims.subject.trim().is_empty()
            || claims.subject.len() > 256
            || claims.subject.chars().any(char::is_control)
            || claims.issued_at == 0
            || claims.issued_at > start
            || start >= claims.expires_at
            || claims.expires_at > MAX_UNIX_SECONDS
            || claims.modules.is_empty()
            || claims.modules.len() > MODULE_IDS.len()
        {
            return Err(LicenseError::Invalid);
        }
        let mut seen = BTreeSet::new();
        for id in &claims.modules {
            if !MODULE_IDS.contains(&id.as_str()) || !seen.insert(id) {
                return Err(LicenseError::Invalid);
            }
        }
        Ok(VerifiedLicense { claims })
    }

    pub fn verify_at(&self, text: &str, now: u64) -> Result<VerifiedLicense, LicenseError> {
        let license = self.verify(text)?;
        license.valid_at(now)?;
        Ok(license)
    }
}

fn decode_canonical(text: &str, max_decoded: usize) -> Result<Vec<u8>, LicenseError> {
    if text.len() > (max_decoded * 4 + 2) / 3 {
        return Err(LicenseError::Invalid);
    }
    let bytes = URL_SAFE_NO_PAD.decode(text).map_err(|_| LicenseError::Invalid)?;
    if bytes.len() > max_decoded || URL_SAFE_NO_PAD.encode(&bytes) != text {
        return Err(LicenseError::Invalid);
    }
    Ok(bytes)
}

#[cfg(test)]
mod tests {
    use super::*;
    use ed25519_dalek::{Signer, SigningKey};

    pub(crate) fn fixture() -> (SigningKey, LicenseVerifier, LicenseClaims) {
        let key = SigningKey::from_bytes(&[17; 32]);
        let verifier = LicenseVerifier::from_public_key("local-v1", &URL_SAFE_NO_PAD.encode(key.verifying_key().to_bytes())).unwrap();
        let claims = LicenseClaims {
            schema_version: 1,
            product: PRODUCT.into(),
            subject: "Fixture customer".into(),
            issued_at: 100,
            expires_at: 200,
            not_before: Some(110),
            modules: MODULE_IDS.iter().map(|id| (*id).to_string()).collect(),
        };
        (key, verifier, claims)
    }

    pub(crate) fn sign(key: &SigningKey, claims: &LicenseClaims) -> String {
        let payload = serde_json::to_vec(claims).unwrap();
        serde_json::to_string(&LicenseEnvelope {
            signature: URL_SAFE_NO_PAD.encode(key.sign(&payload).to_bytes()),
            payload: URL_SAFE_NO_PAD.encode(payload),
            key_id: "local-v1".into(),
        }).unwrap()
    }

    #[test]
    fn valid_signature_and_exact_time_boundaries() {
        let (key, verifier, claims) = fixture();
        let text = sign(&key, &claims);
        assert!(matches!(verifier.verify_at(&text, 99), Err(LicenseError::NotYetValid)));
        assert!(matches!(verifier.verify_at(&text, 109), Err(LicenseError::NotYetValid)));
        assert!(verifier.verify_at(&text, 110).is_ok());
        assert!(verifier.verify_at(&text, 199).is_ok());
        assert!(matches!(verifier.verify_at(&text, 200), Err(LicenseError::Expired)));
        assert!(verifier.verify(&text).is_ok());
    }

    #[test]
    fn rejects_tampering_wrong_key_and_unconfigured_key() {
        let (key, verifier, claims) = fixture();
        let mut envelope: LicenseEnvelope = serde_json::from_str(&sign(&key, &claims)).unwrap();
        let mut changed = claims.clone();
        changed.subject = "Changed".into();
        envelope.payload = URL_SAFE_NO_PAD.encode(serde_json::to_vec(&changed).unwrap());
        assert!(matches!(verifier.verify(&serde_json::to_string(&envelope).unwrap()), Err(LicenseError::Invalid)));
        let text = sign(&SigningKey::from_bytes(&[18; 32]), &claims);
        assert!(matches!(verifier.verify(&text), Err(LicenseError::Invalid)));
        assert!(matches!(LicenseVerifier::default().verify(&text), Err(LicenseError::Unconfigured)));
    }

    #[test]
    fn rejects_wrong_product_schema_modules_and_invalid_times() {
        let (key, verifier, claims) = fixture();
        let mut cases = Vec::new();
        let mut c = claims.clone(); c.product = "other-product".into(); cases.push(c);
        let mut c = claims.clone(); c.schema_version = 2; cases.push(c);
        let mut c = claims.clone(); c.modules = vec!["unknown".into()]; cases.push(c);
        let mut c = claims.clone(); c.modules = vec!["mcp".into(), "mcp".into()]; cases.push(c);
        let mut c = claims.clone(); c.modules.clear(); cases.push(c);
        let mut c = claims.clone(); c.not_before = Some(99); cases.push(c);
        let mut c = claims.clone(); c.not_before = Some(200); cases.push(c);
        let mut c = claims.clone(); c.expires_at = 100; cases.push(c);
        let mut c = claims.clone(); c.expires_at = u64::MAX; cases.push(c);
        for claims in cases {
            assert!(matches!(verifier.verify(&sign(&key, &claims)), Err(LicenseError::Invalid)));
        }
    }

    #[test]
    fn signed_subset_only_entitles_the_named_modules() {
        let (key, verifier, mut claims) = fixture();
        claims.modules = vec!["hermes".into()];
        claims.not_before = None;
        let verified = verifier.verify_at(&sign(&key, &claims), claims.issued_at).unwrap();
        assert!(verified.allows("hermes"));
        assert!(!verified.allows("mcp"));
        assert!(!verified.allows("unknown"));
    }

    #[test]
    fn rejects_key_id_mismatch_duplicate_envelope_fields_and_empty_subject() {
        let (key, verifier, mut claims) = fixture();
        let text = sign(&key, &claims);
        let mut envelope: LicenseEnvelope = serde_json::from_str(&text).unwrap();
        envelope.key_id = "another-key".into();
        assert!(verifier.verify(&serde_json::to_string(&envelope).unwrap()).is_err());
        let duplicate = format!("{{\"keyId\":\"local-v1\",{}", &text[1..]);
        assert!(verifier.verify(&duplicate).is_err());
        claims.subject = "   ".into();
        assert!(verifier.verify(&sign(&key, &claims)).is_err());
        assert!(LicenseVerifier::from_public_key("local-v1", "not-a-public-key").is_err());
    }

    #[test]
    fn rejects_unknown_fields_noncanonical_encoding_and_large_envelopes() {
        let (key, verifier, claims) = fixture();
        let text = sign(&key, &claims);
        let mut value: serde_json::Value = serde_json::from_str(&text).unwrap();
        value["extra"] = true.into();
        assert!(verifier.verify(&value.to_string()).is_err());
        let mut value: serde_json::Value = serde_json::from_str(&text).unwrap();
        value["payload"] = format!("{}=", value["payload"].as_str().unwrap()).into();
        assert!(verifier.verify(&value.to_string()).is_err());
        let payload = format!("{{\"extra\":true,{}", &serde_json::to_string(&claims).unwrap()[1..]);
        let envelope = LicenseEnvelope {
            signature: URL_SAFE_NO_PAD.encode(key.sign(payload.as_bytes()).to_bytes()),
            payload: URL_SAFE_NO_PAD.encode(payload), key_id: "local-v1".into(),
        };
        assert!(verifier.verify(&serde_json::to_string(&envelope).unwrap()).is_err());
        assert!(verifier.verify(&"x".repeat(MAX_LICENSE_BYTES + 1)).is_err());
    }
}
