//! Infrastructure: atomic file I/O, HTTP access, charset decoding, QuickJS runtime, and worker pool.

pub mod atomic_io;
pub mod charset;
#[cfg(any(test, feature = "cli"))]
pub mod cli_net;
pub mod host_limit;
pub mod http;
pub mod script;
pub mod worker;
