//! The global `crypto`: symmetric encryption and decryption, RSA public key encryption, random bytes and encoding conversion. Resolver sites often encrypt playback URLs (AES / DES)
//! and login pages often encrypt the password with an RSA public key: doing it in Rust is fast and cannot be got wrong.
//!
//! | Function | Description |
//! |---|---|
//! | `encrypt(options)` / `decrypt(options)` | `{ cipher, key, iv?, data, padding?, encoding? }` → a string |
//! | `rsaEncrypt(options)` | `{ publicKey, data, padding?, encoding? }` → a string (different every time: it carries random padding) |
//! | `randomBytes(n, encoding?)` | `n` random bytes (1 to 1024), hexadecimal by default |
//! | `convert(text, from, to)` | Encoding conversion, such as hexadecimal to Base64 |
//!
//! Binary is always written as a string whose encoding `encoding` names: `utf8`, `hex`, `base64` (decoding tolerates the URL-safe alphabet and missing padding) and `latin1`
//! (one character per byte, matching crypto-js's `Latin1`).
//!
//! The symmetric ciphers (`cipher`): `aes-ecb`, `aes-cbc`, `aes-ctr` and `aes-gcm` (AES-128/192/256 by key length; GCM's `iv` is a 12 byte
//! nonce with the authentication tag appended to the ciphertext, as WebCrypto does), plus `des-ecb`, `des-cbc`, `3des-ecb` and `3des-cbc` (a 3DES key of 16 or 24 bytes).
//! Padding (`padding`, ECB / CBC only): `pkcs7` (the default), `zero` (pads with zeros, stripped on decryption) and `none` (the length must be a multiple of the block size).

use aes::cipher::{
    BlockModeDecrypt, BlockModeEncrypt, KeyInit, KeyIvInit, StreamCipher,
    block_padding::{NoPadding, Pkcs7, ZeroPadding},
};
use aes_gcm::aead::Aead;
use base64::Engine;
use num_bigint::BigUint;
use pkcs1::der::{Decode, asn1::UintRef};
use rquickjs::{Coerced, Ctx, Function, Object, Value as JsValue, function::Opt};

use super::js_error;
use crate::i18n::tr;

/// At most this many bytes per `randomBytes` call.
const MAX_RANDOM: usize = 1024;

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

/// How bytes are written in a string.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(crate) enum Encoding {
    Utf8,
    Hex,
    Base64,
    Latin1,
}

impl Encoding {
    pub(crate) fn parse(name: &str) -> Result<Self, String> {
        if name.eq_ignore_ascii_case("utf8") || name.eq_ignore_ascii_case("utf-8") {
            Ok(Self::Utf8)
        } else if name.eq_ignore_ascii_case("hex") {
            Ok(Self::Hex)
        } else if name.eq_ignore_ascii_case("base64") || name.eq_ignore_ascii_case("base64url") {
            Ok(Self::Base64)
        } else if name.eq_ignore_ascii_case("latin1") || name.eq_ignore_ascii_case("binary") {
            Ok(Self::Latin1)
        } else {
            Err(tr!("host.crypto.encoding", name = name))
        }
    }

