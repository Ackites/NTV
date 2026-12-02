//! The failure reasons: the messages are Chinese for the user (a plugin's exception and the player's error message both use them directly).

use std::fmt;

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum SmbError {
    /// The address or the credentials are malformed (known without going online).
    Address(String),
    /// The user name or password is wrong, or this account cannot sign in.
    Login,
    /// Permission denied.
    Denied,
    /// The share, file or directory does not exist.
    NotFound,
    /// The address points at the wrong kind (a directory given for a file, a file for a directory).
    WrongKind(&'static str),
    /// Cannot connect, dropped or timed out: a new connection may help (the pool reconnects once because of it).
    Network(String),
    /// Anything else: an answer that cannot be understood, an unsupported feature and so on.
    Other(String),
}

impl SmbError {
    /// Whether a new connection may help (a drop, a timeout).
    pub fn retryable(&self) -> bool {
        matches!(self, Self::Network(_))
    }
}

impl fmt::Display for SmbError {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        match self {
            Self::Address(why) => write!(f, "{why}"),
            Self::Login => write!(f, "SMB 登录失败：用户名或密码不对"),
            Self::Denied => write!(f, "SMB 没有访问权限"),
            Self::NotFound => write!(f, "SMB 共享里找不到这个文件或目录"),
            Self::WrongKind(what) => write!(f, "{what}"),
            Self::Network(why) => write!(f, "连不上 SMB 服务器：{why}"),
            Self::Other(why) => write!(f, "SMB 出错：{why}"),
        }
    }
}

impl std::error::Error for SmbError {}

/// The NT status codes of a login failure (MS-ERREF 2.3): smb2 files them under AccessDenied or Other, and they are recognized separately here.
const LOGON_FAILURE: u32 = 0xC000_006D;
const ACCOUNT_RESTRICTION: u32 = 0xC000_006E;
const ACCOUNT_DISABLED: u32 = 0xC000_0072;
const PASSWORD_EXPIRED: u32 = 0xC000_0071;

impl From<smb2::Error> for SmbError {
    fn from(e: smb2::Error) -> Self {
        use smb2::ErrorKind as K;
        let status = e.status().map(|s| s.0);
        if matches!(
            status,
            Some(LOGON_FAILURE | ACCOUNT_RESTRICTION | ACCOUNT_DISABLED | PASSWORD_EXPIRED)
        ) || e.kind() == K::GuestSessionRefused
        {
            return Self::Login;
        }
        match e.kind() {
            K::AuthRequired => Self::Login,
            K::AccessDenied => Self::Denied,
            K::NotFound => Self::NotFound,
            K::IsADirectory => Self::WrongKind("这个地址是目录，不是文件"),
            K::NotADirectory => Self::WrongKind("这个地址是文件，不是目录"),
            K::TimedOut => Self::Network("超时".to_owned()),
            // smb2's own text is English (connection refused, host not found, dropped and so on): the user sees a summary while the details go to the log
            K::ConnectionLost | K::SessionExpired => {
                log::info!("ntv.smb: the connection failed or broke: {e}");
                Self::Network("连接失败或中断".to_owned())
            }
            _ if e.is_retryable() => {
                log::info!("ntv.smb: the connection failed or broke: {e}");
                Self::Network("连接失败或中断".to_owned())
            }
            _ => Self::Other(e.to_string()),
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn only_disconnects_and_timeouts_are_retryable() {
        assert!(SmbError::Network("超时".into()).retryable());
        assert!(!SmbError::Login.retryable());
        assert!(!SmbError::NotFound.retryable());
        assert_eq!(
            SmbError::Login.to_string(),
            "SMB 登录失败：用户名或密码不对"
        );
    }
}
