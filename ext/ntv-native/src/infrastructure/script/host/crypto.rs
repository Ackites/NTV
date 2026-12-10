//! Global `crypto`: symmetric encryption/decryption (AES/DES/3DES), RSA public-key encryption,
//! random bytes, and binary encoding conversion (`utf8`, `hex`, `base64`, `latin1`).
//!
//! Resolver sites often encrypt playback URLs with AES/DES and login pages often encrypt passwords
//! with an RSA public key; running these in Rust is fast and avoids JS crypto mistakes.
//! - Binary inputs/outputs use `utf8`, `hex`, `base64` (tolerates URL-safe and unpadded), or
//!   `latin1` (one char per byte, matching crypto-js `Latin1`).
//! - Symmetric ciphers: `aes-{ecb,cbc,ctr,gcm}` (128/192/256 by key size; GCM uses a 12-byte nonce
//!   with the auth tag appended to ciphertext as in WebCrypto), `des-{ecb,cbc}`, `3des-{ecb,cbc}`
//!   (16- or 24-byte key). Padding (ECB/CBC): `pkcs7` (default), `zero`, `none`.

use aes::cipher::{
    BlockModeDecrypt, BlockModeEncrypt, KeyInit, KeyIvInit, StreamCipher,
    block_padding::{NoPadding, Pkcs7, ZeroPadding},
};
use aes_gcm::{
    Aes128Gcm, Aes256Gcm, AesGcm, Nonce,
    aead::{Aead, consts::U12},
};
use base64::Engine;
use num_bigint::BigUint;
use pkcs1::der::{Decode, asn1::UintRef};
use rquickjs::{Coerced, Ctx, Function, Object, Value as JsValue, function::Opt};

use super::{js_error, opt_str, plain_object};
use crate::i18n::tr;

/// Maximum bytes generated per `crypto.randomBytes` call.
const MAX_RANDOM: usize = 1024;
/// Maximum RSA modulus accepted (bits). Real keys are 1024-4096 bits; `modpow` scales cubically
/// (16384 bits takes ~1.2s, 32768 bits ~9.5s) and runs in Rust outside QuickJS interrupt checks.
const MAX_KEY_BITS: u64 = 8192;

pub(super) fn install<'js>(ctx: &Ctx<'js>) -> rquickjs::Result<()> {
    let crypto = Object::new(ctx.clone())?;
    crypto.set("encrypt", Function::new(ctx.clone(), encrypt)?)?;
    crypto.set("decrypt", Function::new(ctx.clone(), decrypt)?)?;
    crypto.set("rsaEncrypt", Function::new(ctx.clone(), rsa_encrypt)?)?;
    crypto.set("randomBytes", Function::new(ctx.clone(), random_bytes)?)?;
    crypto.set("convert", Function::new(ctx.clone(), convert)?)?;
    ctx.globals().set("crypto", crypto)
}

// ---------- Encoding ----------

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(crate) enum Encoding {
    Utf8,
    Hex,
    Base64,
    Latin1,
}

impl Encoding {
    pub(crate) fn parse(name: &str) -> Result<Self, String> {
        match name.to_ascii_lowercase().as_str() {
            "utf8" | "utf-8" => Ok(Self::Utf8),
            "hex" => Ok(Self::Hex),
            "base64" | "base64url" => Ok(Self::Base64),
            "latin1" | "binary" => Ok(Self::Latin1),
            _ => Err(tr!("host.crypto.encoding", name = name)),
        }
    }

