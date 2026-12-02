//! The connection pool and its operations: listing directories (a plugin's `smb.list`, library scans) and opening files for positional reads (the player, downloads, the casting relay).
//!
//! - One [`SmbClient`] per "server + account" (one TCP connection, one session; see [`pool_key`]), together with the shares connected ([`Tree`]), shared by the whole app:
//!   the player's several reader threads and plugin listings all reuse that connection without signing in again;
//! - Listing and opening need the client exclusively (those smb2 methods take `&mut`), so they happen under the lock; the [`FileReader`] an open yields does not borrow the client,
//!   so reading holds no lock and several readers read on the same session at once (smb2 routes responses by message id);
//! - On a dropped connection smb2 reconnects by itself (`auto_reconnect`, replaying only reads, listings and other harmless repeats); when that still fails and the error is of the dropped or timed out kind
//!   ([`SmbError::retryable`]) the client is dropped and one new connection is tried; a login failure, a missing file and the like are not retried;
//! - smb2 is asynchronous and uses the smol runtime (its own reactor thread moves the data), so `futures::executor::block_on` waits for the result here:
//!   every function blocks, so the caller puts it on its own thread (a plugin on a separate thread, the player on ExoPlayer's loading thread).

use std::{
    collections::HashMap,
    sync::{Arc, Mutex},
    time::Duration,
};

use futures::executor::block_on;
use smb2::{ClientConfig, FileReader, SmbClient, Tree};

use crate::{Credentials, SmbAddress, SmbError};

/// The connection timeout.
const TIMEOUT: Duration = Duration::from_secs(15);
/// SMB's default port.
const PORT: u16 = 445;
/// At most this many entries per directory: a directory of tens of thousands of files is rare and the rest would go unused.
pub const MAX_ENTRIES: usize = 10_000;

/// One entry in a directory.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Entry {
    pub name: String,
    pub dir: bool,
    /// The file size (bytes); 0 for a directory.
    pub size: u64,
}

/// The connection of one server and account: the client plus the shares connected (keyed by the lowercased share name).
struct Session {
    client: SmbClient,
    trees: HashMap<String, Tree>,
}

/// Server, user name (lowercased: case insensitive on Windows and Samba) and password. Never printed.
type PoolKey = (String, String, String);
type Pooled = Arc<Mutex<Session>>;
type Pool = Mutex<HashMap<PoolKey, Pooled>>;

fn pool() -> &'static Pool {
    static POOL: std::sync::OnceLock<Pool> = std::sync::OnceLock::new();
    POOL.get_or_init(Pool::default)
}

/// The password is part of the key so a session is only reused by a caller that could sign in by itself. Keyed by the user
/// name alone, any caller naming that user with any password (another plugin whose `@hosts` covers the server, an instance
/// with a wrong password) would list and read the share over a session someone else signed in.
fn pool_key(address: &SmbAddress, credentials: &Credentials) -> PoolKey {
    (
        address.server().to_owned(),
        credentials.user.to_lowercase(),
        credentials.password.clone(),
    )
}

/// The address to connect to: 445 is added when no port is given (smb2 wants `host:port`).
fn socket_address(address: &SmbAddress) -> String {
    if address.server() == address.host() {
        format!("{}:{PORT}", address.host())
    } else {
        address.server().to_owned()
    }
}

/// The connection of this server and account: the pooled one when there is one, otherwise connect (sign in) and put it in.
fn session(address: &SmbAddress, credentials: &Credentials) -> Result<Pooled, SmbError> {
    let key = pool_key(address, credentials);
    if let Some(found) = pool().lock().unwrap_or_else(|e| e.into_inner()).get(&key) {
        return Ok(found.clone());
    }
    let config = ClientConfig {
        addr: socket_address(address),
        timeout: TIMEOUT,
        username: credentials.user.clone(),
        password: credentials.password.clone(),
        auto_reconnect: true,
        // Video does not compress, so the attempt is skipped
        compression: false,
        ..Default::default()
    };
    let client = block_on(SmbClient::connect(config))?;
    let fresh = Arc::new(Mutex::new(Session {
        client,
        trees: HashMap::new(),
    }));
    // Another thread connected at the same time: the one put in first is used and this one is dropped
    let mut pool = pool().lock().unwrap_or_else(|e| e.into_inner());
    Ok(pool.entry(key).or_insert(fresh).clone())
}

