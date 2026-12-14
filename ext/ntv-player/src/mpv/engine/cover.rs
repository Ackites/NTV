//! Asynchronous active-frame cover capture (`screenshot-to-file`) delegated to `PlayerHost` finalization.

use std::{
    fs,
    sync::{Arc, atomic::Ordering},
    thread,
};

use serde_json::json;

use super::shared::{Shared, emit_to_host};
use crate::mpv::ffi::MPV_ERROR_SUCCESS;
#[cfg(test)]
use crate::mpv::host::PlayerHost;

/// Validates inputs and spawns a background thread that captures the active video frame via
/// `screenshot-to-file <tmp_path> video`, persists it via [`PlayerHost::finalize_captured_cover`],
/// and emits a `coverCaptured` event (`{ key, ok, error? }`).
pub(super) fn start_capture(shared: &Arc<Shared>, key: &str, tmp_path: &str) {
    let clean_key = match crate::covers::sanitize_key(key) {
        Ok(k) => k.to_owned(),
        Err(err) => {
            emit_cover_captured(shared, key, false, Some(&err));
            return;
        }
    };
    if tmp_path.is_empty() {
        emit_cover_captured(
            shared,
            &clean_key,
            false,
            Some("Missing temporary capture path"),
        );
        return;
    }
    if shared.shutting_down.load(Ordering::Acquire) {
        return;
    }
    let has_video_output = shared.host.has_video_output();
    let can_capture = {
        let st = shared.state.lock().unwrap_or_else(|e| e.into_inner());
        st.has_media && st.load_reported
    };
    if !has_video_output || !can_capture {
        emit_cover_captured(shared, &clean_key, false, Some("No active video frame"));
        return;
    }

    let worker_shared = Arc::clone(shared);
    let tmp = tmp_path.to_owned();
    if let Err(err) = thread::Builder::new()
        .name("ntv-cover-capture".to_owned())
        .spawn(move || run_capture_cover(worker_shared, clean_key, tmp))
    {
        log::warn!("ntv.player: failed to spawn cover capture thread: {err}");
        let _ = fs::remove_file(tmp_path);
        emit_cover_captured(shared, key, false, Some("Failed to start cover capture"));
    }
}

fn run_capture_cover(shared: Arc<Shared>, key: String, tmp_path: String) {
    let rc = {
        let Some(_guard) = shared.try_enter_mpv_call() else {
            let _ = fs::remove_file(&tmp_path);
            return;
        };
        shared
            .api
            .command_sync_args(shared.handle.0, &["screenshot-to-file", &tmp_path, "video"])
    };

    if rc != MPV_ERROR_SUCCESS {
        let _ = fs::remove_file(&tmp_path);
        let msg = shared.api.error_text(rc);
        log::warn!("ntv.player: screenshot-to-file failed for {key}: {msg}");
        emit_cover_captured(&shared, &key, false, Some(&msg));
        return;
    }

    match shared.host.finalize_captured_cover(&tmp_path, &key) {
        Ok(()) => emit_cover_captured(&shared, &key, true, None),
        Err(err) => {
            let _ = fs::remove_file(&tmp_path);
            log::warn!("ntv.player: finalizing captured cover failed for {key}: {err}");
            emit_cover_captured(&shared, &key, false, Some(&err));
        }
    }
}

fn emit_cover_captured(shared: &Arc<Shared>, key: &str, ok: bool, error: Option<&str>) {
    let payload = build_cover_captured_payload(key, ok, error);
    emit_to_host(shared, "coverCaptured", &payload);
}

fn build_cover_captured_payload(key: &str, ok: bool, error: Option<&str>) -> String {
    match error {
        Some(msg) if !ok => json!({ "key": key, "ok": false, "error": msg }).to_string(),
        _ => json!({ "key": key, "ok": ok }).to_string(),
    }
}

/// Helper used by tests to emit a formatted `coverCaptured` event directly to a host.
#[cfg(test)]
fn emit_cover_result_to_host(host: &dyn PlayerHost, key: &str, ok: bool, error: Option<&str>) {
    host.emit_event(
        "coverCaptured",
        &build_cover_captured_payload(key, ok, error),
    );
}

#[cfg(test)]
mod tests {
    use std::sync::Mutex;

    use super::*;

    struct RecordingHost {
        events: Mutex<Vec<(String, String)>>,
    }

    impl PlayerHost for RecordingHost {
        fn initial_options(&self) -> Vec<(&'static str, String)> {
            Vec::new()
        }

        fn auto_hwdec(&self) -> &'static str {
            "no"
        }

        fn has_video_output(&self) -> bool {
            false
        }

        fn emit_event(&self, name: &str, json: &str) {
            self.events
                .lock()
                .unwrap()
                .push((name.to_owned(), json.to_owned()));
        }

        fn emit_progress(&self, _current_time: f64, _duration: f64) {}

        fn fetch_subtitle(
            &self,
            _stream_id: i64,
            _url: &str,
            _headers_json: &str,
            _isolate_headers: bool,
            _max_bytes: i32,
        ) -> Result<(Option<String>, Vec<u8>), String> {
            Err("unused".to_owned())
        }

        fn finalize_captured_cover(&self, _tmp_path: &str, _key: &str) -> Result<(), String> {
            Ok(())
        }
    }

    #[test]
    fn cover_captured_payload_omits_error_on_success_and_includes_on_failure() {
        let host = RecordingHost {
            events: Mutex::new(Vec::new()),
        };
        emit_cover_result_to_host(&host, "poster_1", true, Some("ignored"));
        emit_cover_result_to_host(&host, "poster_1", false, Some("No active video frame"));

        let recorded = host.events.lock().unwrap();
        assert_eq!(recorded.len(), 2);
        assert_eq!(recorded[0].0, "coverCaptured");
        let ok_val: serde_json::Value = serde_json::from_str(&recorded[0].1).unwrap();
        assert_eq!(ok_val, json!({ "key": "poster_1", "ok": true }));

        let err_val: serde_json::Value = serde_json::from_str(&recorded[1].1).unwrap();
        assert_eq!(
            err_val,
            json!({ "key": "poster_1", "ok": false, "error": "No active video frame" })
        );
    }
}