    pub(crate) fn decode(self, text: &str) -> Result<Vec<u8>, String> {
        match self {
            Self::Utf8 => Ok(text.as_bytes().to_vec()),
            Self::Hex => hex::decode(text.trim()).map_err(|e| tr!("host.crypto.hex", reason = e)),
            Self::Base64 => {
                let trimmed = text.trim().trim_end_matches('=');
                let std_no_pad = base64::engine::general_purpose::STANDARD_NO_PAD;
                // Fast path: standard unpadded base64 without URL-safe chars or embedded whitespace.
                if !trimmed
                    .bytes()
                    .any(|b| matches!(b, b'-' | b'_' | b'=') || b.is_ascii_whitespace())
                {
                    return std_no_pad
                        .decode(trimmed)
                        .map_err(|e| tr!("host.crypto.base64", reason = e));
                }
                let cleaned: String = text
                    .trim()
                    .chars()
                    .filter(|c| *c != '=' && !c.is_whitespace())
                    .map(|c| match c {
                        '-' => '+',
                        '_' => '/',
                        c => c,
                    })
                    .collect();
                std_no_pad
                    .decode(cleaned)
                    .map_err(|e| tr!("host.crypto.base64", reason = e))
            }
            Self::Latin1 => text
                .chars()
                .map(|c| {
                    u8::try_from(u32::from(c)).map_err(|_| tr!("host.crypto.latin1", character = c))
                })
                .collect(),
        }
    }

    pub(crate) fn encode(self, bytes: &[u8]) -> String {
        match self {
            Self::Utf8 => String::from_utf8_lossy(bytes).into_owned(),
            Self::Hex => hex::encode(bytes),
            Self::Base64 => base64::engine::general_purpose::STANDARD.encode(bytes),
            Self::Latin1 => bytes.iter().map(|&b| char::from(b)).collect(),
        }
    }
}

// ---------- Symmetric encryption ----------

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum Pad {
    Pkcs7,
    Zero,
    None,
}

struct Job {
    cipher: String,
    key: Vec<u8>,
    iv: Vec<u8>,
    data: Vec<u8>,
    pad: Pad,
}

fn encrypt<'js>(ctx: Ctx<'js>, options: JsValue<'js>) -> rquickjs::Result<String> {
    symmetric(&ctx, options, true)
}

fn decrypt<'js>(ctx: Ctx<'js>, options: JsValue<'js>) -> rquickjs::Result<String> {
    symmetric(&ctx, options, false)
}

fn symmetric<'js>(
    ctx: &Ctx<'js>,
    options: JsValue<'js>,
    encrypting: bool,
) -> rquickjs::Result<String> {
    let what = if encrypting {
        "crypto.encrypt"
    } else {
        "crypto.decrypt"
    };
    let run = || -> Result<String, String> {
        let options = require_object(options, what)?;
        let defaults = if encrypting {
            ("utf8", "base64")
        } else {
            ("base64", "utf8")
        };
        let encodings = Encodings::read(&options, defaults)?;
        let cipher = require_str(&options, what, "cipher")?.to_ascii_lowercase();
        let pad = match opt_str(&options, "padding").as_deref() {
            None => Pad::Pkcs7,
            Some(s) => match s.to_ascii_lowercase().as_str() {
                "pkcs7" | "pkcs5" => Pad::Pkcs7,
                "zero" => Pad::Zero,
                "none" => Pad::None,
                _ => return Err(tr!("host.crypto.padding", name = s)),
            },
        };
        let key = encodings.key.decode(&require_str(&options, what, "key")?)?;
        let data = encodings
            .data
            .decode(&require_str(&options, what, "data")?)?;
        let iv = opt_str(&options, "iv")
            .map(|s| encodings.iv.decode(&s))
            .transpose()?
            .unwrap_or_default();
        let output = run_cipher(
            &Job {
                cipher,
                key,
                iv,
                data,
                pad,
            },
            encrypting,
        )?;
        Ok(encodings.output.encode(&output))
    };
    run().map_err(|e| js_error(ctx, e))
}

struct Encodings {
    key: Encoding,
    iv: Encoding,
    data: Encoding,
    output: Encoding,
}

impl Encodings {
    fn read(options: &Object<'_>, (data, output): (&str, &str)) -> Result<Self, String> {
        let given = options
            .get::<_, JsValue>("encoding")
            .ok()
            .and_then(plain_object);
        let pick = |name: &str, default: &str| {
            let val = given.as_ref().and_then(|g| opt_str(g, name));
            Encoding::parse(val.as_deref().unwrap_or(default))
        };
        Ok(Self {
            key: pick("key", "utf8")?,
            iv: pick("iv", "utf8")?,
            data: pick("data", data)?,
            output: pick("output", output)?,
        })
    }
}