    pub(crate) fn decode(self, text: &str) -> Result<Vec<u8>, String> {
        match self {
            Self::Utf8 => Ok(text.as_bytes().to_vec()),
            Self::Hex => hex::decode(text.trim()).map_err(|e| tr!("host.crypto.hex", reason = e)),
            Self::Base64 => {
                let trimmed = text.trim().trim_end_matches('=');
                // Fast path: standard unpadded base64 without URL-safe chars or embedded whitespace.
                if !trimmed
                    .bytes()
                    .any(|b| matches!(b, b'-' | b'_' | b'=') || b.is_ascii_whitespace())
                {
                    return base64::engine::general_purpose::STANDARD_NO_PAD
                        .decode(trimmed)
                        .map_err(|e| tr!("host.crypto.base64", reason = e));
                }
                let cleaned: String = text
                    .trim()
                    .chars()
                    .map(|c| match c {
                        '-' => '+',
                        '_' => '/',
                        c => c,
                    })
                    .filter(|c| *c != '=' && !c.is_whitespace())
                    .collect();
                base64::engine::general_purpose::STANDARD_NO_PAD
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
            // Bytes that are not UTF-8 become replacement characters (use hex / base64 to get the bytes as they are)
            Self::Utf8 => String::from_utf8_lossy(bytes).into_owned(),
            Self::Hex => hex::encode(bytes),
            Self::Base64 => base64::engine::general_purpose::STANDARD.encode(bytes),
            Self::Latin1 => bytes.iter().map(|b| char::from(*b)).collect(),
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

/// The arguments of one symmetric operation (with the bytes already decoded).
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

/// Reads the options, decodes the bytes, runs the operation and writes the result back in the output encoding. The defaults: key and iv as utf8; when encrypting the plaintext is utf8 and the ciphertext base64, the reverse when decrypting.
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
        let options = object(options, what)?;
        let encodings = Encodings::read(
            &options,
            if encrypting {
                ("utf8", "base64")
            } else {
                ("base64", "utf8")
            },
        )?;
        let cipher = opt_str(&options, "cipher")
            .ok_or_else(|| tr!("host.crypto.missing", what = what, field = "cipher"))?
            .to_ascii_lowercase();
        let pad = match opt_str(&options, "padding").as_deref() {
            None => Pad::Pkcs7,
            Some(s) if s.eq_ignore_ascii_case("pkcs7") || s.eq_ignore_ascii_case("pkcs5") => {
                Pad::Pkcs7
            }
            Some(s) if s.eq_ignore_ascii_case("zero") => Pad::Zero,
            Some(s) if s.eq_ignore_ascii_case("none") => Pad::None,
            Some(other) => return Err(tr!("host.crypto.padding", name = other)),
        };
        let key_text = opt_str(&options, "key")
            .ok_or_else(|| tr!("host.crypto.missing", what = what, field = "key"))?;
        let data_text = opt_str(&options, "data")
            .ok_or_else(|| tr!("host.crypto.missing", what = what, field = "data"))?;
        let job = Job {
            key: encodings.key.decode(&key_text)?,
            iv: match opt_str(&options, "iv") {
                Some(iv) => encodings.iv.decode(&iv)?,
                None => Vec::new(),
            },
            data: encodings.data.decode(&data_text)?,
            cipher,
            pad,
        };
        let output = run_cipher(&job, encrypting)?;
        Ok(encodings.output.encode(&output))
    };
    run().map_err(|e| js_error(ctx, e))
}

/// The encoding of each part: `encoding: { key, iv, data, output }`, the defaults applying to anything omitted.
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
            .and_then(JsValue::into_object)
            .filter(|o| !o.is_array());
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

/// Runs a block mode (ECB / CBC) with padding.
macro_rules! padded {
    ($cipher:expr, $encrypting:expr, $pad:expr, $data:expr) => {{
        let cipher = $cipher;
        match ($encrypting, $pad) {
            (true, Pad::Pkcs7) => Ok(cipher.0.encrypt_padded_vec::<Pkcs7>($data)),
            (true, Pad::Zero) => Ok(cipher.0.encrypt_padded_vec::<ZeroPadding>($data)),
            (true, Pad::None) => Ok(cipher.0.encrypt_padded_vec::<NoPadding>($data)),
            (false, Pad::Pkcs7) => cipher.1.decrypt_padded_vec::<Pkcs7>($data),
            (false, Pad::Zero) => cipher.1.decrypt_padded_vec::<ZeroPadding>($data),
            (false, Pad::None) => cipher.1.decrypt_padded_vec::<NoPadding>($data),
        }
        .map_err(|_| tr!("host.crypto.bad_padding"))
    }};
}

/// ECB: (encryptor, decryptor).
macro_rules! ecb {
    ($block:ty, $key:expr) => {
        (
            ecb::Encryptor::<$block>::new_from_slice($key).map_err(|_| key_error())?,
            ecb::Decryptor::<$block>::new_from_slice($key).map_err(|_| key_error())?,
        )
    };
}

/// CBC: (encryptor, decryptor).
macro_rules! cbc {
    ($block:ty, $key:expr, $iv:expr) => {
        (
            cbc::Encryptor::<$block>::new_from_slices($key, $iv).map_err(|_| iv_error())?,
            cbc::Decryptor::<$block>::new_from_slices($key, $iv).map_err(|_| iv_error())?,
        )
    };
}

fn key_error() -> String {
    tr!("host.crypto.key_length")
}

fn iv_error() -> String {
    tr!("host.crypto.iv_length")
}

fn run_cipher(job: &Job, encrypting: bool) -> Result<Vec<u8>, String> {
    let (key, iv, data) = (job.key.as_slice(), job.iv.as_slice(), job.data.as_slice());
    let aes = || -> Result<u8, String> {
        match key.len() {
            16 => Ok(1),
            24 => Ok(2),
            32 => Ok(3),
            _ => Err(key_error()),
        }
    };
    let tdes = || -> Result<u8, String> {
        match key.len() {
            16 => Ok(2),
            24 => Ok(3),
            _ => Err(key_error()),
        }
    };
    match job.cipher.as_str() {
        "aes-ecb" => match aes()? {
            1 => padded!(ecb!(aes::Aes128, key), encrypting, job.pad, data),
            2 => padded!(ecb!(aes::Aes192, key), encrypting, job.pad, data),
            _ => padded!(ecb!(aes::Aes256, key), encrypting, job.pad, data),
        },
        "aes-cbc" => match aes()? {
            1 => padded!(cbc!(aes::Aes128, key, iv), encrypting, job.pad, data),
            2 => padded!(cbc!(aes::Aes192, key, iv), encrypting, job.pad, data),
            _ => padded!(cbc!(aes::Aes256, key, iv), encrypting, job.pad, data),
        },
        "des-ecb" => padded!(ecb!(des::Des, key), encrypting, job.pad, data),
        "des-cbc" => padded!(cbc!(des::Des, key, iv), encrypting, job.pad, data),
        "3des-ecb" => match tdes()? {
            2 => padded!(ecb!(des::TdesEde2, key), encrypting, job.pad, data),
            _ => padded!(ecb!(des::TdesEde3, key), encrypting, job.pad, data),
        },
        "3des-cbc" => match tdes()? {
            2 => padded!(cbc!(des::TdesEde2, key, iv), encrypting, job.pad, data),
            _ => padded!(cbc!(des::TdesEde3, key, iv), encrypting, job.pad, data),
        },
        // CTR: encryption and decryption are the same operation and there is no padding
        "aes-ctr" => {
            let mut buffer = data.to_vec();
            match aes()? {
                1 => ctr::Ctr128BE::<aes::Aes128>::new_from_slices(key, iv)
                    .map_err(|_| iv_error())?
                    .apply_keystream(&mut buffer),
                2 => ctr::Ctr128BE::<aes::Aes192>::new_from_slices(key, iv)
                    .map_err(|_| iv_error())?
                    .apply_keystream(&mut buffer),
                _ => ctr::Ctr128BE::<aes::Aes256>::new_from_slices(key, iv)
                    .map_err(|_| iv_error())?
                    .apply_keystream(&mut buffer),
            }
            Ok(buffer)
        }
        "aes-gcm" => {
            let nonce = aes_gcm::Nonce::<aes_gcm::aead::consts::U12>::try_from(iv)
                .map_err(|_| tr!("host.crypto.gcm_iv"))?;
            let failed = |_| tr!("host.crypto.bad_tag");
            match aes()? {
                1 => {
                    let gcm = aes_gcm::Aes128Gcm::new_from_slice(key).map_err(|_| key_error())?;
                    if encrypting {
                        gcm.encrypt(&nonce, data)
                            .map_err(|_| tr!("host.crypto.encrypt"))
                    } else {
                        gcm.decrypt(&nonce, data).map_err(failed)
                    }
                }
                2 => {
                    let gcm =
                        aes_gcm::AesGcm::<aes::Aes192, aes_gcm::aead::consts::U12>::new_from_slice(
                            key,
                        )
                        .map_err(|_| key_error())?;
                    if encrypting {
                        gcm.encrypt(&nonce, data)
                            .map_err(|_| tr!("host.crypto.encrypt"))
                    } else {
                        gcm.decrypt(&nonce, data).map_err(failed)
                    }
                }
                _ => {
                    let gcm = aes_gcm::Aes256Gcm::new_from_slice(key).map_err(|_| key_error())?;
                    if encrypting {
                        gcm.encrypt(&nonce, data)
                            .map_err(|_| tr!("host.crypto.encrypt"))
                    } else {
                        gcm.decrypt(&nonce, data).map_err(failed)
                    }
                }
            }
        }
        other => Err(tr!("host.crypto.algorithm", name = other)),
    }
}

// ---------- RSA ----------
//
// Public key encryption only (a login page encrypting a password): c = m^e mod n with PKCS#1 v1.5 or OAEP padding (RFC 8017).
// A public key operation has nothing to keep secret, so a general big integer library is enough; the key is read with RustCrypto's spki / pkcs1.

/// `crypto.rsaEncrypt({ publicKey, data, padding?, encoding? })`: the public key is PEM (`BEGIN PUBLIC KEY` or `BEGIN RSA PUBLIC KEY`)
/// or just the Base64 key body (as login pages often give it). Padding: `pkcs1` (the default, which is what JSEncrypt uses), `oaep-sha1` and `oaep-sha256`.
fn rsa_encrypt<'js>(ctx: Ctx<'js>, options: JsValue<'js>) -> rquickjs::Result<String> {
    let run = || -> Result<String, String> {
        let options = object(options, "crypto.rsaEncrypt")?;
        let encodings = Encodings::read(&options, ("utf8", "base64"))?;
        let pub_key = opt_str(&options, "publicKey").ok_or_else(|| {
            tr!(
                "host.crypto.missing",
                what = "crypto.rsaEncrypt",
                field = "publicKey"
            )
        })?;
        let key = public_key(&pub_key)?;
        let data_text = opt_str(&options, "data").ok_or_else(|| {
            tr!(
                "host.crypto.missing",
                what = "crypto.rsaEncrypt",
                field = "data"
            )
        })?;
        let data = encodings.data.decode(&data_text)?;
        let padded = match opt_str(&options, "padding").as_deref() {
            None => pkcs1_pad(&data, key.size)?,
            Some(s) if s.eq_ignore_ascii_case("pkcs1") => pkcs1_pad(&data, key.size)?,
            Some(s) if s.eq_ignore_ascii_case("oaep-sha1") => oaep_pad(&data, key.size, "sha1")?,
            Some(s) if s.eq_ignore_ascii_case("oaep-sha256") => {
                oaep_pad(&data, key.size, "sha256")?
            }
            Some(other) => {
                return Err(tr!("host.crypto.rsa_padding", name = other));
            }
        };
        Ok(encodings.output.encode(&key.apply(&padded)))
    };
    run().map_err(|e| js_error(&ctx, e))
}

/// The longest modulus accepted (bits). Real keys have 1024 to 4096, and the work grows with the cube of the length: measured on the desktop, a
/// 16384 bit modulus and exponent take 1.2 seconds and 32768 bits 9.5, out of reach of the call's interrupt and deadline.
const MAX_KEY_BITS: u64 = 8192;

/// An RSA public key.
#[derive(Debug, PartialEq, Eq)]
struct RsaKey {
    n: BigUint,
    e: BigUint,
    /// The modulus length in bytes (k).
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
        // RSA needs it below the modulus; a longer one would also multiply the work
        if e >= n {
            return Err(tr!("host.crypto.exponent"));
        }
        Ok(Self { n, e, size })
    }

