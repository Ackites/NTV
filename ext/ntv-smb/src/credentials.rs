//! The account for signing in to an SMB share. A plugin writes `headers: { Authorization: "Basic " + base64(user:password) }` on an episode (as with WebDAV)
//! and the player, downloads and the casting relay take it from the headers; a plugin listing (`smb.list`) passes the user name and password directly.
//! Without credentials it signs in as a guest (user "guest" with an empty password), since home NAS boxes often allow guest access.

use base64::Engine;

use crate::SmbError;

/// An account. `Debug` never prints the password.
#[derive(Clone, PartialEq, Eq)]
pub struct Credentials {
    pub user: String,
    pub password: String,
}

impl std::fmt::Debug for Credentials {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("Credentials")
            .field("user", &self.user)
            .finish_non_exhaustive()
    }
}

/// The guest user name.
const GUEST: &str = "guest";

impl Credentials {
    pub fn new(user: &str, password: &str) -> Self {
        let user = user.trim();
        if user.is_empty() {
            return Self::guest();
        }
        Self {
            user: user.to_owned(),
            password: password.to_owned(),
        }
    }

    pub fn guest() -> Self {
        Self {
            user: GUEST.to_owned(),
            password: String::new(),
        }
    }

    /// Takes it from the headers (names are case insensitive): an `Authorization: Basic ...` is used, without one it is a guest; a malformed one is an error.
    pub fn from_headers<'a>(
        headers: impl IntoIterator<Item = (&'a str, &'a str)>,
    ) -> Result<Self, SmbError> {
        let value = headers
            .into_iter()
            .find(|(name, _)| name.trim().eq_ignore_ascii_case("authorization"))
            .map(|(_, value)| value);
        match value {
            Some(value) => Self::from_authorization(value),
            None => Ok(Self::guest()),
        }
    }

    /// `Basic base64(user:password)`.
    pub fn from_authorization(value: &str) -> Result<Self, SmbError> {
        let invalid = || SmbError::Address("Authorization 请求头应为 Basic 用户名:密码".to_owned());
        let (scheme, token) = value.trim().split_once(' ').ok_or_else(invalid)?;
        if !scheme.eq_ignore_ascii_case("basic") {
            return Err(invalid());
        }
        let bytes = base64::engine::general_purpose::STANDARD
            .decode(token.trim())
            .map_err(|_| invalid())?;
        let text = String::from_utf8(bytes).map_err(|_| invalid())?;
        let (user, password) = text.split_once(':').ok_or_else(invalid)?;
        Ok(Self::new(user, password))
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn from_headers_defaults_to_guest() {
        // zhangsan:p:w (a password may hold a colon)
        let token = base64::engine::general_purpose::STANDARD.encode("张三:p:w");
        let c = Credentials::from_headers([
            ("Referer", "x"),
            (" authorization ", format!("basic {token}").as_str()),
        ])
        .unwrap();
        assert_eq!((c.user.as_str(), c.password.as_str()), ("张三", "p:w"));
        assert_eq!(Credentials::from_headers([]).unwrap(), Credentials::guest());
        // An empty user name counts as a guest
        let empty = base64::engine::general_purpose::STANDARD.encode(":x");
        assert_eq!(
            Credentials::from_authorization(&format!("Basic {empty}")).unwrap(),
            Credentials::guest()
        );
        for bad in ["Bearer abc", "Basic", "Basic !!!", "Basic dXNlcg=="] {
            assert!(Credentials::from_authorization(bad).is_err(), "{bad}");
        }
        // The debug output carries no password
        assert!(!format!("{c:?}").contains("p:w"));
    }
}