macro_rules! padded {
    ($enc:expr, $dec:expr, $encrypting:expr, $pad:expr, $data:expr) => {
        match ($encrypting, $pad) {
            (true, Pad::Pkcs7) => Ok($enc.encrypt_padded_vec::<Pkcs7>($data)),
            (true, Pad::Zero) => Ok($enc.encrypt_padded_vec::<ZeroPadding>($data)),
            (true, Pad::None) => Ok($enc.encrypt_padded_vec::<NoPadding>($data)),
            (false, Pad::Pkcs7) => $dec.decrypt_padded_vec::<Pkcs7>($data),
            (false, Pad::Zero) => $dec.decrypt_padded_vec::<ZeroPadding>($data),
            (false, Pad::None) => $dec.decrypt_padded_vec::<NoPadding>($data),
        }
        .map_err(|_| tr!("host.crypto.bad_padding"))
    };
}

macro_rules! ecb_run {
    ($block:ty, $key:expr, $enc:expr, $pad:expr, $data:expr) => {
        padded!(
            ecb::Encryptor::<$block>::new_from_slice($key).map_err(|_| key_error())?,
            ecb::Decryptor::<$block>::new_from_slice($key).map_err(|_| key_error())?,
            $enc,
            $pad,
            $data
        )
    };
}

macro_rules! cbc_run {
    ($block:ty, $key:expr, $iv:expr, $enc:expr, $pad:expr, $data:expr) => {
        padded!(
            cbc::Encryptor::<$block>::new_from_slices($key, $iv).map_err(|_| iv_error())?,
            cbc::Decryptor::<$block>::new_from_slices($key, $iv).map_err(|_| iv_error())?,
            $enc,
            $pad,
            $data
        )
    };
}

fn ctr_run<C: KeyIvInit + StreamCipher>(
    key: &[u8],
    iv: &[u8],
    data: &[u8],
) -> Result<Vec<u8>, String> {
    let mut buf = data.to_vec();
    C::new_from_slices(key, iv)
        .map_err(|_| iv_error())?
        .apply_keystream(&mut buf);
    Ok(buf)
}

fn gcm_run<A: Aead<NonceSize = U12> + KeyInit>(
    key: &[u8],
    nonce: &Nonce<U12>,
    data: &[u8],
    encrypting: bool,
) -> Result<Vec<u8>, String> {
    let gcm = A::new_from_slice(key).map_err(|_| key_error())?;
    if encrypting {
        gcm.encrypt(nonce, data)
            .map_err(|_| tr!("host.crypto.encrypt"))
    } else {
        gcm.decrypt(nonce, data)
            .map_err(|_| tr!("host.crypto.bad_tag"))
    }
}

fn key_error() -> String {
    tr!("host.crypto.key_length")
}

fn iv_error() -> String {
    tr!("host.crypto.iv_length")
}

