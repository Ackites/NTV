//! Maps `libmpv` error codes and Java stream/proxy diagnostics into NTV's `VideoPlayerEvents["error"]` contract.
//!
//! Emits the exact error code names recognized by `lib/playback-error.ts` (`ERROR_CODE_IO_*`,
//! `ERROR_CODE_PARSING_*`, `ERROR_CODE_DECODING_*`, `ERROR_CODE_AUDIO_TRACK_*`, `ERR_PLAYER_UNAVAILABLE`),
//! along with optional HTTP `status` and user-facing `reason` (e.g. SMB or disc errors).

use serde_json::{Map, Value};

/// Subset of `mpv_error` constants needed for cross-platform error classification.
pub(crate) const MPV_ERROR_LOADING_FAILED: i32 = -13;
pub(crate) const MPV_ERROR_AO_INIT_FAILED: i32 = -14;
pub(crate) const MPV_ERROR_VO_INIT_FAILED: i32 = -15;
pub(crate) const MPV_ERROR_NOTHING_TO_PLAY: i32 = -16;
pub(crate) const MPV_ERROR_UNKNOWN_FORMAT: i32 = -17;
pub(crate) const MPV_ERROR_UNSUPPORTED: i32 = -18;

/// Builds a normalized playback error payload from an optional bridge/proxy JSON diagnostic and a `libmpv` error code.
///
/// Bridge diagnostics (from `StreamBridge` or `LocalMediaProxy`) take precedence when present because they preserve
/// exact HTTP status codes, SMB reasons, and disc reasons before FFmpeg turns them into generic `MPV_ERROR_LOADING_FAILED`.
pub(crate) fn build_error_payload(
    bridge_error_json: Option<&str>,
    mpv_error: i32,
    mpv_message: &str,
    last_log_error: Option<&str>,
) -> Value {
    if let Some(raw) = bridge_error_json
        && let Ok(Value::Object(mut obj)) = serde_json::from_str::<Value>(raw)
    {
        if !obj.contains_key("message") {
            obj.insert("message".to_owned(), Value::String(mpv_message.to_owned()));
        }
        return Value::Object(obj);
    }

    let mut obj = Map::new();
    let detail = last_log_error
        .filter(|s| !s.trim().is_empty())
        .unwrap_or(mpv_message);
    obj.insert("message".to_owned(), Value::String(detail.to_owned()));

    let (code, status) = classify_mpv_error(mpv_error, last_log_error);
    obj.insert("code".to_owned(), Value::String(code.to_owned()));
    if let Some(status) = status {
        obj.insert("status".to_owned(), Value::from(status));
    }
    Value::Object(obj)
}

/// Maps a `libmpv` error integer and optional last log error line into `(code, http_status)`.
pub(crate) fn classify_mpv_error(
    mpv_error: i32,
    log_line: Option<&str>,
) -> (&'static str, Option<u16>) {
    if let Some(line) = log_line {
        if let Some(status) = extract_http_status(line) {
            return ("ERROR_CODE_IO_BAD_HTTP_STATUS", Some(status));
        }
        let lower = line.to_ascii_lowercase();
        if lower.contains("timed out") || lower.contains("timeout") {
            return ("ERROR_CODE_IO_NETWORK_CONNECTION_TIMEOUT", None);
        }
        if lower.contains("failed to resolve")
            || lower.contains("connection refused")
            || lower.contains("network is unreachable")
            || lower.contains("could not connect")
        {
            return ("ERROR_CODE_IO_NETWORK_CONNECTION_FAILED", None);
        }
        if lower.contains("no such file") || lower.contains("not found") {
            return ("ERROR_CODE_IO_FILE_NOT_FOUND", None);
        }
        if lower.contains("permission denied") {
            return ("ERROR_CODE_IO_NO_PERMISSION", None);
        }
    }

    let code = match mpv_error {
        MPV_ERROR_UNKNOWN_FORMAT | MPV_ERROR_NOTHING_TO_PLAY => {
            "ERROR_CODE_PARSING_CONTAINER_UNSUPPORTED"
        }
        MPV_ERROR_UNSUPPORTED => "ERROR_CODE_DECODING_FORMAT_UNSUPPORTED",
        MPV_ERROR_AO_INIT_FAILED => "ERROR_CODE_AUDIO_TRACK_INIT_FAILED",
        MPV_ERROR_VO_INIT_FAILED => "ERROR_CODE_DECODING_FAILED",
        MPV_ERROR_LOADING_FAILED => "ERROR_CODE_IO_NETWORK_CONNECTION_FAILED",
        _ => "ERROR_CODE_IO_UNSPECIFIED",
    };
    (code, None)
}

/// Extracts an HTTP 4xx/5xx status code from FFmpeg/mpv log lines such as `HTTP error 403 Forbidden`.
fn extract_http_status(line: &str) -> Option<u16> {
    let lower = line.to_ascii_lowercase();
    for marker in ["http error ", "server returned "] {
        if let Some(idx) = lower.find(marker) {
            let rest = &line[idx + marker.len()..];
            let digits: String = rest.chars().take_while(|c| c.is_ascii_digit()).collect();
            if let Ok(code) = digits.parse::<u16>()
                && (400..=599).contains(&code)
            {
                return Some(code);
            }
        }
    }
    None
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn bridge_error_preserves_status_and_reason() {
        let json = r#"{"code":"ERROR_CODE_IO_BAD_HTTP_STATUS","status":403,"message":"HTTP 403"}"#;
        let out = build_error_payload(Some(json), MPV_ERROR_LOADING_FAILED, "loading failed", None);
        assert_eq!(out["code"], "ERROR_CODE_IO_BAD_HTTP_STATUS");
        assert_eq!(out["status"], 403);
        assert_eq!(out["message"], "HTTP 403");
    }

    #[test]
    fn extracts_http_status_from_ffmpeg_log() {
        let out = build_error_payload(
            None,
            MPV_ERROR_LOADING_FAILED,
            "loading failed",
            Some("ffmpeg: https: HTTP error 404 Not Found"),
        );
        assert_eq!(out["code"], "ERROR_CODE_IO_BAD_HTTP_STATUS");
        assert_eq!(out["status"], 404);
    }

    #[test]
    fn maps_mpv_error_codes() {
        assert_eq!(
            classify_mpv_error(MPV_ERROR_UNKNOWN_FORMAT, None),
            ("ERROR_CODE_PARSING_CONTAINER_UNSUPPORTED", None)
        );
        assert_eq!(
            classify_mpv_error(MPV_ERROR_AO_INIT_FAILED, None),
            ("ERROR_CODE_AUDIO_TRACK_INIT_FAILED", None)
        );
        assert_eq!(
            classify_mpv_error(MPV_ERROR_LOADING_FAILED, Some("Connection timed out")),
            ("ERROR_CODE_IO_NETWORK_CONNECTION_TIMEOUT", None)
        );
    }
}
