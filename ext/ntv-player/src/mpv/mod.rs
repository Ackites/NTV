//! Unified LGPL `libmpv` playback engine for NTV.
//!
//! Domain logic (`subtitle`, `tracks`, `errors`, `state`, and `ntv://` URI parsing) is platform-independent
//! and unit-tested on the host; Android-specific `dlopen` FFI (`ffi`), custom stream bridging (`stream`),
//! and the event-loop controller (`engine`) compile under `cfg(target_os = "android")`.

#[cfg(target_os = "android")]
pub(crate) mod engine;
pub(crate) mod errors;
#[cfg(target_os = "android")]
pub(crate) mod ffi;
pub(crate) mod state;
#[cfg(target_os = "android")]
pub(crate) mod stream;
pub(crate) mod subtitle;
pub(crate) mod tracks;

/// Extracts the positive integer stream ID from a custom `ntv://<id>[/<hint>]` URI.
pub(crate) fn parse_stream_id(uri: &str) -> Option<i64> {
    let rest = uri
        .strip_prefix("ntv://")
        .or_else(|| uri.strip_prefix("NTV://"))?;
    let host = rest.split(['/', '?', '#']).next()?;
    let id = host.parse::<i64>().ok()?;
    (id > 0).then_some(id)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn parses_custom_ntv_stream_ids() {
        assert_eq!(parse_stream_id("ntv://1/movie.mkv"), Some(1));
        assert_eq!(parse_stream_id("ntv://42"), Some(42));
        assert_eq!(parse_stream_id("NTV://99/disc?x=1"), Some(99));
        assert_eq!(parse_stream_id("ntv://0/bad.mkv"), None);
        assert_eq!(parse_stream_id("ntv://-5/bad.mkv"), None);
        assert_eq!(parse_stream_id("https://example.com/a.mkv"), None);
    }
}