fn run_cipher(job: &Job, encrypting: bool) -> Result<Vec<u8>, String> {
    let (key, iv, data) = (job.key.as_slice(), job.iv.as_slice(), job.data.as_slice());
    match (job.cipher.as_str(), key.len()) {
        ("aes-ecb", 16) => ecb_run!(aes::Aes128, key, encrypting, job.pad, data),
        ("aes-ecb", 24) => ecb_run!(aes::Aes192, key, encrypting, job.pad, data),
        ("aes-ecb", 32) => ecb_run!(aes::Aes256, key, encrypting, job.pad, data),
        ("aes-cbc", 16) => cbc_run!(aes::Aes128, key, iv, encrypting, job.pad, data),
        ("aes-cbc", 24) => cbc_run!(aes::Aes192, key, iv, encrypting, job.pad, data),
        ("aes-cbc", 32) => cbc_run!(aes::Aes256, key, iv, encrypting, job.pad, data),
        // CTR uses the same keystream XOR for encryption and decryption and takes no padding.
        ("aes-ctr", 16) => ctr_run::<ctr::Ctr128BE<aes::Aes128>>(key, iv, data),
        ("aes-ctr", 24) => ctr_run::<ctr::Ctr128BE<aes::Aes192>>(key, iv, data),
        ("aes-ctr", 32) => ctr_run::<ctr::Ctr128BE<aes::Aes256>>(key, iv, data),
        ("aes-gcm", 16 | 24 | 32) => {
            let nonce = Nonce::<U12>::try_from(iv).map_err(|_| tr!("host.crypto.gcm_iv"))?;
            match key.len() {
                16 => gcm_run::<Aes128Gcm>(key, &nonce, data, encrypting),
                24 => gcm_run::<AesGcm<aes::Aes192, U12>>(key, &nonce, data, encrypting),
                _ => gcm_run::<Aes256Gcm>(key, &nonce, data, encrypting),
            }
        }
        ("des-ecb", _) => ecb_run!(des::Des, key, encrypting, job.pad, data),
        ("des-cbc", _) => cbc_run!(des::Des, key, iv, encrypting, job.pad, data),
        ("3des-ecb", 16) => ecb_run!(des::TdesEde2, key, encrypting, job.pad, data),
        ("3des-ecb", 24) => ecb_run!(des::TdesEde3, key, encrypting, job.pad, data),
        ("3des-cbc", 16) => cbc_run!(des::TdesEde2, key, iv, encrypting, job.pad, data),
        ("3des-cbc", 24) => cbc_run!(des::TdesEde3, key, iv, encrypting, job.pad, data),
        ("aes-ecb" | "aes-cbc" | "aes-ctr" | "aes-gcm" | "3des-ecb" | "3des-cbc", _) => {
            Err(key_error())
        }
        (other, _) => Err(tr!("host.crypto.algorithm", name = other)),
    }
}

// ---------- RSA ----------
//
// Public-key encryption only (e.g. login password encryption): `c = m^e mod n` with PKCS#1 v1.5
// or OAEP padding (RFC 8017). Public-key operations hold no secret exponent, so `BigUint::modpow`
// suffices; keys are parsed via RustCrypto `spki` / `pkcs1`.

/// `crypto.rsaEncrypt({ publicKey, data, padding?, encoding? })`: accepts PEM (`PUBLIC KEY` or
/// `RSA PUBLIC KEY`) or raw Base64 body; padding is `pkcs1` (default, JSEncrypt), `oaep-sha1`, or `oaep-sha256`.
fn rsa_encrypt<'js>(ctx: Ctx<'js>, options: JsValue<'js>) -> rquickjs::Result<String> {
    let run = || -> Result<String, String> {
        let options = require_object(options, "crypto.rsaEncrypt")?;
        let encodings = Encodings::read(&options, ("utf8", "base64"))?;
        let key = public_key(&require_str(&options, "crypto.rsaEncrypt", "publicKey")?)?;
        let data = encodings
            .data
            .decode(&require_str(&options, "crypto.rsaEncrypt", "data")?)?;
        let padded = match opt_str(&options, "padding").as_deref() {
            None => pkcs1_pad(&data, key.size)?,
            Some(s) => match s.to_ascii_lowercase().as_str() {
                "pkcs1" => pkcs1_pad(&data, key.size)?,
                "oaep-sha1" => oaep_pad(&data, key.size, "sha1")?,
                "oaep-sha256" => oaep_pad(&data, key.size, "sha256")?,
                _ => return Err(tr!("host.crypto.rsa_padding", name = s)),
            },
        };
        Ok(encodings.output.encode(&key.apply(&padded)))
    };
    run().map_err(|e| js_error(&ctx, e))
}

#[derive(Debug, PartialEq, Eq)]
struct RsaKey {
    n: BigUint,
    e: BigUint,
    size: usize,
}

