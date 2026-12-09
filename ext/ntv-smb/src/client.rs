//! The connection pool and its operations: listing directories (a plugin's `smb.list`, library scans) and opening files for positional reads (the player, downloads, the casting relay).
//!
//! - One [`Session`] per "server + account" (one TCP connection, one authenticated session; see [`pool_key`]), together with connected shares (`Arc<Tree>`), shared across the whole app;
//! - Directory listings and file opens run **lock-free** in parallel over cheap `Connection::clone()` + `Arc<Tree>` handles (`Tree::open_directory_reader`, `Tree::open_file_reader`),
//!   falling back to the async-locked `&mut SmbClient` only on initial share connection or DFS referrals (`STATUS_PATH_NOT_COVERED`);
//! - Directory enumeration streams batches via [`DirectoryReader`] and closes the handle immediately once [`MAX_ENTRIES`] entries are collected;
//! - On a dropped connection or invalidated tree handle after `auto_reconnect`, stale share/session entries are evicted and retried once;
//! - A refused sign-in is remembered for [`LOGIN_COOLDOWN`] per server, user name and password and answered without going online (with single-flight login deduplication so concurrent calls never trigger Windows account lockout).

use std::{
    borrow::Cow,
    collections::HashMap,
    future::Future,
    pin::Pin,
    sync::{Arc, Mutex},
    task::{Context, Poll, Waker},
    time::{Duration, Instant},
};

use futures::executor::block_on;
use smb2::{
    ClientConfig, DirectoryReader, ErrorKind, FileReader, SmbClient, Tree, client::Connection,
};

use crate::{Credentials, SmbAddress, SmbError, sync::AsyncMutex};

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

/// Share lookup state inside a session: deduplicates concurrent `connect_share` calls on the same share.
enum ShareState {
    Connecting(Vec<Waker>),
    Ready(Arc<Tree>),
}

/// The connection of one server and account: a lock-free `Connection` clone, connected shares, and
/// an async-locked `SmbClient` reserved for initial `connect_share` and DFS referral fallbacks.
struct Session {
    conn: Connection,
    client: AsyncMutex<SmbClient>,
    trees: Mutex<HashMap<String, ShareState>>,
}

/// Server, user name (lowercased: case insensitive on Windows and Samba) and password. Never printed.
type PoolKey = (String, String, String);
type Pool = Mutex<HashMap<PoolKey, Arc<Account>>>;

/// How long a refused sign-in stands: no new attempt with the same server, user name and password until then.
/// Windows 11 locks an account after 10 failed sign-ins within 10 minutes by default, and a source with a wrong
/// password would otherwise try again on every search and every playback.
const LOGIN_COOLDOWN: Duration = Duration::from_secs(10 * 60);

/// One server and account in the pool. Concurrent callers share one single-flight sign-in without
/// blocking any executor thread across network awaits.
#[derive(Default)]
struct Account {
    state: Mutex<State>,
}

#[derive(Default)]
enum State {
    /// Not signed in: never yet, or the connection broke.
    #[default]
    Idle,
    /// One caller is signing in right now; concurrent callers wait here and wake when it finishes.
    Connecting(Vec<Waker>),
    Ready(Arc<Session>),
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

/// The password is part of the key so a session is only reused by a caller that could sign in by itself.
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

/// Returns a lowercased share key without allocating when `share` is already lowercase ASCII.
fn share_key(share: &str) -> Cow<'_, str> {
    if share
        .bytes()
        .all(|b| b.is_ascii() && !b.is_ascii_uppercase())
    {
        Cow::Borrowed(share)
    } else {
        Cow::Owned(share.to_lowercase())
    }
}

/// Cancel-safe guard ensuring an in-flight login resets `State::Connecting` back to `State::Idle`
/// and wakes parked waiters if the connecting future is dropped mid-handshake.
struct ConnectGuard<'a> {
    account: &'a Account,
    armed: bool,
}

impl<'a> ConnectGuard<'a> {
    fn disarm(&mut self) {
        self.armed = false;
    }
}

