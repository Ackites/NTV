//! The connection pool and its operations: listing directories (a plugin's `smb.list`, library scans) and opening files for positional reads (the player, downloads, the casting relay).
//!
//! - One [`SmbClient`] per "server + account" (one TCP connection, one session; see [`pool_key`]), together with the shares connected ([`Tree`]), shared by the whole app:
//!   the player's several reader threads and plugin listings all reuse that connection without signing in again;
//! - Listing and opening need the client exclusively (those smb2 methods take `&mut`), so they happen under the lock; the [`FileReader`] an open yields does not borrow the client,
//!   so reading holds no lock and several readers read on the same session at once (smb2 routes responses by message id);
//! - On a dropped connection smb2 reconnects by itself (`auto_reconnect`, replaying only reads, listings and other harmless repeats); when that still fails and the error is of the dropped or timed out kind
//!   ([`SmbError::retryable`]) the client is dropped and one new connection is tried; a login failure, a missing file and the like are not retried;
//! - A refused sign-in is remembered for [`LOGIN_COOLDOWN`] per server, user name and password and answered without going online, so a
//!   source with a wrong password does not lock the account (Windows locks it after 10 failures in 10 minutes by default);
//! - smb2 is asynchronous and uses the smol runtime (its own reactor thread moves the data), so `futures::executor::block_on` waits for the result here:
//!   every function blocks, so the caller puts it on its own thread (a plugin on a separate thread, the player on ExoPlayer's loading thread).

use std::{
    collections::HashMap,
    sync::{Arc, Mutex},
    time::{Duration, Instant},
};

use futures::executor::block_on;
use smb2::{ClientConfig, FileReader, SmbClient, Tree};

use crate::{Credentials, Kind, SmbAddress, SmbError};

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
type Pool = Mutex<HashMap<PoolKey, Arc<Account>>>;

/// How long a refused sign-in stands: no new attempt with the same server, user name and password until then.
/// Windows 11 locks an account after 10 failed sign-ins within 10 minutes by default, and a source with a wrong
/// password would otherwise try again on every search and every playback.
const LOGIN_COOLDOWN: Duration = Duration::from_secs(10 * 60);

/// One server and account in the pool. Signing in happens under `state`'s lock, so concurrent callers (a search runs
/// several keywords at once) wait for one sign-in instead of each trying: with a wrong password every try counts
/// towards the lockout.
#[derive(Default)]
struct Account {
    state: Mutex<State>,
}

#[derive(Default)]
enum State {
    /// Not signed in: never yet, or the connection broke.
    #[default]
    Idle,
    Ready(Pooled),
    /// The server refused this user name and password at this time.
    Refused(Instant),
}

impl State {
    /// Whether a refusal still stands.
    fn refused(&self) -> bool {
        matches!(self, Self::Refused(at) if at.elapsed() < LOGIN_COOLDOWN)
    }
}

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

/// This server and account's entry (created on first use). The pool's lock is only held while looking it up.
fn account(address: &SmbAddress, credentials: &Credentials) -> Arc<Account> {
    pool()
        .lock()
        .unwrap_or_else(|e| e.into_inner())
        .entry(pool_key(address, credentials))
        .or_default()
        .clone()
}

/// The address to connect to: 445 is added when no port is given (smb2 wants `host:port`).
fn socket_address(address: &SmbAddress) -> String {
    if address.server() == address.host() {
        format!("{}:{PORT}", address.host())
    } else {
        address.server().to_owned()
    }
}

/// The connection of this server and account: the pooled one when there is one, otherwise sign in and keep it.
/// A refusal is remembered for [`LOGIN_COOLDOWN`] and answered without going online.
fn session(address: &SmbAddress, credentials: &Credentials) -> Result<Pooled, SmbError> {
    let account = account(address, credentials);
    let mut state = account.state.lock().unwrap_or_else(|e| e.into_inner());
    if let State::Ready(pooled) = &*state {
        return Ok(pooled.clone());
    }
    if state.refused() {
        return Err(SmbError::Login);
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
    match block_on(SmbClient::connect(config)).map_err(SmbError::from) {
        Ok(client) => {
            let pooled = Arc::new(Mutex::new(Session {
                client,
                trees: HashMap::new(),
            }));
            *state = State::Ready(pooled.clone());
            Ok(pooled)
        }
        Err(e) => {
            if e == SmbError::Login {
                log::info!(
                    "ntv.smb: {} refused the login of user {}; this password is not tried again for {} minutes",
                    address.server(),
                    credentials.user,
                    LOGIN_COOLDOWN.as_secs() / 60
                );
                *state = State::Refused(Instant::now());
            }
            Err(e)
        }
    }
}

/// Drops a broken connection (only this one: another caller may have signed in again already).
fn evict(address: &SmbAddress, credentials: &Credentials, broken: &Pooled) {
    let account = account(address, credentials);
    let mut state = account.state.lock().unwrap_or_else(|e| e.into_inner());
    if matches!(&*state, State::Ready(p) if Arc::ptr_eq(p, broken)) {
        *state = State::Idle;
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
            log::info!(
                "ntv.smb: {} connection failed, reconnecting once: {e}",
                address.server()
            );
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
        let tree = session.trees.get_mut(&key).expect("just connected");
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
            return Err(SmbError::WrongKind(Kind::Share));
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
    fn pool_key_includes_password_and_ignores_user_name_case() {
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

    #[test]
    fn refused_login_stands_for_the_cooldown() {
        assert!(State::Refused(Instant::now()).refused());
        if let Some(earlier) = Instant::now().checked_sub(LOGIN_COOLDOWN + Duration::from_secs(1)) {
            assert!(!State::Refused(earlier).refused());
        }
        assert!(!State::Idle.refused());
    }

    #[test]
    fn refused_login_fails_without_going_online() {
        // 192.0.2.1 is reserved for documentation (RFC 5737) and never routed: going online would wait for the
        // timeout and fail as a network error, not as a refused login
        let address = SmbAddress::parse("smb://192.0.2.1/s/").unwrap();
        let credentials = Credentials::new("u", "wrong");
        *account(&address, &credentials).state.lock().unwrap() = State::Refused(Instant::now());
        let started = Instant::now();
        assert_eq!(list(&address, &credentials).err(), Some(SmbError::Login));
        assert_eq!(
            SmbFile::open(
                &SmbAddress::parse("smb://192.0.2.1/s/a.mkv").unwrap(),
                &credentials
            )
            .err(),
            Some(SmbError::Login)
        );
        assert!(started.elapsed() < Duration::from_secs(1), "went online");
    }
}