impl RsaKey {
    fn new(n: &[u8], e: &[u8]) -> Result<Self, String> {
        let n = BigUint::from_bytes_be(n);
        let e = BigUint::from_bytes_be(e);
        if n.bits() > MAX_KEY_BITS {
            return Err(tr!("host.crypto.key_too_long", max = MAX_KEY_BITS));
        }
        let size = n.bits().div_ceil(8) as usize;
        if size < 64 {
            return Err(tr!("host.crypto.key_too_short"));
        }
        // RSA requires `e < n`; rejecting oversized exponents also bounds `modpow` work.
        if e >= n {
            return Err(tr!("host.crypto.exponent"));
        }
        Ok(Self { n, e, size })
    }

    /// Computes `m^e mod n`, left-padded with zeros to modulus byte length `k`.
    fn apply(&self, message: &[u8]) -> Vec<u8> {
        let c = BigUint::from_bytes_be(message)
            .modpow(&self.e, &self.n)
            .to_bytes_be();
        let mut out = vec![0u8; self.size - c.len()];
        out.extend_from_slice(&c);
        out
    }
}

/// Parses an RSA public key from PEM (SPKI or PKCS#1) or a raw Base64 body (ignoring line breaks).
fn public_key(text: &str) -> Result<RsaKey, String> {
    // Splitting `"-----BEGIN X-----body-----END X-----"` by `"-----"` puts content at even indices
    // and header/footer labels at odd indices, handling one-line PEM and bare Base64 alike.
    let body: String = text.split("-----").step_by(2).collect();
    let der = Encoding::Base64
        .decode(&body)
        .map_err(|e| tr!("host.crypto.key", reason = e))?;
    // Unwrap SPKI (`SubjectPublicKeyInfo`) to its inner PKCS#1 `RsaPublicKey`, or parse as PKCS#1 directly.
    let inner = match spki::SubjectPublicKeyInfoRef::from_der(&der) {
        Ok(info) => {
            if info.algorithm.oid.to_string() != "1.2.840.113549.1.1.1" {
                return Err(tr!("host.crypto.not_rsa"));
            }
            info.subject_public_key.raw_bytes().to_vec()
        }
        Err(_) => der,
    };
    let key = pkcs1::RsaPublicKey::<UintRef<'_>>::from_der(&inner)
        .map_err(|e| tr!("host.crypto.key", reason = e))?;
    RsaKey::new(key.modulus.as_bytes(), key.public_exponent.as_bytes())
}

fn random(len: usize) -> Result<Vec<u8>, String> {
    let mut bytes = vec![0u8; len];
    getrandom::fill(&mut bytes).map_err(|e| tr!("host.crypto.random", reason = e))?;
    Ok(bytes)
}

/// PKCS#1 v1.5 encryption padding: `00 02 PS (nonzero random, >= 8 bytes) 00 M`.
fn pkcs1_pad(message: &[u8], k: usize) -> Result<Vec<u8>, String> {
    if message.len() + 11 > k {
        return Err(tr!("host.crypto.rsa_too_long", max = k - 11));
    }
    let mut ps = random(k - message.len() - 3)?;
    for byte in &mut ps {
        while *byte == 0 {
            *byte = random(1)?[0];
        }
    }
    let mut em = vec![0x00, 0x02];
    em.extend_from_slice(&ps);
    em.push(0x00);
    em.extend_from_slice(message);
    Ok(em)
}

type DigestFn<'a> = &'a dyn Fn(&[u8]) -> Result<Vec<u8>, String>;

fn oaep_pad(message: &[u8], k: usize, hash: &str) -> Result<Vec<u8>, String> {
    let digest = |data: &[u8]| super::util::digest(hash, data);
    let label_hash = digest(b"")?;
    let h = label_hash.len();
    if message.len() + 2 * h + 2 > k {
        return Err(tr!("host.crypto.rsa_too_long", max = k - 2 * h - 2));
    }
    let mut db = label_hash;
    db.resize(k - message.len() - h - 2, 0);
    db.push(0x01);
    db.extend_from_slice(message);
    let mut seed = random(h)?;
    xor(&mut db, &mgf1(&seed, k - h - 1, &digest)?);
    xor(&mut seed, &mgf1(&db, h, &digest)?);
    let mut em = vec![0x00];
    em.extend_from_slice(&seed);
    em.extend_from_slice(&db);
    Ok(em)
}