impl Drop for ConnectGuard<'_> {
    fn drop(&mut self) {
        if !self.armed {
            return;
        }
        let waiters = {
            let mut st = self.account.state.lock().unwrap_or_else(|e| e.into_inner());
            if let State::Connecting(w) = std::mem::replace(&mut *st, State::Idle) {
                w
            } else {
                Vec::new()
            }
        };
        for w in waiters {
            w.wake();
        }
    }
}

/// Waits while `account.state` is `State::Connecting`, returning once the state transitions.
struct WaitAccount<'a>(&'a Account);

impl Future for WaitAccount<'_> {
    type Output = ();

    fn poll(self: Pin<&mut Self>, cx: &mut Context<'_>) -> Poll<()> {
        let mut st = self.0.state.lock().unwrap_or_else(|e| e.into_inner());
        match &mut *st {
            State::Connecting(waiters) => {
                if !waiters.iter().any(|w| w.will_wake(cx.waker())) {
                    waiters.push(cx.waker().clone());
                }
                Poll::Pending
            }
            _ => Poll::Ready(()),
        }
    }
}

/// The connection of this server and account: returns the pooled session immediately when ready,
/// or performs one single-flight async sign-in.
async fn session(
    address: &SmbAddress,
    credentials: &Credentials,
) -> Result<Arc<Session>, SmbError> {
    let account = account(address, credentials);
    loop {
        let should_connect = {
            let mut state = account.state.lock().unwrap_or_else(|e| e.into_inner());
            match &*state {
                State::Ready(pooled) => return Ok(pooled.clone()),
                s if s.refused() => return Err(SmbError::Login),
                State::Connecting(_) => false,
                State::Idle | State::Refused(_) => {
                    *state = State::Connecting(Vec::new());
                    true
                }
            }
        };
        if !should_connect {
            WaitAccount(&account).await;
            continue;
        }

        let mut guard = ConnectGuard {
            account: &account,
            armed: true,
        };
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
        let connected = SmbClient::connect(config).await.map_err(SmbError::from);
        let (result, waiters) = {
            let mut state = account.state.lock().unwrap_or_else(|e| e.into_inner());
            guard.disarm();
            let prev = match connected {
                Ok(client) => {
                    let conn = client.connection().clone();
                    let pooled = Arc::new(Session {
                        conn,
                        client: AsyncMutex::new(client),
                        trees: Mutex::new(HashMap::new()),
                    });
                    let res = Ok(pooled.clone());
                    let old = std::mem::replace(&mut *state, State::Ready(pooled));
                    (res, old)
                }
                Err(e) => {
                    let next = if e == SmbError::Login {
                        log::info!(
                            "ntv.smb: {} refused the login of user {}; this password is not tried again for {} minutes",
                            address.server(),
                            credentials.user,
                            LOGIN_COOLDOWN.as_secs() / 60
                        );
                        State::Refused(Instant::now())
                    } else {
                        State::Idle
                    };
                    let old = std::mem::replace(&mut *state, next);
                    (Err(e), old)
                }
            };
            let waiters = match prev.1 {
                State::Connecting(w) => w,
                _ => Vec::new(),
            };
            (prev.0, waiters)
        };
        for w in waiters {
            w.wake();
        }
        return result;
    }
}

/// Drops a broken connection (only this one: another caller may have signed in again already).
fn evict(address: &SmbAddress, credentials: &Credentials, broken: &Arc<Session>) {
    let account = account(address, credentials);
    let mut state = account.state.lock().unwrap_or_else(|e| e.into_inner());
    if matches!(&*state, State::Ready(p) if Arc::ptr_eq(p, broken)) {
        *state = State::Idle;
    }
}

/// Cancel-safe guard cleaning up a pending `ShareState::Connecting` slot on drop.
struct ShareGuard<'a> {
    session: &'a Session,
    key: String,
    armed: bool,
}

impl Drop for ShareGuard<'_> {
    fn drop(&mut self) {
        if !self.armed {
            return;
        }
        let waiters = {
            let mut trees = self.session.trees.lock().unwrap_or_else(|e| e.into_inner());
            if let Some(ShareState::Connecting(w)) = trees.remove(&self.key) {
                w
            } else {
                Vec::new()
            }
        };
        for w in waiters {
            w.wake();
        }
    }
}

