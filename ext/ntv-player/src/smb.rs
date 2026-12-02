//! The player reading files in an SMB share: Java's `SmbDataSource` opens, reads by position and closes over JNI ([`crate::android`]).
//! Open files are recorded here by handle (an increasing integer); a read holds the lock only while taking the file out, so several files (playback, downloads, the casting relay) can be read at once.
//! The connection pool, signing in and reconnecting are in ntv-smb.

use std::{
    collections::HashMap,
    sync::{
        Arc, Mutex,
        atomic::{AtomicI64, Ordering},
    },
};

use crate::i18n::tr;
use ntv_smb::{Credentials, SmbAddress, SmbError, SmbFile};

fn files() -> &'static Mutex<HashMap<i64, Arc<SmbFile>>> {
    static FILES: std::sync::OnceLock<Mutex<HashMap<i64, Arc<SmbFile>>>> =
        std::sync::OnceLock::new();
    FILES.get_or_init(Mutex::default)
}

static NEXT: AtomicI64 = AtomicI64::new(1);

/// Opens `url` (`authorization` being the episode's `Authorization` header, a guest without it) and returns the handle and the file length.
pub fn open(url: &str, authorization: Option<&str>) -> Result<(i64, u64), SmbError> {
    let address = SmbAddress::parse(url)?;
    let credentials = match authorization.filter(|a| !a.trim().is_empty()) {
        Some(value) => Credentials::from_authorization(value)?,
        None => Credentials::guest(),
    };
    let file = SmbFile::open(&address, &credentials)?;
    let length = file.len();
    let handle = NEXT.fetch_add(1, Ordering::Relaxed);
    files()
        .lock()
        .unwrap_or_else(|e| e.into_inner())
        .insert(handle, Arc::new(file));
    Ok((handle, length))
}

/// Reads into `buf` from `position`, giving 0 at the end of the file.
pub fn read(handle: i64, position: u64, buf: &mut [u8]) -> Result<usize, SmbError> {
    let file = files()
        .lock()
        .unwrap_or_else(|e| e.into_inner())
        .get(&handle)
        .cloned()
        .ok_or_else(|| SmbError::Other(tr!("smb.file_closed")))?;
    file.read_at(buf, position)
}

/// Closes (the handle on the server is released when the last reader lets go); an already closed or unknown one is ignored.
pub fn close(handle: i64) {
    files()
        .lock()
        .unwrap_or_else(|e| e.into_inner())
        .remove(&handle);
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn bad_url_and_closed_handle_fail_offline() {
        assert!(matches!(
            open("smb://u:p@nas/s/a.mkv", None),
            Err(SmbError::Address(_))
        ));
        assert!(matches!(
            open("smb://nas/s/a.mkv", Some("Bearer x")),
            Err(SmbError::Address(_))
        ));
        let mut buf = [0; 4];
        assert!(read(-1, 0, &mut buf).is_err());
        close(-1);
    }
}