fn mgf1(seed: &[u8], len: usize, digest: DigestFn<'_>) -> Result<Vec<u8>, String> {
    let mut out = Vec::with_capacity(len);
    for counter in 0u32.. {
        if out.len() >= len {
            break;
        }
        let mut block = seed.to_vec();
        block.extend_from_slice(&counter.to_be_bytes());
        out.extend_from_slice(&digest(&block)?);
    }
    out.truncate(len);
    Ok(out)
}

fn xor(target: &mut [u8], mask: &[u8]) {
    target.iter_mut().zip(mask).for_each(|(t, m)| *t ^= m);
}

// ---------- Other ----------

fn random_bytes(
    ctx: Ctx<'_>,
    count: Coerced<f64>,
    encoding: Opt<String>,
) -> rquickjs::Result<String> {
    let run = || -> Result<String, String> {
        let n = count.0;
        if !(n.is_finite() && (1.0..=MAX_RANDOM as f64).contains(&n)) {
            return Err(tr!("host.crypto.random_size", max = MAX_RANDOM));
        }
        let bytes = random(n as usize)?;
        Ok(Encoding::parse(encoding.0.as_deref().unwrap_or("hex"))?.encode(&bytes))
    };
    run().map_err(|e| js_error(&ctx, e))
}

fn convert(
    ctx: Ctx<'_>,
    text: Coerced<String>,
    from: String,
    to: String,
) -> rquickjs::Result<String> {
    let run = || -> Result<String, String> {
        let bytes = Encoding::parse(&from)?.decode(&text.0)?;
        Ok(Encoding::parse(&to)?.encode(&bytes))
    };
    run().map_err(|e| js_error(&ctx, e))
}

fn require_object<'js>(value: JsValue<'js>, what: &str) -> Result<Object<'js>, String> {
    plain_object(value).ok_or_else(|| tr!("host.crypto.object", what = what))
}

fn require_str(obj: &Object<'_>, what: &str, field: &str) -> Result<String, String> {
    opt_str(obj, field).ok_or_else(|| tr!("host.crypto.missing", what = what, field = field))
}

#[cfg(test)]
mod tests {
    use super::*;

    fn job(cipher: &str, key: &[u8], iv: &[u8], data: &[u8], pad: Pad) -> Job {
        Job {
            cipher: cipher.to_owned(),
            key: key.to_vec(),
            iv: iv.to_vec(),
            data: data.to_vec(),
            pad,
        }
    }

    #[test]
    fn converts_encodings() {
        for e in [Encoding::Hex, Encoding::Base64, Encoding::Latin1] {
            let bytes = "播放".as_bytes();
            assert_eq!(e.decode(&e.encode(bytes)).unwrap(), bytes);
        }
        assert_eq!(
            Encoding::Base64.decode("5pKt5pS-").unwrap(),
            "播放".as_bytes()
        );
        assert!(Encoding::Hex.decode("zz").is_err());
        assert!(Encoding::Latin1.decode("播").is_err());
        assert!(Encoding::parse("gbk").is_err());
    }

    #[test]
    fn aes_cbc_matches_known_vectors() {
        let out = run_cipher(
            &job(
                "aes-cbc",
                &[0x42; 16],
                &[0x24; 16],
                b"hello world! this is my plaintext.",
                Pad::Pkcs7,
            ),
            true,
        )
        .unwrap();
        assert_eq!(
            hex::encode(&out),
            "c7fe247ef97b21f07cbdd26cb5d346bfd27867cb00d9486723e159978fb9a5f914cfb228a710de4171e396e7b6cf859e"
        );
    }

