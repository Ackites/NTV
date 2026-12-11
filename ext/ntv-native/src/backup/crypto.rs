//! Encrypted `.ntvbak` backup envelope: PBKDF2-HMAC-SHA256 key derivation + AES-256-GCM.
//!
//! Envelope schema (`format = "ntv-backup"`, `version = 1`):
//! ```json
//! {
//!   "format": "ntv-backup",
//!   "version": 1,
//!   "encrypted": true,
//!   "kdf": "pbkdf2-sha256",
//!   "iterations": 200000,
//!   "salt": "<base64 16 bytes>",
//!   "nonce": "<base64 12 bytes>",
//!   "ciphertext": "<base64 AES-256-GCM(plaintext, AAD='ntv-backup:v1')>"
//! }
//! ```
//!
//! Security invariants:
//! - Uses 200,000 PBKDF2-HMAC-SHA256 iterations over a fresh 16-byte CSPRNG salt and 12-byte
//!   CSPRNG nonce per encryption call (`getrandom`).
//! - Binds format version via AES-GCM AAD (`b"ntv-backup:v1"`), rejecting tampered ciphertexts,
//!   mismatched versions, and wrong passphrases with a localized error that never echoes secrets.
//! - Caps envelope size at 16 MiB (`MAX_ENVELOPE_BYTES`) and bounds KDF iterations on decrypt to
//!   prevent memory or CPU DoS from untrusted `.ntvbak` files.

use std::{fmt, ptr, sync::atomic};

use aes_gcm::{
    Aes256Gcm, Nonce,
    aead::{Aead, KeyInit, Payload, consts::U12},
};
use base64::{Engine as _, engine::general_purpose::STANDARD as BASE64};
use hmac::{Hmac, Mac};
use serde::{Deserialize, Serialize};
use sha2::Sha256;

use crate::i18n::tr;

/// Envelope format identifier for all NTV backup files.
pub const ENVELOPE_FORMAT: &str = "ntv-backup";
/// Current encrypted backup envelope schema version.
pub const ENVELOPE_VERSION: u32 = 1;
/// KDF identifier stored in encrypted envelopes.
pub const KDF_NAME: &str = "pbkdf2-sha256";
/// Default PBKDF2-HMAC-SHA256 iteration count used when encrypting.
pub const DEFAULT_ITERATIONS: u32 = 200_000;
/// Minimum accepted PBKDF2 iterations when decrypting (blocks weak downgrade envelopes).
pub const MIN_ITERATIONS: u32 = 100_000;
/// Maximum accepted PBKDF2 iterations when decrypting (bounds CPU work on untrusted input).
pub const MAX_ITERATIONS: u32 = 2_000_000;
/// Associated authenticated data binding ciphertext to NTV backup envelope v1.
pub const AAD_V1: &[u8] = b"ntv-backup:v1";
/// Random salt length in bytes (128-bit).
pub const SALT_LEN: usize = 16;
/// AES-256-GCM nonce length in bytes (96-bit).
pub const NONCE_LEN: usize = 12;
/// AES-256 derived key length in bytes (256-bit).
pub const KEY_LEN: usize = 32;
/// AES-GCM authentication tag length in bytes (128-bit).
const GCM_TAG_LEN: usize = 16;
/// Maximum size in bytes for backup envelopes and WebDAV sync payloads (16 MiB).
pub const MAX_ENVELOPE_BYTES: usize = 16 * 1024 * 1024;
/// Maximum size in MiB for localized error messages.
pub const MAX_ENVELOPE_MIB: usize = MAX_ENVELOPE_BYTES / (1024 * 1024);
/// Conservative upper bound for JSON wrapper bytes around base64 ciphertext in v1 envelopes.
const ENVELOPE_JSON_OVERHEAD: usize = 256;

type HmacSha256 = Hmac<Sha256>;

/// Serialized JSON structure of an encrypted `.ntvbak` envelope.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct EncryptedEnvelope {
    pub format: String,
    pub version: u32,
    pub encrypted: bool,
    pub kdf: String,
    pub iterations: u32,
    pub salt: String,
    pub nonce: String,
    pub ciphertext: String,
}

