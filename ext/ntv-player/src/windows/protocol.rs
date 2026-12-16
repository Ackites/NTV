//! Pure TSX prop/command decoding and subtitle queue helpers for the Windows player component.
//!
//! Keeps prop normalization and command argument parsing deterministic and unit-tested in sync
//! with `components/VideoPlayer.ts` and `src/android/mod.rs`.

use std::collections::{BTreeMap, HashSet};

use nsh_core::JsonValue;

use crate::media::{MediaSubtitle, PlayMedia};

/// Buffered prop values retained before `MpvEngine` starts on the first non-zero `placed()` layout.
#[derive(Debug, Clone)]
pub(super) struct PendingProps {
    pub(super) media: Option<PlayMedia>,
    pub(super) paused: bool,
    pub(super) rate: f64,
    pub(super) resize_mode: String,
    pub(super) decoder_mode: String,
    pub(super) subtitle_inset_pt: f64,
    pub(super) subtitle_delay: f64,
    pub(super) audio_delay: f64,
    pub(super) quality: String,
    pub(super) subtitle_style_json: String,
    pub(super) track_prefs_json: String,
    pub(super) audio_night_mode: bool,
    pub(super) audio_passthrough_json: String,
    pub(super) volume: f64,
    pub(super) muted: bool,
}

impl Default for PendingProps {
    fn default() -> Self {
        Self {
            media: None,
            paused: false,
            rate: 1.0,
            resize_mode: "fit".to_owned(),
            decoder_mode: "auto".to_owned(),
            subtitle_inset_pt: 0.0,
            subtitle_delay: 0.0,
            audio_delay: 0.0,
            quality: "auto".to_owned(),
            subtitle_style_json: String::new(),
            track_prefs_json: String::new(),
            audio_night_mode: false,
            audio_passthrough_json: String::new(),
            volume: 1.0,
            muted: false,
        }
    }
}

/// Parses the `media` JSON prop into `Some(PlayMedia)` when an object with a non-empty URL is given.
pub(super) fn parse_media_prop(value: Option<&JsonValue>) -> Option<PlayMedia> {
    let obj = value.filter(|v| v.is_object())?;
    let parsed: PlayMedia = serde_json::from_value(obj.clone()).ok()?;
    (!parsed.url.trim().is_empty()).then_some(parsed)
}

/// Encodes an optional JSON object prop (e.g. `subtitleStyle`, `trackPrefs`, `audioPassthrough`)
/// into a JSON string, or an empty string when absent or non-object.
pub(super) fn encode_object_prop(value: Option<&JsonValue>) -> String {
    value
        .filter(|v| v.is_object())
        .map_or_else(String::new, JsonValue::to_string)
}

/// Parses the `quality` prop (`"auto"`, `"highest"`, or positive pixel height).
pub(super) fn parse_quality_prop(value: Option<&JsonValue>) -> String {
    let height = value
        .and_then(JsonValue::as_f64)
        .filter(|h| h.is_finite() && *h > 0.0)
        .map(|h| (h.round() as i64).to_string());
    value
        .and_then(JsonValue::as_str)
        .map(str::to_owned)
        .or(height)
        .unwrap_or_else(|| "auto".to_owned())
}

/// Parses a finite numeric prop with an optional positivity check.
pub(super) fn parse_number_prop(
    value: Option<&JsonValue>,
    default: f64,
    positive_only: bool,
) -> f64 {
    value
        .and_then(JsonValue::as_f64)
        .filter(|v| v.is_finite() && (!positive_only || *v > 0.0))
        .unwrap_or(default)
}

/// Extracts seconds from `ref.command("seek", seconds | [seconds] | { seconds })`.
pub(super) fn parse_seek_arg(args: &JsonValue) -> Option<f64> {
    args.as_f64()
        .or_else(|| args.get(0).and_then(JsonValue::as_f64))
        .or_else(|| args.get("seconds").and_then(JsonValue::as_f64))
        .filter(|s| s.is_finite())
}

/// Extracts `(type, id)` from `ref.command("selectTrack", { type, id } | [{ type, id }])`.
pub(super) fn parse_select_track_arg(args: &JsonValue) -> Option<(String, String)> {
    let payload = args.get(0).unwrap_or(args);
    let obj = payload.as_object()?;
    let kind = obj
        .get("type")
        .and_then(JsonValue::as_str)
        .unwrap_or("audio")
        .to_owned();
    let id = obj
        .get("id")
        .and_then(JsonValue::as_str)
        .unwrap_or("")
        .to_owned();
    Some((kind, id))
}

