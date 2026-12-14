//! Unified LGPL `libmpv` playback engine for NTV.
//!
//! All core modules (`engine`, `host`, `ffi`, `state`, `subtitle`, `tracks`, `errors`, and `ntv://`
//! URI parsing + OpenSubtitles hashing in `stream`) are platform-neutral and compile/unit-test on
//! every target. Platform adapters implement [`host::PlayerHost`] (Android JNI in `crate::android::host`,
//! Windows desktop DirectComposition in `crate::windows::host`).

pub(crate) mod engine;
pub(crate) mod errors;
pub(crate) mod ffi;
pub(crate) mod host;
pub(crate) mod state;
pub(crate) mod stream;
pub(crate) mod subtitle;
pub(crate) mod tracks;

/// Extracts the positive integer stream ID from a custom `ntv://<id>[/<hint>]` URI.
#[cfg_attr(not(target_os = "android"), allow(dead_code))]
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