/// Drops a broken connection (only this one: another thread may have put in a new one already).
fn evict(address: &SmbAddress, credentials: &Credentials, broken: &Pooled) {
    let mut pool = pool().lock().unwrap_or_else(|e| e.into_inner());
    let key = pool_key(address, credentials);
    if pool.get(&key).is_some_and(|p| Arc::ptr_eq(p, broken)) {
        pool.remove(&key);
    }
}

impl Session {
    /// Connects the share (on first use) and returns its key in `trees`.
    fn connect(&mut self, share: &str) -> Result<String, SmbError> {
        let key = share.to_lowercase();
        if !self.trees.contains_key(&key) {
            let tree = block_on(self.client.connect_share(share))?;
            self.trees.insert(key.clone(), tree);
        }
        Ok(key)
    }
}

/// Does one thing on the connected session (holding this connection's lock); on a drop or a timeout one new connection is tried.
fn with_session<T>(
    address: &SmbAddress,
    credentials: &Credentials,
    work: impl Fn(&mut Session) -> Result<T, SmbError>,
) -> Result<T, SmbError> {
    let attempt = || {
        let pooled = session(address, credentials)?;
        let result = work(&mut pooled.lock().unwrap_or_else(|e| e.into_inner()));
        if result.as_ref().is_err_and(SmbError::retryable) {
            evict(address, credentials, &pooled);
        }
        result
    };
    match attempt() {
        Err(e) if e.retryable() => {
            log::info!("ntv.smb: {} 连接出错，重连一次：{e}", address.server());
            attempt()
        }
        other => other,
    }
}

/// Lists a directory (without `.` and `..`), sorted by name.
pub fn list(address: &SmbAddress, credentials: &Credentials) -> Result<Vec<Entry>, SmbError> {
    with_session(address, credentials, |session| {
        let path = address.path();
        let key = session.connect(address.share())?;
        // list_directory needs `&mut` on the client and on the tree: the two fields are borrowed separately
        let tree = session.trees.get_mut(&key).expect("刚连上");
        let mut entries: Vec<Entry> = block_on(session.client.list_directory(tree, path))?
            .into_iter()
            .filter(|e| e.name != "." && e.name != "..")
            .take(MAX_ENTRIES)
            .map(|e| Entry {
                size: if e.is_directory { 0 } else { e.size },
                dir: e.is_directory,
                name: e.name,
            })
            .collect();
        entries.sort_by(|a, b| a.name.cmp(&b.name));
        Ok(entries)
    })
}

/// An open file: positional reads, possibly from several threads at once. Dropping it closes the handle on the server through smb2.
pub struct SmbFile {
    reader: FileReader,
}

impl SmbFile {
    /// Opens the file the address points at (read only).
    pub fn open(address: &SmbAddress, credentials: &Credentials) -> Result<Self, SmbError> {
        if address.path().is_empty() {
            return Err(SmbError::WrongKind("这个地址是共享，不是文件"));
        }
        with_session(address, credentials, |session| {
            let key = session.connect(address.share())?;
            let tree = &session.trees[&key];
            let reader = block_on(session.client.open_file_reader(tree, address.path()))?;
            Ok(Self { reader })
        })
    }

    /// The file length (bytes).
    pub fn len(&self) -> u64 {
        self.reader.size()
    }

    pub fn is_empty(&self) -> bool {
        self.len() == 0
    }

    /// Reads `buf` from `position` (smb2 splitting it into requests of the size the server allows) up to the end of the file, returning the bytes read.
    pub fn read_at(&self, buf: &mut [u8], position: u64) -> Result<usize, SmbError> {
        let data = block_on(self.reader.read_at(position, buf.len() as u64))?;
        let n = data.len().min(buf.len());
        buf[..n].copy_from_slice(&data[..n]);
        Ok(n)
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn 连接池按密码分开_用户名不分大小写() {
        let nas = SmbAddress::parse("smb://nas.local/影视").unwrap();
        let right = Credentials::new("Admin", "p");
        assert_eq!(
            pool_key(&nas, &right),
            pool_key(&nas, &Credentials::new("admin", "p"))
        );
        // Same user, another password: a separate connection that has to sign in by itself
        assert_ne!(
            pool_key(&nas, &right),
            pool_key(&nas, &Credentials::new("admin", "x"))
        );
        assert_ne!(
            pool_key(&nas, &right),
            pool_key(&nas, &Credentials::guest())
        );
        let other = SmbAddress::parse("smb://nas.local:4450/影视").unwrap();
        assert_ne!(pool_key(&nas, &right), pool_key(&other, &right));
    }
}