/// Errors produced by backup envelope encryption or decryption (guaranteed free of passphrases).
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum BackupCryptoError {
    EmptyPassphrase,
    PayloadTooLarge,
    InvalidEnvelope,
    NotEncrypted,
    UnsupportedVersion(u32),
    UnsupportedKdf(String),
    InvalidIterations,
    DecryptFailed,
    InvalidPlaintext,
    RandomFailed,
    EncryptFailed,
}

impl fmt::Display for BackupCryptoError {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        match self {
            Self::EmptyPassphrase => f.write_str(&tr!("backup.empty_passphrase")),
            Self::PayloadTooLarge => {
                f.write_str(&tr!("backup.payload_too_large", max = MAX_ENVELOPE_MIB))
            }
            Self::InvalidEnvelope => f.write_str(&tr!("backup.invalid_envelope")),
            Self::NotEncrypted => f.write_str(&tr!("backup.not_encrypted")),
            Self::UnsupportedVersion(version) => {
                f.write_str(&tr!("backup.unsupported_version", version = version))
            }
            Self::UnsupportedKdf(kdf) => f.write_str(&tr!("backup.unsupported_kdf", kdf = kdf)),
            Self::InvalidIterations => f.write_str(&tr!("backup.invalid_iterations")),
            Self::DecryptFailed => f.write_str(&tr!("backup.decrypt_failed")),
            Self::InvalidPlaintext => f.write_str(&tr!("backup.invalid_plaintext")),
            Self::RandomFailed => f.write_str(&tr!("backup.crypto_random")),
            Self::EncryptFailed => f.write_str(&tr!("backup.encrypt_failed")),
        }
    }
}

/// Derives `out.len()` bytes using PBKDF2-HMAC-SHA256 (RFC 8018 Section 5.2).
///
/// Pre-computes the HMAC key schedule once and clones it per round to avoid rehashing the key
/// pad on every iteration. Returns `Err(BackupCryptoError::InvalidIterations)` if `iterations == 0`.
pub fn pbkdf2_hmac_sha256(
    password: &[u8],
    salt: &[u8],
    iterations: u32,
    out: &mut [u8],
) -> Result<(), BackupCryptoError> {
    if iterations == 0 {
        return Err(BackupCryptoError::InvalidIterations);
    }
    if out.is_empty() {
        return Ok(());
    }
    // HMAC accepts keys of any length; returning an error avoids `expect` in production code.
    let base_mac = <HmacSha256 as KeyInit>::new_from_slice(password)
        .map_err(|_| BackupCryptoError::EncryptFailed)?;

    for (index, chunk) in out.chunks_mut(32).enumerate() {
        let block_index = u32::try_from(index + 1).map_err(|_| BackupCryptoError::EncryptFailed)?;

        let mut mac = base_mac.clone();
        mac.update(salt);
        mac.update(&block_index.to_be_bytes());
        let mut u = mac.finalize().into_bytes();
        let mut t = u;

        for _ in 1..iterations {
            let mut mac = base_mac.clone();
            mac.update(&u);
            u = mac.finalize().into_bytes();
            for (ti, ui) in t.iter_mut().zip(u.iter()) {
                *ti ^= *ui;
            }
        }

        chunk.copy_from_slice(&t[..chunk.len()]);
    }
    Ok(())
}