    #[test]
    fn every_cipher_round_trips() {
        let data = b"https://cdn.example.com/1/index.m3u8";
        let cases: [(&str, &[u8], &[u8]); 10] = [
            ("aes-ecb", &[1; 16], &[]),
            ("aes-cbc", &[1; 24], &[2; 16]),
            ("aes-cbc", &[1; 32], &[2; 16]),
            ("aes-ctr", &[1; 16], &[2; 16]),
            ("aes-gcm", &[1; 32], &[2; 12]),
            ("aes-gcm", &[1; 24], &[2; 12]),
            ("des-ecb", &[3; 8], &[]),
            ("des-cbc", &[3; 8], &[4; 8]),
            ("3des-ecb", &[5; 24], &[]),
            ("3des-cbc", &[5; 16], &[6; 8]),
        ];
        for (cipher, key, iv) in cases {
            for pad in [Pad::Pkcs7, Pad::Zero] {
                let sealed = run_cipher(&job(cipher, key, iv, data, pad), true).unwrap();
                assert_ne!(&sealed[..], &data[..], "{cipher}");
                let opened = run_cipher(&job(cipher, key, iv, &sealed, pad), false).unwrap();
                assert_eq!(&opened[..], &data[..], "{cipher} {pad:?}");
            }
        }
    }

    #[test]
    fn bad_arguments_explain_why() {
        let gcm_ct =
            run_cipher(&job("aes-gcm", &[1; 16], &[0; 12], b"x", Pad::Pkcs7), true).unwrap();
        let cases = [
            (
                job("aes-cbc", &[1; 15], &[0; 16], b"x", Pad::Pkcs7),
                true,
                "密钥长度不对",
            ),
            (
                job("aes-cbc", &[1; 16], &[0; 8], b"x", Pad::Pkcs7),
                true,
                "iv 长度不对",
            ),
            (
                job("aes-gcm", &[1; 16], &[0; 16], b"x", Pad::Pkcs7),
                true,
                "12 字节",
            ),
            (
                job("aes-cbc", &[1; 16], &[0; 16], &[7; 16], Pad::Pkcs7),
                false,
                "填充不对",
            ),
            (
                job("rc4", &[1; 16], &[], b"x", Pad::Pkcs7),
                true,
                "不认识的算法",
            ),
            (
                job("aes-gcm", &[2; 16], &[0; 12], &gcm_ct, Pad::Pkcs7),
                false,
                "认证标签",
            ),
        ];
        for (req, enc, expected) in cases {
            let e = run_cipher(&req, enc).unwrap_err();
            assert!(e.contains(expected), "{}: {e}", req.cipher);
        }
        assert!(run_cipher(&job("aes-ecb", &[1; 16], &[], &[0; 16], Pad::None), true).is_ok());
    }

    const SPKI: &str = "-----BEGIN PUBLIC KEY-----
MIGfMA0GCSqGSIb3DQEBAQUAA4GNADCBiQKBgQD29tZA5208xkyrot7FNIKlCdRF
hRZNnK2V+lzHkHFiBMSDlLTMCjXXudE7MM355JhaE0VGm6ldwC+wOmPpjq2asyKG
dRaSa2xs7bf8ZLRYz61pbYZoQxRIBXNRZHTX3ewlTB6eXkk/+oMabFCJ7AJO2V1j
AOiBpx74qiOTPcoJRwIDAQAB
-----END PUBLIC KEY-----";
    const PKCS1: &str = "-----BEGIN RSA PUBLIC KEY-----
MIGJAoGBAPb21kDnbTzGTKui3sU0gqUJ1EWFFk2crZX6XMeQcWIExIOUtMwKNde5
0TswzfnkmFoTRUabqV3AL7A6Y+mOrZqzIoZ1FpJrbGztt/xktFjPrWlthmhDFEgF
c1FkdNfd7CVMHp5eST/6gxpsUInsAk7ZXWMA6IGnHviqI5M9yglHAgMBAAE=
-----END RSA PUBLIC KEY-----";
    const N: &str = "f6f6d640e76d3cc64caba2dec53482a509d44585164d9cad95fa5cc790716204c48394b4cc0a35d7b9d13b30cdf9e4985a1345469ba95dc02fb03a63e98ead9ab322867516926b6c6cedb7fc64b458cfad696d86684314480573516474d7ddec254c1e9e5e493ffa831a6c5089ec024ed95d6300e881a71ef8aa23933dca0947";
    const D: &str = "6e3c0db498d86ca942edd5dc440045546f87bda443294f87380bb1c02e5c3dd94cf242bd54da35e05e03e3bccc240002752a66e0b678a9ed301c2464168b663767c48b3c5f36f433aba941de4fee6d4ac75d77c296d40962a6af130d4da55aacc91aeb84c5eb7bf59a58d94fc1c2ed59b0a898416401758478c6e54255a07e71";