/// Unwraps the subtitle list payload from `ref.command("addSubtitles", subs | [subs] | { subtitles })`.
pub(super) fn unwrap_subtitle_list_arg(args: &JsonValue) -> &JsonValue {
    if let Some(arr) = args.as_array() {
        if arr.len() == 1 && arr[0].is_array() {
            return &arr[0];
        }
        return args;
    }
    args.get("subtitles").unwrap_or(args)
}

/// Extracts the sanitized target key string from `ref.command("captureCover", { key } | [{ key }] | key)`.
pub(super) fn parse_capture_cover_key(args: &JsonValue) -> &str {
    let payload = args.get(0).unwrap_or(args);
    payload
        .get("key")
        .and_then(JsonValue::as_str)
        .or_else(|| payload.as_str())
        .unwrap_or("")
}

/// Extracts a finite scalar level from `ref.command("volume" | "brightness", level | [level])`.
pub(super) fn parse_level_arg(args: &JsonValue) -> Option<f64> {
    args.as_f64()
        .or_else(|| args.get(0).and_then(JsonValue::as_f64))
        .filter(|v| v.is_finite())
}

/// Extracts a boolean from `ref.command("mute", flag | [flag] | { muted })`.
pub(super) fn parse_bool_arg(args: &JsonValue) -> Option<bool> {
    args.as_bool()
        .or_else(|| args.get(0).and_then(JsonValue::as_bool))
        .or_else(|| args.get("muted").and_then(JsonValue::as_bool))
}

/// Deduplicates and merges runtime-queued external subtitles onto an episode's initial subtitle list.
pub(super) fn merge_subtitles(
    base: &[MediaSubtitle],
    queued: &[MediaSubtitle],
) -> Vec<MediaSubtitle> {
    if queued.is_empty() {
        return base.to_vec();
    }
    let mut out = Vec::with_capacity(base.len() + queued.len());
    let mut seen = HashSet::with_capacity(base.len() + queued.len());
    for sub in base.iter().chain(queued.iter()) {
        let key = sub.url.trim();
        if !key.is_empty() && seen.insert(key.to_owned()) {
            out.push(sub.clone());
        }
    }
    out
}

/// Synchronizes external subtitles pushed via `addSubtitles` before `MpvEngine` starts or while a
/// background `ntv-media-load` probe/gateway open + `MpvEngine::load_media` is still in flight.
#[derive(Debug, Default)]
pub(super) struct SubtitleQueue {
    /// Generation of an in-flight `ntv-media-load` worker (`0` once `load_media` has completed).
    loading_gen: u64,
    pending: Vec<MediaSubtitle>,
}

impl SubtitleQueue {
    /// Marks `generation` as in flight; clears any queued subtitles belonging to a previous episode
    /// when `clear_existing` is true, preserving pre-engine subtitles on initial startup.
    pub(super) fn begin_load(&mut self, generation: u64, clear_existing: bool) {
        if clear_existing {
            self.pending.clear();
        }
        self.loading_gen = generation;
    }

    /// Queues `incoming` when the engine is not ready, no media is active, or a load is in flight.
    ///
    /// Returns `true` when queued (caller must not forward directly) and `false` when the caller
    /// should append directly to the live `MpvEngine`.
    pub(super) fn enqueue_if_needed(
        &mut self,
        engine_ready: bool,
        has_active_media: bool,
        incoming: &[MediaSubtitle],
    ) -> bool {
        if !engine_ready || !has_active_media || self.loading_gen != 0 {
            self.pending = merge_subtitles(&self.pending, incoming);
            true
        } else {
            false
        }
    }

    /// Drains queued subtitles for `generation` right before calling `MpvEngine::load_media`.
    ///
    /// Keeps `loading_gen == generation` so any `addSubtitles` arriving while `load_media` runs
    /// continues queuing until [`Self::finish_load`] drains them. Returns `None` if superseded.
    pub(super) fn take_for_load(&mut self, generation: u64) -> Option<Vec<MediaSubtitle>> {
        if self.loading_gen != generation {
            return None;
        }
        Some(std::mem::take(&mut self.pending))
    }

    /// Completes `generation` after `MpvEngine::load_media` returns, clearing `loading_gen` and
    /// returning any subtitles queued while `load_media` was executing. Returns `None` if superseded.
    pub(super) fn finish_load(&mut self, generation: u64) -> Option<Vec<MediaSubtitle>> {
        if self.loading_gen != generation {
            return None;
        }
        self.loading_gen = 0;
        Some(std::mem::take(&mut self.pending))
    }

