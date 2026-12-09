//! NTV's SMB client: plugins list directories in a share (ntv-native's host capability `smb.list`) while the player, downloads and the casting relay read files by position
//! (ntv-player handing them to Java's `SmbDataSource` over JNI). Both crates share the pool here and only one copy is linked into the app.
//!
//! The protocol comes from the pure Rust [smb2](https://crates.io/crates/smb2) crate (SMB 2/3, signing and encryption, its own NTLM; no SMB1),
//! running on the smol runtime (not tokio's). The `smb` crate is not used: the sspi it depends on pins a series of pre-release crypto libraries
//! that conflict with the release versions nsh's bundled QuickJS standard library needs, so the app does not link.
//! The address form is `smb://host[:port]/share/path` ([`SmbAddress`]) and credentials never go into it ([`Credentials`]).

mod address;
mod client;
mod credentials;
mod error;
mod i18n;
mod reader;
mod sync;

pub use address::SmbAddress;
pub use client::{Entry, MAX_ENTRIES, list, list_async};
pub use credentials::Credentials;
pub use error::{Kind, SmbError};
pub use reader::SmbFile;

#[cfg(test)]
mod bench;
#[cfg(test)]
mod live_tests;