struct WaitShare<'a> {
    session: &'a Session,
    key: &'a str,
}

impl Future for WaitShare<'_> {
    type Output = ();

    fn poll(self: Pin<&mut Self>, cx: &mut Context<'_>) -> Poll<()> {
        let mut trees = self.session.trees.lock().unwrap_or_else(|e| e.into_inner());
        match trees.get_mut(self.key) {
            Some(ShareState::Connecting(waiters)) => {
                if !waiters.iter().any(|w| w.will_wake(cx.waker())) {
                    waiters.push(cx.waker().clone());
                }
                Poll::Pending
            }
            _ => Poll::Ready(()),
        }
    }
}

impl Session {
    /// Returns the cached `Arc<Tree>` for `share` without locking the SMB client on hits, or
    /// performs one single-flight `connect_share` on first use.
    async fn tree(&self, share: &str) -> Result<Arc<Tree>, SmbError> {
        let key = share_key(share);
        loop {
            let should_connect = {
                let mut trees = self.trees.lock().unwrap_or_else(|e| e.into_inner());
                match trees.get(key.as_ref()) {
                    Some(ShareState::Ready(tree)) => return Ok(tree.clone()),
                    Some(ShareState::Connecting(_)) => false,
                    None => {
                        trees.insert(key.clone().into_owned(), ShareState::Connecting(Vec::new()));
                        true
                    }
                }
            };
            if !should_connect {
                WaitShare {
                    session: self,
                    key: key.as_ref(),
                }
                .await;
                continue;
            }

            let key_owned = key.clone().into_owned();
            let mut guard = ShareGuard {
                session: self,
                key: key_owned.clone(),
                armed: true,
            };
            let connected = {
                let mut client = self.client.lock().await;
                client.connect_share(share).await.map_err(SmbError::from)
            };
            let (result, waiters) = {
                let mut trees = self.trees.lock().unwrap_or_else(|e| e.into_inner());
                guard.armed = false;
                match connected {
                    Ok(tree) => {
                        let tree = Arc::new(tree);
                        let old = trees.insert(key_owned, ShareState::Ready(tree.clone()));
                        let w = match old {
                            Some(ShareState::Connecting(w)) => w,
                            _ => Vec::new(),
                        };
                        (Ok(tree), w)
                    }
                    Err(e) => {
                        let old = trees.remove(&key_owned);
                        let w = match old {
                            Some(ShareState::Connecting(w)) => w,
                            _ => Vec::new(),
                        };
                        (Err(e), w)
                    }
                }
            };
            for w in waiters {
                w.wake();
            }
            return result;
        }
    }

    /// Evicts a cached `Tree` if it is still the exact instance `stale` (e.g. after `auto_reconnect`
    /// invalidated handles from the previous session).
    fn evict_tree(&self, share: &str, stale: &Arc<Tree>) {
        let key = share_key(share);
        let mut trees = self.trees.lock().unwrap_or_else(|e| e.into_inner());
        if matches!(trees.get(key.as_ref()), Some(ShareState::Ready(t)) if Arc::ptr_eq(t, stale)) {
            trees.remove(key.as_ref());
        }
    }
}

/// Runs an async operation on a pooled session; retries once on a retryable network drop/timeout.
async fn with_session_async<T, F, Fut>(
    address: &SmbAddress,
    credentials: &Credentials,
    work: F,
) -> Result<T, SmbError>
where
    F: Fn(Arc<Session>) -> Fut,
    Fut: Future<Output = Result<T, SmbError>>,
{
    let attempt = || async {
        let pooled = session(address, credentials).await?;
        let result = work(pooled.clone()).await;
        if result.as_ref().is_err_and(SmbError::retryable) {
            evict(address, credentials, &pooled);
        }
        result
    };
    match attempt().await {
        Err(e) if e.retryable() => {
            log::info!(
                "ntv.smb: {} connection failed, reconnecting once: {e}",
                address.server()
            );
            attempt().await
        }
        other => other,
    }
}