    /// Aborts `generation` after a load failure, dropping queued subtitles if still current.
    pub(super) fn abort_load(&mut self, generation: u64) {
        if self.loading_gen == generation {
            self.loading_gen = 0;
            self.pending.clear();
        }
    }

    /// Drains idle pending subtitles (used only if `loading_gen == 0`).
    pub(super) fn take_idle(&mut self) -> Vec<MediaSubtitle> {
        if self.loading_gen != 0 || self.pending.is_empty() {
            return Vec::new();
        }
        std::mem::take(&mut self.pending)
    }

    /// Resets the queue on playback stop or episode change.
    pub(super) fn clear(&mut self) {
        self.loading_gen = 0;
        self.pending.clear();
    }
}

/// Resolves request headers for an external subtitle fetch, matching Android `StreamBridge.fetchSubtitle`:
/// when `isolate_headers` is true OR the subtitle declares its own custom headers, ONLY those own
/// headers are sent so episode credentials (`Cookie`, `Authorization`, `Referer`) never leak to
/// third-party subtitle hosts. Otherwise inherits `episode_headers`.
pub(super) fn resolve_subtitle_headers(
    episode_headers: &BTreeMap<String, String>,
    headers_json: &str,
    isolate_headers: bool,
) -> BTreeMap<String, String> {
    let own_headers = if headers_json.trim().is_empty() {
        BTreeMap::new()
    } else {
        serde_json::from_str::<BTreeMap<String, String>>(headers_json).unwrap_or_default()
    };
    if isolate_headers || !own_headers.is_empty() {
        own_headers
    } else {
        episode_headers.clone()
    }
}

#[cfg(test)]
mod tests {
    use serde_json::json;

    use super::*;
    use crate::media::MediaSubtitleFormat;

    #[test]
    fn parses_media_quality_and_command_arguments() {
        assert!(parse_media_prop(None).is_none());
        assert!(parse_media_prop(Some(&json!(null))).is_none());
        assert!(parse_media_prop(Some(&json!({ "url": "   " }))).is_none());
        let media = parse_media_prop(Some(&json!({
            "url": "https://cdn.example/movie.m3u8",
            "headers": { "Referer": "https://site.example/" }
        })))
        .unwrap();
        assert_eq!(media.url, "https://cdn.example/movie.m3u8");
        assert!(media.is_hls());

        assert_eq!(parse_quality_prop(None), "auto");
        assert_eq!(parse_quality_prop(Some(&json!("highest"))), "highest");
        assert_eq!(parse_quality_prop(Some(&json!(1080))), "1080");
        assert_eq!(parse_quality_prop(Some(&json!(-5))), "auto");

        assert_eq!(parse_seek_arg(&json!(42.5)), Some(42.5));
        assert_eq!(parse_seek_arg(&json!([12.0])), Some(12.0));
        assert_eq!(parse_seek_arg(&json!({ "seconds": 9.25 })), Some(9.25));
        assert_eq!(parse_seek_arg(&json!("bad")), None);

        assert_eq!(
            parse_select_track_arg(&json!([{ "type": "text", "id": "ext:0" }])),
            Some(("text".to_owned(), "ext:0".to_owned()))
        );
        assert_eq!(
            parse_select_track_arg(&json!({ "type": "audio", "id": "a:2" })),
            Some(("audio".to_owned(), "a:2".to_owned()))
        );

        assert_eq!(
            parse_capture_cover_key(&json!([{ "key": "poster_1" }])),
            "poster_1"
        );
        assert_eq!(parse_capture_cover_key(&json!("poster_2")), "poster_2");

        assert_eq!(parse_level_arg(&json!([0.75])), Some(0.75));
        assert_eq!(parse_bool_arg(&json!([true])), Some(true));
        assert_eq!(parse_bool_arg(&json!({ "muted": false })), Some(false));

        assert_eq!(encode_object_prop(None), "");
        assert_eq!(encode_object_prop(Some(&json!(null))), "");
        assert_eq!(encode_object_prop(Some(&json!("bad"))), "");
        let encoded_passthrough = encode_object_prop(Some(&json!({
            "mode": "custom",
            "codecs": ["ac3", "dts"]
        })));
        assert_eq!(
            serde_json::from_str::<JsonValue>(&encoded_passthrough).unwrap(),
            json!({ "mode": "custom", "codecs": ["ac3", "dts"] })
        );
        assert!(PendingProps::default().audio_passthrough_json.is_empty());
    }

