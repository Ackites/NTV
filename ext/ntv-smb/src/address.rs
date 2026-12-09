//! `smb://` addresses: `smb://host[:port]/share/path`. The path was percent-encoded by the URL rules (Chinese, spaces) and is decoded here.
//!
//! An address may not carry an account (as in `smb://user@host/share`): the address ends up in playback history, download records and logs,
//! so the credentials go into an episode's `Authorization: Basic` header ([`crate::Credentials`]).

use std::borrow::Cow;

use url::Url;

use crate::{SmbError, i18n::tr};

/// A parsed `smb://` address.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct SmbAddress {
    /// The host name or IP (lowercase, IPv6 in brackets) without the port: a plugin's `@hosts` is checked against it.
    host: String,
    /// The host, or `host:port` when a port is given (which the smb crate accepts as it is).
    server: String,
    /// The share name.
    share: String,
    /// The path inside the share (decoded) with the levels separated by `/` (smb2's form); an empty string for the share's root.
    path: String,
}

impl SmbAddress {
    /// Whether the address is an `smb://` one (only the scheme is looked at, nothing else is validated).
    pub fn is_smb(url: &str) -> bool {
        url.trim()
            .get(..6)
            .is_some_and(|scheme| scheme.eq_ignore_ascii_case("smb://"))
    }

    pub fn parse(url: &str) -> Result<Self, SmbError> {
        let invalid =
            |why: String| SmbError::Address(tr!("smb.address.invalid", why = why, url = url));
        if !Self::is_smb(url) {
            return Err(invalid(tr!("smb.address.not_smb")));
        }
        let parsed = Url::parse(url.trim()).map_err(|_| invalid(tr!("smb.address.malformed")))?;
        if !parsed.username().is_empty() || parsed.password().is_some() {
            return Err(invalid(tr!("smb.address.credentials")));
        }
        // smb is not a "special scheme" in the URL standard, so the host keeps its case: host names are case insensitive, so it is lowercased (the pool identifies connections by it)
        let host = parsed
            .host_str()
            .filter(|h| !h.is_empty())
            .ok_or_else(|| invalid(tr!("smb.address.no_host")))?
            .to_ascii_lowercase();
        let server = match parsed.port() {
            Some(port) => format!("{host}:{port}"),
            None => host.clone(),
        };
        let mut share: Option<String> = None;
        let mut path = String::new();
        for raw in parsed.path_segments().into_iter().flatten() {
            if raw.is_empty() {
                continue;
            }
            let segment =
                percent_decode(raw).ok_or_else(|| invalid(tr!("smb.address.not_utf8")))?;
            // Checked after decoding: an encoded `/` or `\` (`a%2F..%2Fb`) would split the segment again on the server
            // and hide a `..` from the name check
            if segment.contains(['\\', '/']) || segment == ".." || segment == "." {
                return Err(invalid(tr!("smb.address.bad_name")));
            }
            if share.is_none() {
                share = Some(segment.into_owned());
            } else {
                if !path.is_empty() {
                    path.push('/');
                }
                path.push_str(&segment);
            }
        }
        let share = share.ok_or_else(|| invalid(tr!("smb.address.no_share")))?;
        Ok(Self {
            host,
            server,
            share,
            path,
        })
    }

    pub fn host(&self) -> &str {
        &self.host
    }

    pub fn server(&self) -> &str {
        &self.server
    }

    pub fn share(&self) -> &str {
        &self.share
    }

    pub fn path(&self) -> &str {
        &self.path
    }
}

/// Percent decoding (`%E5%BD%B1` → "影"); `None` when the result is not UTF-8. A `+` in a path is not a space and is kept.
fn percent_decode(text: &str) -> Option<Cow<'_, str>> {
    let bytes = text.as_bytes();
    let Some(first) = bytes.iter().position(|&b| b == b'%') else {
        return Some(Cow::Borrowed(text));
    };
    let mut out = Vec::with_capacity(bytes.len());
    out.extend_from_slice(&bytes[..first]);
    let mut i = first;
    while i < bytes.len() {
        let hex = |b: u8| match b {
            b'0'..=b'9' => Some(b - b'0'),
            b'a'..=b'f' => Some(b - b'a' + 10),
            b'A'..=b'F' => Some(b - b'A' + 10),
            _ => None,
        };
        if bytes[i] == b'%'
            && i + 2 < bytes.len()
            && let (Some(hi), Some(lo)) = (hex(bytes[i + 1]), hex(bytes[i + 2]))
        {
            out.push((hi << 4) | lo);
            i += 3;
        } else {
            out.push(bytes[i]);
            i += 1;
        }
    }
    String::from_utf8(out).ok().map(Cow::Owned)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn parses_host_port_share_and_decoded_path() {
        let a = SmbAddress::parse(
            "SMB://NAS.local:4450/影视/电影/%E8%82%96%E7%94%B3%E5%85%8B 1994.mkv",
        )
        .unwrap();
        assert_eq!((a.host(), a.server()), ("nas.local", "nas.local:4450"));
        assert_eq!(a.share(), "影视");
        assert_eq!(a.path(), "电影/肖申克 1994.mkv");
        // The share's root: a trailing slash does not count
        let root = SmbAddress::parse("smb://192.168.1.10/media/").unwrap();
        assert_eq!(
            (root.server(), root.share(), root.path()),
            ("192.168.1.10", "media", "")
        );
        // + is not a space; a % not followed by hexadecimal digits is kept as it is
        let odd = SmbAddress::parse("smb://h/s/a+b%zz.mkv").unwrap();
        assert_eq!(odd.path(), "a+b%zz.mkv");
        // The URL standard resolves `..` (also written `%2E%2E`) while parsing, so it never reaches the server
        let dotted = SmbAddress::parse("smb://h/s/%2E%2E/x/a.mkv").unwrap();
        assert_eq!((dotted.share(), dotted.path()), ("x", "a.mkv"));
    }

    #[test]
    fn rejected_addresses() {
        for url in [
            "http://h/s",
            "smb://",
            "smb://h",
            "smb://h/",
            "smb://u:p@h/s/a.mkv",
            "smb://u@h/s",
            "smb://h/s/%5C..%5Cx",
            "smb://h/s/a%2F..%2Fb.mkv",
            "smb://h/s/%2F..%2F..%2Fx",
            "smb://h/s/%FF",
        ] {
            assert!(SmbAddress::parse(url).is_err(), "{url}");
        }
        assert!(SmbAddress::is_smb(" Smb://h/s"));
        assert!(!SmbAddress::is_smb("smb:/h"));
    }
}