    /// m^e mod n, zero padded on the left to k bytes.
    fn apply(&self, message: &[u8]) -> Vec<u8> {
        let c = BigUint::from_bytes_be(message)
            .modpow(&self.e, &self.n)
            .to_bytes_be();
        let mut out = vec![0u8; self.size - c.len()];
        out.extend_from_slice(&c);
        out
    }
}

/// Reads a public key: PEM (SPKI or PKCS#1) or just the Base64 key body; line breaks do not matter (login pages often write PEM on one line or drop the header and footer).
fn public_key(text: &str) -> Result<RsaKey, String> {
    // "-----BEGIN X-----body-----END X-----" is split by "-----": the even pieces are content and the odd ones are labels
    let body: String = text.split("-----").step_by(2).collect();
    let der = Encoding::Base64
        .decode(&body)
        .map_err(|e| tr!("host.crypto.key", reason = e))?;
    // The SPKI wrapper holds a PKCS#1 RsaPublicKey; without a wrapper that is the key itself
    let inner = match spki::SubjectPublicKeyInfoRef::from_der(&der) {
        Ok(info) => {
            const RSA_ENCRYPTION: &str = "1.2.840.113549.1.1.1";
            if info.algorithm.oid.to_string() != RSA_ENCRYPTION {
                return Err(tr!("host.crypto.not_rsa"));
            }
            info.subject_public_key.raw_bytes().to_vec()
        }
        Err(_) => der.clone(),
    };
    let key = pkcs1::RsaPublicKey::<UintRef<'_>>::from_der(&inner)
        .map_err(|e| tr!("host.crypto.key", reason = e))?;
    RsaKey::new(key.modulus.as_bytes(), key.public_exponent.as_bytes())
}