/// Encrypts `plaintext_json` with `passphrase` into a versioned `.ntvbak` JSON envelope.
pub fn encrypt_envelope(
    plaintext_json: &str,
    passphrase: &str,
) -> Result<String, BackupCryptoError> {
    if passphrase.trim().is_empty() {
        return Err(BackupCryptoError::EmptyPassphrase);
    }
    // Fast-fail before KDF if plaintext or the resulting base64 envelope would exceed 16 MiB.
    let projected_ciphertext = plaintext_json
        .len()
        .checked_add(GCM_TAG_LEN)
        .ok_or(BackupCryptoError::PayloadTooLarge)?;
    let projected_b64 = projected_ciphertext
        .div_ceil(3)
        .checked_mul(4)
        .ok_or(BackupCryptoError::PayloadTooLarge)?;
    if plaintext_json.len() > MAX_ENVELOPE_BYTES
        || projected_b64.saturating_add(ENVELOPE_JSON_OVERHEAD) > MAX_ENVELOPE_BYTES
    {
        return Err(BackupCryptoError::PayloadTooLarge);
    }

    let mut salt = [0u8; SALT_LEN];
    let mut nonce_bytes = [0u8; NONCE_LEN];
    getrandom::fill(&mut salt).map_err(|_| BackupCryptoError::RandomFailed)?;
    getrandom::fill(&mut nonce_bytes).map_err(|_| BackupCryptoError::RandomFailed)?;

    let mut key = [0u8; KEY_LEN];
    let derive_res = pbkdf2_hmac_sha256(passphrase.as_bytes(), &salt, DEFAULT_ITERATIONS, &mut key);
    if let Err(err) = derive_res {
        zeroize_bytes(&mut key);
        return Err(err);
    }

    let cipher = Aes256Gcm::new_from_slice(&key);
    zeroize_bytes(&mut key);
    let cipher = cipher.map_err(|_| BackupCryptoError::EncryptFailed)?;

    let nonce = Nonce::<U12>::from(nonce_bytes);
    let ciphertext = cipher
        .encrypt(
            &nonce,
            Payload {
                msg: plaintext_json.as_bytes(),
                aad: AAD_V1,
            },
        )
        .map_err(|_| BackupCryptoError::EncryptFailed)?;

    let envelope = EncryptedEnvelope {
        format: ENVELOPE_FORMAT.to_owned(),
        version: ENVELOPE_VERSION,
        encrypted: true,
        kdf: KDF_NAME.to_owned(),
        iterations: DEFAULT_ITERATIONS,
        salt: BASE64.encode(salt),
        nonce: BASE64.encode(nonce_bytes),
        ciphertext: BASE64.encode(ciphertext),
    };

    let serialized =
        serde_json::to_string(&envelope).map_err(|_| BackupCryptoError::EncryptFailed)?;
    if serialized.len() > MAX_ENVELOPE_BYTES {
        return Err(BackupCryptoError::PayloadTooLarge);
    }
    Ok(serialized)
}

/// Validates and decrypts an `.ntvbak` JSON envelope using `passphrase`, returning the plaintext JSON.
pub fn decrypt_envelope(
    envelope_json: &str,
    passphrase: &str,
) -> Result<String, BackupCryptoError> {
    if envelope_json.len() > MAX_ENVELOPE_BYTES {
        return Err(BackupCryptoError::PayloadTooLarge);
    }
    if passphrase.trim().is_empty() {
        return Err(BackupCryptoError::EmptyPassphrase);
    }

    let envelope: EncryptedEnvelope =
        serde_json::from_str(envelope_json).map_err(|_| BackupCryptoError::InvalidEnvelope)?;

    if envelope.format != ENVELOPE_FORMAT {
        return Err(BackupCryptoError::InvalidEnvelope);
    }
    if envelope.version != ENVELOPE_VERSION {
        return Err(BackupCryptoError::UnsupportedVersion(envelope.version));
    }
    if !envelope.encrypted {
        return Err(BackupCryptoError::NotEncrypted);
    }
    if envelope.kdf != KDF_NAME {
        return Err(BackupCryptoError::UnsupportedKdf(envelope.kdf));
    }
    if !(MIN_ITERATIONS..=MAX_ITERATIONS).contains(&envelope.iterations) {
        return Err(BackupCryptoError::InvalidIterations);
    }

    let salt = BASE64
        .decode(envelope.salt.as_bytes())
        .map_err(|_| BackupCryptoError::InvalidEnvelope)?;
    let nonce_vec = BASE64
        .decode(envelope.nonce.as_bytes())
        .map_err(|_| BackupCryptoError::InvalidEnvelope)?;
    let ciphertext = BASE64
        .decode(envelope.ciphertext.as_bytes())
        .map_err(|_| BackupCryptoError::InvalidEnvelope)?;

    if salt.len() != SALT_LEN || nonce_vec.len() != NONCE_LEN || ciphertext.len() < GCM_TAG_LEN {
        return Err(BackupCryptoError::InvalidEnvelope);
    }
    let nonce_arr: [u8; NONCE_LEN] = nonce_vec
        .try_into()
        .map_err(|_| BackupCryptoError::InvalidEnvelope)?;

    let mut key = [0u8; KEY_LEN];
    let derive_res =
        pbkdf2_hmac_sha256(passphrase.as_bytes(), &salt, envelope.iterations, &mut key);
    if let Err(err) = derive_res {
        zeroize_bytes(&mut key);
        return Err(err);
    }

    let cipher = Aes256Gcm::new_from_slice(&key);
    zeroize_bytes(&mut key);
    let cipher = cipher.map_err(|_| BackupCryptoError::DecryptFailed)?;

    let nonce = Nonce::<U12>::from(nonce_arr);
    let plaintext = cipher
        .decrypt(
            &nonce,
            Payload {
                msg: &ciphertext,
                aad: AAD_V1,
            },
        )
        .map_err(|_| BackupCryptoError::DecryptFailed)?;

    String::from_utf8(plaintext).map_err(|_| BackupCryptoError::InvalidPlaintext)
}