    fn open(key: &RsaKey, sealed: &[u8]) -> Vec<u8> {
        let d = BigUint::parse_bytes(D.as_bytes(), 16).unwrap();
        let m = BigUint::from_bytes_be(sealed)
            .modpow(&d, &key.n)
            .to_bytes_be();
        let mut em = vec![0u8; key.size - m.len()];
        em.extend_from_slice(&m);
        em
    }

    #[test]
    fn reads_public_key_formats() {
        let key = public_key(SPKI).unwrap();
        assert_eq!(key.n, BigUint::parse_bytes(N.as_bytes(), 16).unwrap());
        assert_eq!((key.e.clone(), key.size), (BigUint::from(65537u32), 128));
        assert_eq!(public_key(PKCS1).unwrap(), key);
        assert_eq!(public_key(&SPKI.replace('\n', "")).unwrap(), key);
        let body: String = SPKI.lines().filter(|l| !l.starts_with("-----")).collect();
        assert_eq!(public_key(&body).unwrap(), key);
        assert!(public_key("abc").is_err());
    }

    #[test]
    fn oversized_keys_and_exponents_are_refused() {
        let e = [1, 0, 1];
        assert!(RsaKey::new(&[0xff; 1024], &e).is_ok());
        assert!(RsaKey::new(&[0xff; 1025], &e).unwrap_err().contains("太长"));
        assert!(
            RsaKey::new(&[0xff; 256], &[0xff; 256])
                .unwrap_err()
                .contains("指数")
        );
        assert!(RsaKey::new(&[0xff; 32], &e).unwrap_err().contains("太短"));
    }

    #[test]
    fn pkcs1_padding_decrypts_with_private_key() {
        let key = public_key(SPKI).unwrap();
        let sealed = key.apply(&pkcs1_pad(b"password", key.size).unwrap());
        let em = open(&key, &sealed);
        assert_eq!(&em[..2], &[0x00, 0x02]);
        let zero = em[2..].iter().position(|b| *b == 0).unwrap() + 2;
        assert!(zero >= 10);
        assert_eq!(&em[zero + 1..], b"password");
        assert_ne!(
            sealed,
            key.apply(&pkcs1_pad(b"password", key.size).unwrap())
        );
        assert!(pkcs1_pad(&[1; 118], 128).is_err());
    }

    #[test]
    fn oaep_padding_decrypts_with_private_key() {
        let key = public_key(SPKI).unwrap();
        for hash in ["sha1", "sha256"] {
            let em = open(
                &key,
                &key.apply(&oaep_pad(b"password", key.size, hash).unwrap()),
            );
            let digest = |d: &[u8]| super::super::util::digest(hash, d);
            let h = digest(b"").unwrap().len();
            let (mut seed, mut db) = (em[1..1 + h].to_vec(), em[1 + h..].to_vec());
            xor(&mut seed, &mgf1(&db, h, &digest).unwrap());
            xor(&mut db, &mgf1(&seed, key.size - h - 1, &digest).unwrap());
            assert_eq!(em[0], 0);
            assert_eq!(&db[..h], &digest(b"").unwrap()[..]);
            let one = db[h..].iter().position(|b| *b == 1).unwrap() + h;
            assert_eq!(&db[one + 1..], b"password", "{hash}");
        }
    }
}