/// Random bytes.
fn random(len: usize) -> Result<Vec<u8>, String> {
    let mut bytes = vec![0u8; len];
    getrandom::fill(&mut bytes).map_err(|e| tr!("host.crypto.random", reason = e))?;
    Ok(bytes)
}

/// The PKCS#1 v1.5 encryption padding: 00 02 PS (nonzero random bytes, at least 8) 00 M.
fn pkcs1_pad(message: &[u8], k: usize) -> Result<Vec<u8>, String> {
    if message.len() + 11 > k {
        return Err(tr!("host.crypto.rsa_too_long", max = k - 11));
    }
    let mut ps = random(k - message.len() - 3)?;
    for byte in &mut ps {
        // A zero byte is replaced by a nonzero random one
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

/// A digest function.
type Digest<'a> = &'a dyn Fn(&[u8]) -> Result<Vec<u8>, String>;

/// The OAEP encryption padding (an empty label, MGF1 using the same digest).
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

/// MGF1: H(seed ‖ counter) concatenated until `len` bytes are taken.
fn mgf1(seed: &[u8], len: usize, digest: Digest<'_>) -> Result<Vec<u8>, String> {
    let mut out = Vec::with_capacity(len);
    let mut counter: u32 = 0;
    while out.len() < len {
        let mut block = seed.to_vec();
        block.extend_from_slice(&counter.to_be_bytes());
        out.extend_from_slice(&digest(&block)?);
        counter += 1;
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
        if !(n.is_finite() && n >= 1.0 && n <= MAX_RANDOM as f64) {
            return Err(tr!("host.crypto.random_size", max = MAX_RANDOM));
        }
        let mut bytes = vec![0u8; n as usize];
        getrandom::fill(&mut bytes).map_err(|e| tr!("host.crypto.random", reason = e))?;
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

fn object<'js>(value: JsValue<'js>, what: &str) -> Result<Object<'js>, String> {
    value
        .into_object()
        .filter(|o| !o.is_array())
        .ok_or_else(|| tr!("host.crypto.object", what = what))
}

fn opt_str(obj: &Object<'_>, key: &str) -> Option<String> {
    let val: JsValue<'_> = obj.get(key).ok()?;
    let s = val.into_string()?;
    s.to_cstring().ok().map(|c| c.as_str().to_owned())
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
        for e in [
            Encoding::Utf8,
            Encoding::Hex,
            Encoding::Base64,
            Encoding::Latin1,
        ] {
            let bytes = "播放".as_bytes();
            if e != Encoding::Utf8 {
                assert_eq!(e.decode(&e.encode(bytes)).unwrap(), bytes);
            }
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
        // The example from the cbc docs: a 16-byte key and iv 0x24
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
        let e =
            run_cipher(&job("aes-cbc", &[1; 15], &[0; 16], b"x", Pad::Pkcs7), true).unwrap_err();
        assert!(e.contains("密钥长度不对"), "{e}");
        let e = run_cipher(&job("aes-cbc", &[1; 16], &[0; 8], b"x", Pad::Pkcs7), true).unwrap_err();
        assert!(e.contains("iv 长度不对"), "{e}");
        let e =
            run_cipher(&job("aes-gcm", &[1; 16], &[0; 16], b"x", Pad::Pkcs7), true).unwrap_err();
        assert!(e.contains("12 字节"), "{e}");
        let e = run_cipher(
            &job("aes-cbc", &[1; 16], &[0; 16], &[7; 16], Pad::Pkcs7),
            false,
        )
        .unwrap_err();
        assert!(e.contains("填充不对"), "{e}");
        let sealed =
            run_cipher(&job("aes-gcm", &[1; 16], &[0; 12], b"x", Pad::Pkcs7), true).unwrap();
        let e = run_cipher(
            &job("aes-gcm", &[2; 16], &[0; 12], &sealed, Pad::Pkcs7),
            false,
        )
        .unwrap_err();
        assert!(e.contains("认证标签"), "{e}");
        assert!(
            run_cipher(&job("rc4", &[1; 16], &[], b"x", Pad::Pkcs7), true)
                .unwrap_err()
                .contains("不认识的算法")
        );
        // No padding: the length must be a multiple of the block size
        assert!(run_cipher(&job("aes-ecb", &[1; 16], &[], &[0; 16], Pad::None), true).is_ok());
    }

    /// A 1024-bit test key generated by openssl genrsa.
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

    /// Decrypts the padded message with the private exponent (tests only: to verify encryption and padding).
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
        // Written on one line with only the key body
        assert_eq!(public_key(&SPKI.replace('\n', "")).unwrap(), key);
        let body: String = SPKI.lines().filter(|l| !l.starts_with("-----")).collect();
        assert_eq!(public_key(&body).unwrap(), key);
        assert!(public_key("abc").is_err());
    }

    #[test]
    fn oversized_keys_and_exponents_are_refused() {
        let e = [1, 0, 1];
        assert!(
            RsaKey::new(&[0xff; 1024], &e).is_ok(),
            "8192 bits is the limit"
        );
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
        assert!(zero >= 10, "PS 至少 8 个非零字节");
        assert_eq!(&em[zero + 1..], b"password");
        // Different every time (random padding)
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
            // Unwrapped as RFC 8017 does it: 00 ‖ maskedSeed ‖ maskedDB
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