/// Overwrites secret key bytes with volatile writes so the compiler cannot elide clearing.
fn zeroize_bytes(bytes: &mut [u8]) {
    for b in bytes {
        // SAFETY: `b` is a valid, aligned, mutable reference within `bytes`.
        unsafe { ptr::write_volatile(b, 0) };
    }
    atomic::compiler_fence(atomic::Ordering::SeqCst);
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn pbkdf2_hmac_sha256_matches_rfc6070_adapted_vectors() {
        struct Pbkdf2Vector {
            password: &'static [u8],
            salt: &'static [u8],
            iterations: u32,
            dk_len: usize,
            expected_hex: &'static str,
        }

        // Standard PBKDF2-HMAC-SHA256 test vectors (RFC 6070 inputs adapted for HMAC-SHA256,
        // matching OpenSSL, BoringSSL, Python hashlib, Go x/crypto, and NIST SP 800-132 suites).
        let cases = [
            Pbkdf2Vector {
                password: b"password",
                salt: b"salt",
                iterations: 1,
                dk_len: 32,
                expected_hex: "120fb6cffcf8b32c43e7225256c4f837a86548c92ccc35480805987cb70be17b",
            },
            Pbkdf2Vector {
                password: b"password",
                salt: b"salt",
                iterations: 2,
                dk_len: 32,
                expected_hex: "ae4d0c95af6b46d32d0adff928f06dd02a303f8ef3c251dfd6e2d85a95474c43",
            },
            Pbkdf2Vector {
                password: b"password",
                salt: b"salt",
                iterations: 4096,
                dk_len: 32,
                expected_hex: "c5e478d59288c841aa530db6845c4c8d962893a001ce4e11a4963873aa98134a",
            },
            Pbkdf2Vector {
                password: b"passwordPASSWORDpassword",
                salt: b"saltSALTsaltSALTsaltSALTsaltSALTsalt",
                iterations: 4096,
                dk_len: 40,
                expected_hex: "348c89dbcbd32b2f32d814b8116e84cf2b17347ebc1800181c4e2a1fb8dd53e1c635518c7dac47e9",
            },
            Pbkdf2Vector {
                password: b"pass\0word",
                salt: b"sa\0lt",
                iterations: 4096,
                dk_len: 16,
                expected_hex: "89b69d0516f829893c696226650a8687",
            },
        ];

        for v in cases {
            let mut dk = vec![0u8; v.dk_len];
            pbkdf2_hmac_sha256(v.password, v.salt, v.iterations, &mut dk).unwrap();
            assert_eq!(
                hex::encode(&dk),
                v.expected_hex,
                "mismatch for iterations={}, dk_len={}",
                v.iterations,
                v.dk_len
            );
        }

        assert_eq!(
            pbkdf2_hmac_sha256(b"password", b"salt", 0, &mut [0u8; 32]),
            Err(BackupCryptoError::InvalidIterations)
        );
    }

    #[test]
    fn encrypt_and_decrypt_envelope_round_trips_with_fresh_randomness() {
        let payload = r#"{"format":"ntv-backup","version":1,"encrypted":false,"stores":{"ntv.history.v3":[{"title":"三体"}]}}"#;
        let pass = "correct-horse-battery-staple";

        let env_a = encrypt_envelope(payload, pass).unwrap();
        let env_b = encrypt_envelope(payload, pass).unwrap();

        let parsed_a: EncryptedEnvelope = serde_json::from_str(&env_a).unwrap();
        let parsed_b: EncryptedEnvelope = serde_json::from_str(&env_b).unwrap();

        assert_eq!(parsed_a.format, "ntv-backup");
        assert_eq!(parsed_a.version, 1);
        assert!(parsed_a.encrypted);
        assert_eq!(parsed_a.kdf, "pbkdf2-sha256");
        assert_eq!(parsed_a.iterations, 200_000);
        assert_eq!(BASE64.decode(&parsed_a.salt).unwrap().len(), SALT_LEN);
        assert_eq!(BASE64.decode(&parsed_a.nonce).unwrap().len(), NONCE_LEN);
        assert_ne!(parsed_a.salt, parsed_b.salt);
        assert_ne!(parsed_a.nonce, parsed_b.nonce);
        assert_ne!(parsed_a.ciphertext, parsed_b.ciphertext);

        assert_eq!(decrypt_envelope(&env_a, pass).unwrap(), payload);
        assert_eq!(decrypt_envelope(&env_b, pass).unwrap(), payload);
    }

    #[test]
    fn decrypt_rejects_wrong_passphrase_and_tampered_ciphertext_or_aad() {
        let payload = r#"{"ok":true,"secret":"token-value"}"#;
        let pass = "super-secret-passphrase";
        let env_json = encrypt_envelope(payload, pass).unwrap();

        // Wrong passphrase fails cleanly without leaking either passphrase.
        let wrong = "wrong-passphrase-123";
        let err = decrypt_envelope(&env_json, wrong).unwrap_err();
        assert_eq!(err, BackupCryptoError::DecryptFailed);
        let msg = err.to_string();
        assert!(!msg.contains(pass) && !msg.contains(wrong), "{msg}");

        // Bit-flip in ciphertext / auth tag is detected by GCM authentication.
        let mut parsed: EncryptedEnvelope = serde_json::from_str(&env_json).unwrap();
        let mut ct = BASE64.decode(&parsed.ciphertext).unwrap();
        ct[0] ^= 0x01;
        parsed.ciphertext = BASE64.encode(&ct);
        let tampered_ct = serde_json::to_string(&parsed).unwrap();
        assert_eq!(
            decrypt_envelope(&tampered_ct, pass),
            Err(BackupCryptoError::DecryptFailed)
        );

        // Bit-flip in nonce is detected.
        let mut parsed: EncryptedEnvelope = serde_json::from_str(&env_json).unwrap();
        let mut nonce = BASE64.decode(&parsed.nonce).unwrap();
        nonce[0] ^= 0x80;
        parsed.nonce = BASE64.encode(&nonce);
        let tampered_nonce = serde_json::to_string(&parsed).unwrap();
        assert_eq!(
            decrypt_envelope(&tampered_nonce, pass),
            Err(BackupCryptoError::DecryptFailed)
        );

        // Ciphertext encrypted with wrong AAD is rejected even with valid key/salt/nonce.
        let salt = [7u8; SALT_LEN];
        let nonce_arr = [9u8; NONCE_LEN];
        let mut key = [0u8; KEY_LEN];
        pbkdf2_hmac_sha256(pass.as_bytes(), &salt, DEFAULT_ITERATIONS, &mut key).unwrap();
        let cipher = Aes256Gcm::new_from_slice(&key).unwrap();
        let wrong_aad_ct = cipher
            .encrypt(
                &Nonce::<U12>::from(nonce_arr),
                Payload {
                    msg: payload.as_bytes(),
                    aad: b"ntv-backup:v2",
                },
            )
            .unwrap();
        let wrong_aad_env = serde_json::to_string(&EncryptedEnvelope {
            format: ENVELOPE_FORMAT.to_owned(),
            version: ENVELOPE_VERSION,
            encrypted: true,
            kdf: KDF_NAME.to_owned(),
            iterations: DEFAULT_ITERATIONS,
            salt: BASE64.encode(salt),
            nonce: BASE64.encode(nonce_arr),
            ciphertext: BASE64.encode(wrong_aad_ct),
        })
        .unwrap();
        assert_eq!(
            decrypt_envelope(&wrong_aad_env, pass),
            Err(BackupCryptoError::DecryptFailed)
        );
    }

    #[test]
    fn rejects_empty_passphrase_malformed_envelopes_and_oversized_payloads() {
        assert_eq!(
            encrypt_envelope("{}", ""),
            Err(BackupCryptoError::EmptyPassphrase)
        );
        assert_eq!(
            encrypt_envelope("{}", "   "),
            Err(BackupCryptoError::EmptyPassphrase)
        );
        assert_eq!(
            decrypt_envelope("{}", ""),
            Err(BackupCryptoError::EmptyPassphrase)
        );
        assert_eq!(
            decrypt_envelope("not json", "pw"),
            Err(BackupCryptoError::InvalidEnvelope)
        );

        let valid = encrypt_envelope("{}", "pw").unwrap();
        let base: EncryptedEnvelope = serde_json::from_str(&valid).unwrap();

        let mut bad_format = base.clone();
        bad_format.format = "other".to_owned();
        assert_eq!(
            decrypt_envelope(&serde_json::to_string(&bad_format).unwrap(), "pw"),
            Err(BackupCryptoError::InvalidEnvelope)
        );

        let mut bad_version = base.clone();
        bad_version.version = 2;
        assert_eq!(
            decrypt_envelope(&serde_json::to_string(&bad_version).unwrap(), "pw"),
            Err(BackupCryptoError::UnsupportedVersion(2))
        );

        let mut not_encrypted = base.clone();
        not_encrypted.encrypted = false;
        assert_eq!(
            decrypt_envelope(&serde_json::to_string(&not_encrypted).unwrap(), "pw"),
            Err(BackupCryptoError::NotEncrypted)
        );

        let mut bad_kdf = base.clone();
        bad_kdf.kdf = "scrypt".to_owned();
        assert_eq!(
            decrypt_envelope(&serde_json::to_string(&bad_kdf).unwrap(), "pw"),
            Err(BackupCryptoError::UnsupportedKdf("scrypt".to_owned()))
        );

        let mut low_iter = base.clone();
        low_iter.iterations = 10;
        assert_eq!(
            decrypt_envelope(&serde_json::to_string(&low_iter).unwrap(), "pw"),
            Err(BackupCryptoError::InvalidIterations)
        );

        let mut high_iter = base.clone();
        high_iter.iterations = MAX_ITERATIONS + 1;
        assert_eq!(
            decrypt_envelope(&serde_json::to_string(&high_iter).unwrap(), "pw"),
            Err(BackupCryptoError::InvalidIterations)
        );

        let mut short_salt = base;
        short_salt.salt = BASE64.encode([1u8; 8]);
        assert_eq!(
            decrypt_envelope(&serde_json::to_string(&short_salt).unwrap(), "pw"),
            Err(BackupCryptoError::InvalidEnvelope)
        );

        // Oversized payload fails immediately before KDF.
        let oversized = "a".repeat(MAX_ENVELOPE_BYTES + 1);
        assert_eq!(
            encrypt_envelope(&oversized, "pw"),
            Err(BackupCryptoError::PayloadTooLarge)
        );
        assert_eq!(
            decrypt_envelope(&oversized, "pw"),
            Err(BackupCryptoError::PayloadTooLarge)
        );
    }
}