    #[test]
    fn merges_subtitles_and_respects_header_isolation() {
        let base = vec![MediaSubtitle {
            url: "https://a.example/1.srt".to_owned(),
            name: Some("EN".to_owned()),
            language: Some("eng".to_owned()),
            format: MediaSubtitleFormat::Srt,
            headers: None,
            isolate_headers: None,
        }];
        let queued = vec![
            MediaSubtitle {
                url: "  https://a.example/1.srt  ".to_owned(),
                name: Some("Dup".to_owned()),
                language: None,
                format: MediaSubtitleFormat::Auto,
                headers: None,
                isolate_headers: Some(true),
            },
            MediaSubtitle {
                url: "https://b.example/2.ass".to_owned(),
                name: Some("ZH".to_owned()),
                language: Some("zho".to_owned()),
                format: MediaSubtitleFormat::Ass,
                headers: None,
                isolate_headers: Some(true),
            },
        ];
        let merged = merge_subtitles(&base, &queued);
        assert_eq!(merged.len(), 2);
        assert_eq!(merged[0].url, "https://a.example/1.srt");
        assert_eq!(merged[1].url, "https://b.example/2.ass");

        let mut ep = BTreeMap::new();
        ep.insert("Authorization".to_owned(), "Bearer ep".to_owned());
        ep.insert("Referer".to_owned(), "https://ep.example/".to_owned());

        // No custom headers + not isolated -> inherits episode headers.
        let inherited = resolve_subtitle_headers(&ep, "", false);
        assert_eq!(
            inherited.get("Authorization").map(String::as_str),
            Some("Bearer ep")
        );
        assert_eq!(
            inherited.get("Referer").map(String::as_str),
            Some("https://ep.example/")
        );

        // Custom subtitle headers -> never leaks episode credentials (matches Android StreamBridge).
        let custom = resolve_subtitle_headers(
            &ep,
            r#"{"X-Sub":"1","Referer":"https://sub.example/"}"#,
            false,
        );
        assert!(!custom.contains_key("Authorization"));
        assert_eq!(
            custom.get("Referer").map(String::as_str),
            Some("https://sub.example/")
        );
        assert_eq!(custom.get("X-Sub").map(String::as_str), Some("1"));

        // Isolated with empty headers -> sends no headers.
        let isolated = resolve_subtitle_headers(&ep, "", true);
        assert!(isolated.is_empty());

        // Isolated with own headers -> sends only own headers.
        let isolated_own = resolve_subtitle_headers(&ep, r#"{"X-Sub":"1"}"#, true);
        assert!(!isolated_own.contains_key("Authorization"));
        assert!(!isolated_own.contains_key("Referer"));
        assert_eq!(isolated_own.get("X-Sub").map(String::as_str), Some("1"));
    }

    #[test]
    fn subtitle_queue_handles_pre_engine_inflight_late_and_superseded_loads() {
        let mk = |url: &str| MediaSubtitle {
            url: url.to_owned(),
            name: None,
            language: None,
            format: MediaSubtitleFormat::Srt,
            headers: None,
            isolate_headers: None,
        };
        let mut q = SubtitleQueue::default();

        // 1. Subtitles arriving before engine creation queue and survive initial begin_load(false).
        assert!(q.enqueue_if_needed(false, false, &[mk("https://s/1.srt")]));
        q.begin_load(1, false);
        assert!(q.enqueue_if_needed(true, true, &[mk("https://s/2.srt")]));

        // 2. take_for_load drains 1 & 2 but keeps loading_gen=1 so late subtitles still queue.
        let initial = q.take_for_load(1).unwrap();
        assert_eq!(initial.len(), 2);
        assert!(q.enqueue_if_needed(true, true, &[mk("https://s/3.srt")]));

        // 3. finish_load returns late subtitle 3 and unlocks direct append afterwards.
        let late = q.finish_load(1).unwrap();
        assert_eq!(late.len(), 1);
        assert_eq!(late[0].url, "https://s/3.srt");
        assert!(!q.enqueue_if_needed(true, true, &[mk("https://s/4.srt")]));

        // 4. Episode switch clears prior queued subtitles and invalidates stale worker generations.
        q.begin_load(2, true);
        assert!(q.enqueue_if_needed(true, true, &[mk("https://s/ep2-stale.srt")]));
        q.begin_load(3, true);
        assert!(q.take_for_load(2).is_none());
        assert!(q.finish_load(2).is_none());
        assert!(q.take_for_load(3).unwrap().is_empty());
        q.abort_load(2); // stale abort must not cancel gen 3
        assert!(q.finish_load(3).is_some());
    }
}