/// Opens a [`DirectoryReader`] lock-free on `tree` + `conn`, falling back to `&mut SmbClient` on
/// DFS referrals (`STATUS_PATH_NOT_COVERED`) and reconnecting the share once on `HandleInvalidated`.
async fn open_directory_reader(
    session: &Session,
    share: &str,
    path: &str,
) -> Result<DirectoryReader, SmbError> {
    let mut tree = session.tree(share).await?;
    for attempt in 0..2 {
        match tree.open_directory_reader(session.conn.clone(), path).await {
            Ok(reader) => return Ok(reader),
            Err(e) if e.kind() == ErrorKind::DfsReferral => {
                let mut client = session.client.lock().await;
                let mut tree_copy = (*tree).clone();
                return client
                    .open_directory_reader(&mut tree_copy, path)
                    .await
                    .map_err(SmbError::from);
            }
            Err(smb2::Error::HandleInvalidated { .. }) if attempt == 0 => {
                session.evict_tree(share, &tree);
                tree = session.tree(share).await?;
            }
            Err(e) => return Err(SmbError::from(e)),
        }
    }
    unreachable!("loop returns on second attempt")
}

/// Opens a [`FileReader`] lock-free on `Arc<Tree>` + `conn`, returning the reader and negotiated
/// `MaxReadSize`. Falls back to `&mut SmbClient` only on DFS referrals.
pub(crate) async fn open_file_reader_async(
    address: &SmbAddress,
    credentials: &Credentials,
) -> Result<(FileReader, u32), SmbError> {
    with_session_async(address, credentials, |pooled| async move {
        let share = address.share();
        let path = address.path();
        let mut tree = pooled.tree(share).await?;
        for attempt in 0..2 {
            match tree.open_file_reader(pooled.conn.clone(), path).await {
                Ok(reader) => {
                    let max_read = pooled
                        .conn
                        .params()
                        .map(|p| p.max_read_size)
                        .unwrap_or(65_536);
                    return Ok((reader, max_read));
                }
                Err(e) if e.kind() == ErrorKind::DfsReferral => {
                    let mut client = pooled.client.lock().await;
                    let reader = client
                        .open_file_reader(&tree, path)
                        .await
                        .map_err(SmbError::from)?;
                    let max_read = client.params().map(|p| p.max_read_size).unwrap_or(65_536);
                    return Ok((reader, max_read));
                }
                Err(smb2::Error::HandleInvalidated { .. }) if attempt == 0 => {
                    pooled.evict_tree(share, &tree);
                    tree = pooled.tree(share).await?;
                }
                Err(e) => return Err(SmbError::from(e)),
            }
        }
        unreachable!("loop returns on second attempt")
    })
    .await
}

/// Lists a directory asynchronously (without `.` and `..`), sorted by name, stopping as soon as
/// [`MAX_ENTRIES`] entries are collected.
pub async fn list_async(
    address: &SmbAddress,
    credentials: &Credentials,
) -> Result<Vec<Entry>, SmbError> {
    with_session_async(address, credentials, |pooled| async move {
        let mut reader = open_directory_reader(&pooled, address.share(), address.path()).await?;
        let mut entries = Vec::new();
        let mut hit_cap = false;
        while let Some(batch) = reader.next_batch().await.map_err(SmbError::from)? {
            for e in batch {
                if e.name == "." || e.name == ".." {
                    continue;
                }
                entries.push(Entry {
                    size: if e.is_directory { 0 } else { e.size },
                    dir: e.is_directory,
                    name: e.name,
                });
                if entries.len() >= MAX_ENTRIES {
                    hit_cap = true;
                    break;
                }
            }
            if hit_cap {
                break;
            }
        }
        if hit_cap {
            // Close the directory handle early instead of fetching remaining server batches.
            let _ = reader.close().await;
        }
        entries.sort_by(|a, b| a.name.cmp(&b.name));
        Ok(entries)
    })
    .await
}

/// Lists a directory synchronously (without `.` and `..`), sorted by name.
pub fn list(address: &SmbAddress, credentials: &Credentials) -> Result<Vec<Entry>, SmbError> {
    block_on(list_async(address, credentials))
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::SmbFile;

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
