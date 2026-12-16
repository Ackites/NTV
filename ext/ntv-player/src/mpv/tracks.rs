//! Parses `libmpv` `track-list`, `chapter-list`, `video-params`, and `audio-params` into NTV's
//! `tracks`, `chapters`, and `info` events, and computes dual-subtitle / language-preference plans.
//!
//! Pure data transformation over `serde_json::Value` (populated from `MPV_FORMAT_NODE` on Android) so every
//! codec name, channel label, HDR range, language display name, dual-subtitle rule, preference matcher,
//! chapter classification, quality tier selection, and track menu mapping is unit-tested on the host.

use std::{
    collections::{BTreeMap, BTreeSet, HashSet},
    path::Path,
    time::{Duration, Instant},
};

use ntv_i18n::Language;
use serde_json::{Value, json};

use crate::{
    i18n::tr,
    mpv::state::{
        AudioLangPref, ExternalSub, QualityPref, SecondarySubtitleLangPref, SubtitleLangPref,
        TrackPrefs,
    },
};

/// One selectable track parsed from `mpv`'s `track-list` node.
#[derive(Debug, Clone)]
pub(crate) struct MpvTrack {
    pub(crate) id: i64,
    pub(crate) kind: String,
    pub(crate) title: Option<String>,
    pub(crate) lang: Option<String>,
    pub(crate) codec: Option<String>,
    pub(crate) selected: bool,
    /// `mpv` `main-selection` index when selected (`Some(0)` = primary `sid`, `Some(1)` = secondary `secondary-sid`).
    pub(crate) main_selection: Option<i64>,
    pub(crate) is_default: bool,
    pub(crate) is_forced: bool,
    pub(crate) external: bool,
    pub(crate) external_filename: Option<String>,
    /// Demuxer-assigned stream ID (for MPEG-TS / Blu-ray M2TS, the elementary stream PID).
    pub(crate) demux_id: Option<i64>,
    pub(crate) demux_h: i64,
    pub(crate) demux_bitrate: i64,
    pub(crate) demux_channels: i64,
}

/// Parses `mpv`'s `track-list` JSON array (converted from `MPV_FORMAT_NODE`).
pub(crate) fn parse_track_list(node: &Value) -> Vec<MpvTrack> {
    let Some(items) = node.as_array() else {
        return Vec::new();
    };
    items
        .iter()
        .filter_map(|item| {
            let obj = item.as_object()?;
            let id = obj.get("id")?.as_i64()?;
            let kind = obj.get("type")?.as_str()?.to_owned();
            Some(MpvTrack {
                id,
                kind,
                title: non_empty_str(obj.get("title")),
                lang: non_empty_str(obj.get("lang")),
                codec: non_empty_str(obj.get("codec")),
                selected: obj
                    .get("selected")
                    .and_then(Value::as_bool)
                    .unwrap_or(false),
                main_selection: obj.get("main-selection").and_then(Value::as_i64),
                is_default: obj.get("default").and_then(Value::as_bool).unwrap_or(false),
                is_forced: obj.get("forced").and_then(Value::as_bool).unwrap_or(false),
                external: obj
                    .get("external")
                    .and_then(Value::as_bool)
                    .unwrap_or(false),
                external_filename: non_empty_str(obj.get("external-filename")),
                demux_id: obj.get("demux-id").and_then(Value::as_i64),
                demux_h: obj.get("demux-h").and_then(Value::as_i64).unwrap_or(0),
                demux_bitrate: obj
                    .get("demux-bitrate")
                    .and_then(Value::as_i64)
                    .unwrap_or(0),
                demux_channels: obj
                    .get("demux-channel-count")
                    .and_then(Value::as_i64)
                    .unwrap_or(0),
            })
        })
        .collect()
}

/// Parsed string value of `libmpv`'s `sid` / `secondary-sid` choice property.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(crate) enum MpvSidProp {
    Id(i64),
    Off,
    Auto,
}

impl MpvSidProp {
    /// Extracts a concrete track ID (`Some(id)`), or `None` when off or auto.
    #[cfg_attr(not(target_os = "android"), allow(dead_code))]
    pub(crate) fn id(self) -> Option<i64> {
        match self {
            Self::Id(id) => Some(id),
            Self::Off | Self::Auto => None,
        }
    }
}

/// Parses `libmpv`'s string representation of `sid` / `secondary-sid`:
/// - `"no"` / `"false"` / `"0"` -> [`MpvSidProp::Off`]
/// - positive integer -> [`MpvSidProp::Id`]
/// - `"auto"` / other -> [`MpvSidProp::Auto`]
pub(crate) fn parse_mpv_sid(raw: &str) -> MpvSidProp {
    let trimmed = raw.trim();
    if trimmed.eq_ignore_ascii_case("no") || trimmed.eq_ignore_ascii_case("false") || trimmed == "0"
    {
        return MpvSidProp::Off;
    }
    if let Ok(id) = trimmed.parse::<i64>()
        && id > 0
    {
        return MpvSidProp::Id(id);
    }
    MpvSidProp::Auto
}

/// Whether an embedded subtitle track's codec supports mpv's plain-text `secondary-sid` rendering.
///
/// Bitmap subtitle formats (`hdmv_pgs_subtitle`, `dvd_subtitle`, `dvb_subtitle`, `xsub`) cannot render
/// reliably in mpv's secondary slot and are excluded from secondary selection.
pub(crate) fn is_secondary_supported_codec(codec: Option<&str>) -> bool {
    let Some(raw) = codec else {
        return true;
    };
    !matches!(
        raw.trim().to_ascii_lowercase().as_str(),
        "hdmv_pgs_subtitle"
            | "dvd_subtitle"
            | "dvb_subtitle"
            | "xsub"
            | "pgssub"
            | "dvdsub"
            | "dvbsub"
    )
}

/// Whether an external subtitle entry is eligible for `secondary-sid`, checking both pre-fetch metadata
/// (explicit format / URL extension) and the probed mpv codec once loaded.
pub(crate) fn is_secondary_supported_external(
    ext: &ExternalSub,
    loaded_codec: Option<&str>,
) -> bool {
    ext.supports_secondary_by_metadata() && is_secondary_supported_codec(loaded_codec)
}

/// Normalizes subtitle `main_selection` (`0` = primary, `1` = secondary) when a `track-list` snapshot omits
/// `main-selection` fields, using observed `sid` / `secondary-sid` values as disambiguation hints.
#[cfg_attr(not(target_os = "android"), allow(dead_code))]
pub(crate) fn normalize_sub_main_selection(
    tracks: &mut [MpvTrack],
    hint_primary: Option<i64>,
    hint_secondary: Option<i64>,
) {
    let has_explicit = tracks
        .iter()
        .any(|t| t.kind == "sub" && t.selected && t.main_selection.is_some());
    if has_explicit {
        // If mpv emitted `main-selection: 1` for secondary and omitted `main-selection` on the primary track,
        // normalize the remaining selected subtitle track to `Some(0)`.
        let has_zero = tracks
            .iter()
            .any(|t| t.kind == "sub" && t.selected && t.main_selection == Some(0));
        if !has_zero {
            for t in tracks.iter_mut() {
                if t.kind == "sub" && t.selected && t.main_selection.is_none() {
                    t.main_selection = Some(0);
                    break;
                }
            }
        }
        return;
    }

    let selected_ids: Vec<i64> = tracks
        .iter()
        .filter(|t| t.kind == "sub" && t.selected)
        .map(|t| t.id)
        .collect();
    if selected_ids.is_empty() {
        return;
    }
    let (primary, secondary) = if selected_ids.len() == 1 {
        let only = selected_ids[0];
        if hint_primary.is_none() && hint_secondary == Some(only) {
            (None, Some(only))
        } else {
            (Some(only), None)
        }
    } else {
        let primary = hint_primary
            .filter(|id| selected_ids.contains(id))
            .unwrap_or(selected_ids[0]);
        let secondary = hint_secondary
            .filter(|id| *id != primary && selected_ids.contains(id))
            .or_else(|| selected_ids.iter().copied().find(|&id| id != primary));
        (Some(primary), secondary)
    };
    sync_sub_selection(tracks, primary, secondary);
}

/// Applies explicit `(primary_sid, secondary_sid)` selection state onto `tracks`.
#[cfg_attr(not(target_os = "android"), allow(dead_code))]
pub(crate) fn sync_sub_selection(
    tracks: &mut [MpvTrack],
    primary_sid: Option<i64>,
    secondary_sid: Option<i64>,
) {
    let secondary_sid = secondary_sid.filter(|&id| Some(id) != primary_sid);
    for t in tracks.iter_mut() {
        if t.kind != "sub" {
            continue;
        }
        if Some(t.id) == primary_sid {
            t.selected = true;
            t.main_selection = Some(0);
        } else if Some(t.id) == secondary_sid {
            t.selected = true;
            t.main_selection = Some(1);
        } else {
            t.selected = false;
            t.main_selection = None;
        }
    }
}

/// Extracts `(primary_sid, secondary_sid)` from parsed `track-list` using `main-selection` (`0` vs `1`).
pub(crate) fn active_sub_ids(tracks: &[MpvTrack]) -> (Option<i64>, Option<i64>) {
    let primary = tracks
        .iter()
        .find(|t| t.kind == "sub" && t.selected && t.main_selection == Some(0))
        .or_else(|| {
            tracks
                .iter()
                .find(|t| t.kind == "sub" && t.selected && t.main_selection.is_none())
        })
        .map(|t| t.id);
    let secondary = tracks
        .iter()
        .find(|t| t.kind == "sub" && t.selected && t.main_selection == Some(1))
        .map(|t| t.id)
        .filter(|&id| Some(id) != primary);
    (primary, secondary)
}

/// Resolves the mpv subtitle track `id` assigned by `sub-add <cached_path> cached ...` from `track-list`.
#[cfg_attr(not(target_os = "android"), allow(dead_code))]
pub(crate) fn resolve_added_external_sub_id(
    tracks: &[MpvTrack],
    cached_path: &str,
    previous_sub_ids: &HashSet<i64>,
) -> Option<i64> {
    if let Some(t) = tracks.iter().find(|t| {
        t.kind == "sub" && t.external && t.external_filename.as_deref() == Some(cached_path)
    }) {
        return Some(t.id);
    }
    let target_name = Path::new(cached_path).file_name();
    if let Some(name) = target_name
        && let Some(t) = tracks.iter().find(|t| {
            t.kind == "sub"
                && t.external
                && t.external_filename
                    .as_deref()
                    .and_then(|p| Path::new(p).file_name())
                    == Some(name)
        })
    {
        return Some(t.id);
    }
    tracks
        .iter()
        .filter(|t| t.kind == "sub" && t.external && !previous_sub_ids.contains(&t.id))
        .map(|t| t.id)
        .max()
}

/// Parses a JSON object mapping MPEG-TS PID strings (e.g. `{"4352":"eng","4608":"zho"}`) from
/// `StreamBridge.trackLanguages` into a PID -> ISO 639-2 language map.
#[cfg_attr(not(target_os = "android"), allow(dead_code))]
pub(crate) fn parse_disc_track_languages(raw_json: &str) -> BTreeMap<i64, String> {
    let Ok(Value::Object(map)) = serde_json::from_str::<Value>(raw_json) else {
        return BTreeMap::new();
    };
    let mut out = BTreeMap::new();
    for (k, v) in map {
        let Ok(pid) = k.trim().parse::<i64>() else {
            continue;
        };
        if pid < 0 {
            continue;
        }
        let Some(lang) = v.as_str().map(str::trim) else {
            continue;
        };
        if !is_missing_lang(Some(lang)) {
            out.insert(pid, lang.to_ascii_lowercase());
        }
    }
    out
}

/// Enriches embedded audio and subtitle tracks that lack a known language tag using Blu-ray `.mpls`
/// STN PID -> ISO 639-2 language metadata (matched against mpv's `demux-id`).
#[cfg_attr(not(target_os = "android"), allow(dead_code))]
pub(crate) fn enrich_track_languages(
    tracks: &mut [MpvTrack],
    pid_languages: &BTreeMap<i64, String>,
) {
    if pid_languages.is_empty() {
        return;
    }
    for track in tracks {
        if track.external || (track.kind != "audio" && track.kind != "sub") {
            continue;
        }
        if !is_missing_lang(track.lang.as_deref()) {
            continue;
        }
        if let Some(pid) = track.demux_id
            && let Some(lang) = pid_languages.get(&pid)
        {
            track.lang = Some(lang.clone());
        }
    }
}

fn is_missing_lang(lang: Option<&str>) -> bool {
    match lang.map(str::trim) {
        None | Some("") => true,
        Some(tag) => tag.eq_ignore_ascii_case("und") || tag.eq_ignore_ascii_case("unknown"),
    }
}

/// Builds the `tracks` event payload `{ audio, text, textOff, secondaryTextOff, video }` matching `components/VideoPlayer.ts`.
pub(crate) fn build_tracks_event(tracks: &[MpvTrack], external_subs: &[ExternalSub]) -> Value {
    let mut audio = Vec::new();
    let mut text = Vec::new();
    let mut text_selected = false;
    let mut secondary_text_selected = false;

    let (primary_sub_sid, secondary_sub_sid) = active_sub_ids(tracks);

    for t in tracks {
        if t.kind == "audio" {
            let ordinal = audio.len() + 1;
            let base = track_label(
                t.title.as_deref(),
                t.lang.as_deref(),
                t.codec.as_deref(),
                ordinal,
                true,
            );
            let detail = audio_detail(t.codec.as_deref(), t.demux_channels);
            let label = if detail.is_empty() {
                base
            } else {
                format!("{base} · {detail}")
            };
            audio.push(json!({
                "id": format!("a:{}", t.id),
                "label": label,
                "selected": t.selected,
            }));
        } else if t.kind == "sub" {
            // Skip tracks that correspond to an ExternalSub entry (shown below under stable `ext:<index>` IDs).
            if external_subs.iter().any(|e| e.mpv_sid == Some(t.id)) {
                continue;
            }
            if t.external {
                continue;
            }
            let ordinal = text.len() + 1;
            let selected = Some(t.id) == primary_sub_sid;
            let secondary_selected = Some(t.id) == secondary_sub_sid;
            let secondary_supported = is_secondary_supported_codec(t.codec.as_deref());
            if selected {
                text_selected = true;
            }
            if secondary_selected {
                secondary_text_selected = true;
            }
            let label = track_label(
                t.title.as_deref(),
                t.lang.as_deref(),
                t.codec.as_deref(),
                ordinal,
                false,
            );
            text.push(json!({
                "id": format!("s:{}", t.id),
                "label": label,
                "selected": selected,
                "secondarySupported": secondary_supported,
                "secondarySelected": secondary_selected,
            }));
        }
    }

    for ext in external_subs {
        let ordinal = text.len() + 1;
        let selected = ext.mpv_sid.is_some() && ext.mpv_sid == primary_sub_sid;
        let secondary_selected = ext.mpv_sid.is_some() && ext.mpv_sid == secondary_sub_sid;
        let loaded_codec = ext.mpv_sid.and_then(|sid| {
            tracks
                .iter()
                .find(|t| t.kind == "sub" && t.id == sid)
                .and_then(|t| t.codec.as_deref())
        });
        let secondary_supported = is_secondary_supported_external(ext, loaded_codec);
        if selected {
            text_selected = true;
        }
        if secondary_selected {
            secondary_text_selected = true;
        }
        let label = track_label(
            ext.name.as_deref(),
            ext.language.as_deref(),
            None,
            ordinal,
            false,
        );
        text.push(json!({
            "id": format!("ext:{}", ext.index),
            "label": label,
            "selected": selected,
            "secondarySupported": secondary_supported,
            "secondarySelected": secondary_selected,
        }));
    }

    let video = selectable_video_heights(tracks);

    json!({
        "audio": audio,
        "text": text,
        "textOff": !text_selected,
        "secondaryTextOff": !secondary_text_selected,
        "video": video,
    })
}

// ---------------------------------------------------------------- Dual-Subtitle Selection & Language Preferences

/// Target subtitle slot for dual-subtitle playback.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(crate) enum SubSlot {
    Primary,
    Secondary,
}

/// Identifies a candidate subtitle track across embedded mpv tracks and lazy external sidecars.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(crate) enum SubTrackRef {
    Embedded(i64),
    External(usize),
}

/// Concrete `libmpv` action planned for a manual or automatic track selection.
#[derive(Debug, Clone, PartialEq, Eq)]
pub(crate) enum TrackAction {
    SetProp(&'static str, String),
    LoadExternalSub { index: usize, slot: SubSlot },
}

/// Planned actions and manual-override flags produced by [`plan_track_selection`].
#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub(crate) struct TrackSelectionPlan {
    pub(crate) actions: Vec<TrackAction>,
    pub(crate) mark_manual_audio: bool,
    pub(crate) mark_manual_sub: bool,
    pub(crate) mark_manual_secondary_sub: bool,
    /// When true, any in-flight secondary external subtitle fetch should be invalidated.
    pub(crate) invalidate_secondary_fetch: bool,
    /// When true, any in-flight primary external subtitle fetch should be invalidated.
    pub(crate) invalidate_primary_fetch: bool,
}

/// Plans `libmpv` property changes / external subtitle loads for `selectTrack(kind, id)` while enforcing
/// dual-subtitle collision, primary-Off cascade, and bitmap-codec restrictions.
#[cfg_attr(not(target_os = "android"), allow(dead_code))]
pub(crate) fn plan_track_selection(
    kind: &str,
    id: &str,
    tracks: &[MpvTrack],
    external_subs: &[ExternalSub],
    active_sid: Option<i64>,
    active_secondary_sid: Option<i64>,
) -> TrackSelectionPlan {
    let mut plan = TrackSelectionPlan::default();
    match kind {
        "audio" => {
            if let Some(num) = id.strip_prefix("a:")
                && num.parse::<i64>().is_ok()
            {
                plan.actions
                    .push(TrackAction::SetProp("aid", num.to_owned()));
                plan.mark_manual_audio = true;
            }
        }
        "video" => {
            if id.is_empty() || id.eq_ignore_ascii_case("auto") {
                plan.actions
                    .push(TrackAction::SetProp("vid", "auto".to_owned()));
            } else if let Some(num) = id.strip_prefix("v:")
                && num.parse::<i64>().is_ok()
            {
                plan.actions
                    .push(TrackAction::SetProp("vid", num.to_owned()));
            }
        }
        "text" => {
            if id.is_empty() {
                plan.actions
                    .push(TrackAction::SetProp("secondary-sid", "no".to_owned()));
                plan.actions
                    .push(TrackAction::SetProp("sid", "no".to_owned()));
                plan.mark_manual_sub = true;
                plan.mark_manual_secondary_sub = true;
                plan.invalidate_primary_fetch = true;
                plan.invalidate_secondary_fetch = true;
            } else if let Some(num) = id.strip_prefix("s:")
                && let Ok(sid) = num.parse::<i64>()
            {
                if active_secondary_sid == Some(sid) {
                    plan.actions
                        .push(TrackAction::SetProp("secondary-sid", "no".to_owned()));
                    plan.invalidate_secondary_fetch = true;
                }
                plan.actions
                    .push(TrackAction::SetProp("sid", sid.to_string()));
                plan.mark_manual_sub = true;
                plan.invalidate_primary_fetch = true;
            } else if let Some(idx_str) = id.strip_prefix("ext:")
                && let Ok(index) = idx_str.parse::<usize>()
                && let Some(ext) = external_subs.get(index)
            {
                if let Some(sid) = ext.mpv_sid {
                    if active_secondary_sid == Some(sid) {
                        plan.actions
                            .push(TrackAction::SetProp("secondary-sid", "no".to_owned()));
                        plan.invalidate_secondary_fetch = true;
                    }
                    plan.actions
                        .push(TrackAction::SetProp("sid", sid.to_string()));
                    plan.invalidate_primary_fetch = true;
                } else {
                    plan.actions.push(TrackAction::LoadExternalSub {
                        index,
                        slot: SubSlot::Primary,
                    });
                }
                plan.mark_manual_sub = true;
            }
        }
        "secondary-text" => {
            if id.is_empty() {
                plan.actions
                    .push(TrackAction::SetProp("secondary-sid", "no".to_owned()));
                plan.mark_manual_secondary_sub = true;
                plan.invalidate_secondary_fetch = true;
            } else if let Some(num) = id.strip_prefix("s:")
                && let Ok(sid) = num.parse::<i64>()
            {
                if active_sid == Some(sid) {
                    // Selecting the active primary track as secondary clears secondary cleanly without touching primary.
                    if active_secondary_sid.is_some() {
                        plan.actions
                            .push(TrackAction::SetProp("secondary-sid", "no".to_owned()));
                    }
                    plan.mark_manual_secondary_sub = true;
                    plan.invalidate_secondary_fetch = true;
                    return plan;
                }
                let codec = tracks
                    .iter()
                    .find(|t| t.kind == "sub" && t.id == sid)
                    .and_then(|t| t.codec.as_deref());
                if !is_secondary_supported_codec(codec) {
                    return plan;
                }
                plan.actions
                    .push(TrackAction::SetProp("secondary-sid", sid.to_string()));
                plan.mark_manual_secondary_sub = true;
                plan.invalidate_secondary_fetch = true;
            } else if let Some(idx_str) = id.strip_prefix("ext:")
                && let Ok(index) = idx_str.parse::<usize>()
                && let Some(ext) = external_subs.get(index)
            {
                let loaded_codec = ext.mpv_sid.and_then(|sid| {
                    tracks
                        .iter()
                        .find(|t| t.kind == "sub" && t.id == sid)
                        .and_then(|t| t.codec.as_deref())
                });
                if !is_secondary_supported_external(ext, loaded_codec) {
                    return plan;
                }
                if let Some(sid) = ext.mpv_sid {
                    if active_sid == Some(sid) {
                        if active_secondary_sid.is_some() {
                            plan.actions
                                .push(TrackAction::SetProp("secondary-sid", "no".to_owned()));
                        }
                        plan.mark_manual_secondary_sub = true;
                        plan.invalidate_secondary_fetch = true;
                        return plan;
                    }
                    plan.actions
                        .push(TrackAction::SetProp("secondary-sid", sid.to_string()));
                    plan.invalidate_secondary_fetch = true;
                } else {
                    plan.actions.push(TrackAction::LoadExternalSub {
                        index,
                        slot: SubSlot::Secondary,
                    });
                }
                plan.mark_manual_secondary_sub = true;
            }
        }
        _ => {}
    }
    plan
}

/// Per-episode track preference auto-selection state, reset on every `load_media`.
#[cfg_attr(not(target_os = "android"), allow(dead_code))]
#[derive(Debug, Default, Clone, Copy, PartialEq, Eq)]
pub(crate) struct AutoTrackState {
    pub(crate) auto_audio_applied: bool,
    pub(crate) auto_sub_applied: bool,
    pub(crate) auto_secondary_sub_applied: bool,
    pub(crate) manual_audio_selected: bool,
    pub(crate) manual_sub_selected: bool,
    pub(crate) manual_secondary_sub_selected: bool,
}

#[cfg_attr(not(target_os = "android"), allow(dead_code))]
impl AutoTrackState {
    pub(crate) fn reset_for_episode(&mut self) {
        *self = Self::default();
    }

    pub(crate) fn record_manual(&mut self, plan: &TrackSelectionPlan) {
        if plan.mark_manual_audio {
            self.manual_audio_selected = true;
        }
        if plan.mark_manual_sub {
            self.manual_sub_selected = true;
        }
        if plan.mark_manual_secondary_sub {
            self.manual_secondary_sub_selected = true;
        }
    }
}

/// Evaluates audio, primary subtitle, and secondary subtitle preferences once per episode load
/// (and on late external subtitle arrivals), never overriding any manually selected slot.
#[cfg_attr(not(target_os = "android"), allow(dead_code))]
pub(crate) fn plan_auto_track_prefs(
    tracks: &[MpvTrack],
    external_subs: &[ExternalSub],
    prefs: TrackPrefs,
    auto_state: &mut AutoTrackState,
    active_sid: Option<i64>,
    active_secondary_sid: Option<i64>,
) -> Vec<TrackAction> {
    let mut actions = Vec::new();
    let mut effective_secondary_sid = active_secondary_sid;

    // 1. Audio language preference (applied once when audio tracks become available).
    if !auto_state.manual_audio_selected
        && !auto_state.auto_audio_applied
        && tracks.iter().any(|t| t.kind == "audio")
    {
        auto_state.auto_audio_applied = true;
        if let Some(chosen_aid) = choose_audio_track_id(tracks, prefs.audio_lang) {
            let already = tracks
                .iter()
                .any(|t| t.kind == "audio" && t.id == chosen_aid && t.selected);
            if !already {
                actions.push(TrackAction::SetProp("aid", chosen_aid.to_string()));
            }
        }
    }

    // 2. Primary subtitle language preference.
    let mut effective_primary = active_sid.map(|sid| sub_ref_for_sid(sid, external_subs));
    let mut primary_loading_async = false;

    if !auto_state.manual_sub_selected && !auto_state.auto_sub_applied {
        match prefs.subtitle_lang {
            SubtitleLangPref::Auto => {
                auto_state.auto_sub_applied = true;
            }
            SubtitleLangPref::Off => {
                auto_state.auto_sub_applied = true;
                auto_state.auto_secondary_sub_applied = true;
                // Unconditionally exit mpv's `"auto"` mode (even when `active_sid` is initially `None`,
                // e.g. on HLS/delayed-demuxer streams) so late subtitle tracks are never auto-enabled.
                actions.push(TrackAction::SetProp("secondary-sid", "no".to_owned()));
                actions.push(TrackAction::SetProp("sid", "no".to_owned()));
                effective_secondary_sid = None;
                effective_primary = None;
            }
            pref => {
                if let Some(chosen) = choose_primary_subtitle(tracks, external_subs, pref) {
                    auto_state.auto_sub_applied = true;
                    effective_primary = Some(chosen);
                    match chosen {
                        SubTrackRef::Embedded(sid) => {
                            if active_sid != Some(sid) {
                                if effective_secondary_sid == Some(sid) {
                                    actions.push(TrackAction::SetProp(
                                        "secondary-sid",
                                        "no".to_owned(),
                                    ));
                                    effective_secondary_sid = None;
                                }
                                actions.push(TrackAction::SetProp("sid", sid.to_string()));
                            }
                        }
                        SubTrackRef::External(index) => {
                            if let Some(sid) = external_subs.get(index).and_then(|e| e.mpv_sid) {
                                if active_sid != Some(sid) {
                                    if effective_secondary_sid == Some(sid) {
                                        actions.push(TrackAction::SetProp(
                                            "secondary-sid",
                                            "no".to_owned(),
                                        ));
                                        effective_secondary_sid = None;
                                    }
                                    actions.push(TrackAction::SetProp("sid", sid.to_string()));
                                }
                            } else {
                                actions.push(TrackAction::LoadExternalSub {
                                    index,
                                    slot: SubSlot::Primary,
                                });
                                // Defer secondary auto-selection until the async primary sub takes `sid`,
                                // so secondary cannot collide with the old `active_sid`.
                                primary_loading_async = true;
                            }
                        }
                    }
                }
            }
        }
    }

    // 3. Secondary subtitle language preference (requires an active primary subtitle and text-capable track).
    if !auto_state.manual_secondary_sub_selected
        && !auto_state.auto_secondary_sub_applied
        && !primary_loading_async
    {
        match prefs.secondary_subtitle_lang {
            SecondarySubtitleLangPref::Off => {
                auto_state.auto_secondary_sub_applied = true;
            }
            pref => {
                if let Some(primary_ref) = effective_primary
                    && let Some(chosen) =
                        choose_secondary_subtitle(tracks, external_subs, pref, Some(primary_ref))
                {
                    auto_state.auto_secondary_sub_applied = true;
                    match chosen {
                        SubTrackRef::Embedded(sid) => {
                            if effective_secondary_sid != Some(sid) {
                                actions
                                    .push(TrackAction::SetProp("secondary-sid", sid.to_string()));
                            }
                        }
                        SubTrackRef::External(index) => {
                            if let Some(sid) = external_subs.get(index).and_then(|e| e.mpv_sid) {
                                if effective_secondary_sid != Some(sid) {
                                    actions.push(TrackAction::SetProp(
                                        "secondary-sid",
                                        sid.to_string(),
                                    ));
                                }
                            } else {
                                actions.push(TrackAction::LoadExternalSub {
                                    index,
                                    slot: SubSlot::Secondary,
                                });
                            }
                        }
                    }
                }
            }
        }
    }

    actions
}

fn sub_ref_for_sid(sid: i64, external_subs: &[ExternalSub]) -> SubTrackRef {
    external_subs
        .iter()
        .find(|e| e.mpv_sid == Some(sid))
        .map_or(SubTrackRef::Embedded(sid), |e| {
            SubTrackRef::External(e.index)
        })
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum TargetLang {
    ZhHans,
    ZhHant,
    Zh,
    En,
    Ja,
    Ko,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum ParsedLangTag {
    ZhHans,
    ZhHant,
    ZhGeneric,
    En,
    Ja,
    Ko,
    Other,
    Unknown,
}

fn classify_lang_tag(lang: Option<&str>) -> ParsedLangTag {
    let Some(raw) = lang.map(str::trim).filter(|s| !s.is_empty()) else {
        return ParsedLangTag::Unknown;
    };
    let tag = raw.to_ascii_lowercase().replace('_', "-");
    if tag == "und" || tag == "unknown" {
        return ParsedLangTag::Unknown;
    }
    if tag == "zh-hans"
        || tag.starts_with("zh-hans-")
        || tag == "zh-cn"
        || tag == "zh-sg"
        || tag == "chs"
        || tag == "sc"
        || tag == "zhs"
        || tag == "zh-chs"
    {
        return ParsedLangTag::ZhHans;
    }
    if tag == "zh-hant"
        || tag.starts_with("zh-hant-")
        || tag == "zh-tw"
        || tag == "zh-hk"
        || tag == "zh-mo"
        || tag == "cht"
        || tag == "tc"
        || tag == "zht"
        || tag == "zh-cht"
    {
        return ParsedLangTag::ZhHant;
    }
    match tag.split('-').next().unwrap_or(tag.as_str()) {
        "zh" | "chi" | "zho" | "cmn" | "yue" => ParsedLangTag::ZhGeneric,
        "en" | "eng" => ParsedLangTag::En,
        "ja" | "jpn" => ParsedLangTag::Ja,
        "ko" | "kor" => ParsedLangTag::Ko,
        _ => ParsedLangTag::Other,
    }
}

fn title_has_hans_hint(title: &str, lower: &str) -> bool {
    const CJK: &[&str] = &[
        "简体",
        "简中",
        "简英",
        "简日",
        "简韩",
        "简双",
        "中简",
        "国语",
        "普通话",
        "大陆",
    ];
    const WORDS: &[&str] = &[
        "chs",
        "sc",
        "zhs",
        "zh-hans",
        "zh-cn",
        "simplified",
        "simp",
        "gb",
        "gbk",
        "gb2312",
    ];
    CJK.iter().any(|k| title.contains(k)) || WORDS.iter().any(|w| contains_ascii_word(lower, w))
}

fn title_has_hant_hint(title: &str, lower: &str) -> bool {
    const CJK: &[&str] = &[
        "繁体", "繁體", "繁中", "繁英", "繁日", "繁韩", "繁双", "中繁", "正体", "正體", "粤语",
        "粵語", "香港", "台湾", "台灣", "國語",
    ];
    const WORDS: &[&str] = &[
        "cht",
        "tc",
        "zht",
        "zh-hant",
        "zh-tw",
        "zh-hk",
        "traditional",
        "trad",
        "big5",
    ];
    CJK.iter().any(|k| title.contains(k)) || WORDS.iter().any(|w| contains_ascii_word(lower, w))
}

fn title_has_zh_hint(title: &str, lower: &str) -> bool {
    const CJK: &[&str] = &[
        "中文", "中字", "中英", "双语", "雙語", "华语", "華語", "汉语", "漢語", "中配", "国配",
        "國配", "台配", "港配",
    ];
    const WORDS: &[&str] = &["chinese", "mandarin", "cantonese", "chi", "zho", "zh"];
    title_has_hans_hint(title, lower)
        || title_has_hant_hint(title, lower)
        || CJK.iter().any(|k| title.contains(k))
        || WORDS.iter().any(|w| contains_ascii_word(lower, w))
}

fn title_has_en_hint(title: &str, lower: &str) -> bool {
    title.contains("英语")
        || title.contains("英語")
        || title.contains("英文")
        || contains_ascii_word(lower, "english")
        || contains_ascii_word(lower, "eng")
}

fn title_has_ja_hint(title: &str, lower: &str) -> bool {
    title.contains("日本語")
        || title.contains("日语")
        || title.contains("日語")
        || title.contains("日文")
        || title.contains("日配")
        || contains_ascii_word(lower, "japanese")
        || contains_ascii_word(lower, "jpn")
        || contains_ascii_word(lower, "jap")
}

fn title_has_ko_hint(title: &str, lower: &str) -> bool {
    title.contains("한국어")
        || title.contains("韩语")
        || title.contains("韓語")
        || title.contains("韩文")
        || title.contains("韓文")
        || title.contains("韩配")
        || contains_ascii_word(lower, "korean")
        || contains_ascii_word(lower, "kor")
}

fn is_commentary_or_ad_title(title: Option<&str>) -> bool {
    let Some(t) = title else {
        return false;
    };
    let lower = t.to_ascii_lowercase();
    t.contains("评论")
        || t.contains("評論")
        || t.contains("解说")
        || t.contains("解說")
        || t.contains("盲人")
        || t.contains("視覚障害")
        || contains_ascii_word(&lower, "commentary")
        || contains_ascii_word(&lower, "descriptive")
        || lower.contains("audio description")
        || contains_ascii_word(&lower, "ad")
}

fn is_dub_title(title: Option<&str>) -> bool {
    let Some(t) = title else {
        return false;
    };
    let lower = t.to_ascii_lowercase();
    t.contains("配音")
        || t.contains("国配")
        || t.contains("國配")
        || t.contains("台配")
        || t.contains("港配")
        || t.contains("中配")
        || t.contains("译制")
        || t.contains("譯製")
        || t.contains("吹替")
        || contains_ascii_word(&lower, "dub")
        || contains_ascii_word(&lower, "dubbed")
}

fn is_original_title(title: Option<&str>) -> bool {
    let Some(t) = title else {
        return false;
    };
    let lower = t.to_ascii_lowercase();
    t.contains("原声")
        || t.contains("原聲")
        || t.contains("原音")
        || t.contains("原版")
        || contains_ascii_word(&lower, "original")
        || contains_ascii_word(&lower, "orig")
}

fn is_forced_or_signs_sub(is_forced: bool, title: Option<&str>) -> bool {
    if is_forced {
        return true;
    }
    let Some(t) = title else {
        return false;
    };
    let lower = t.to_ascii_lowercase();
    t.contains("特效")
        || t.contains("歌词")
        || t.contains("歌詞")
        || contains_ascii_word(&lower, "forced")
        || contains_ascii_word(&lower, "signs")
        || contains_ascii_word(&lower, "songs")
}

/// Scores how well a track's `(lang, title)` matches `target` (`0` = no match, higher = better).
fn score_lang_match(lang: Option<&str>, title: Option<&str>, target: TargetLang) -> i32 {
    let tag = classify_lang_tag(lang);
    let t = title.unwrap_or("");
    let lower = t.to_ascii_lowercase();
    let hans = title_has_hans_hint(t, &lower);
    let hant = title_has_hant_hint(t, &lower);

    match target {
        TargetLang::ZhHans => match tag {
            ParsedLangTag::ZhHans => 100,
            ParsedLangTag::ZhHant => {
                if hans {
                    85
                } else {
                    0
                }
            }
            ParsedLangTag::ZhGeneric => {
                if hans && !hant {
                    100
                } else if hans && hant {
                    90
                } else if hant {
                    0
                } else {
                    60
                }
            }
            ParsedLangTag::Unknown => {
                if hans && !hant {
                    85
                } else if hans && hant {
                    75
                } else if !hant && title_has_zh_hint(t, &lower) {
                    50
                } else {
                    0
                }
            }
            _ => {
                if hans {
                    70
                } else {
                    0
                }
            }
        },
        TargetLang::ZhHant => match tag {
            ParsedLangTag::ZhHant => 100,
            ParsedLangTag::ZhHans => {
                if hant {
                    85
                } else {
                    0
                }
            }
            ParsedLangTag::ZhGeneric => {
                if hant && !hans {
                    100
                } else if hans && hant {
                    90
                } else if hans {
                    0
                } else {
                    60
                }
            }
            ParsedLangTag::Unknown => {
                if hant && !hans {
                    85
                } else if hans && hant {
                    75
                } else if !hans && title_has_zh_hint(t, &lower) {
                    50
                } else {
                    0
                }
            }
            _ => {
                if hant {
                    70
                } else {
                    0
                }
            }
        },
        TargetLang::Zh => match tag {
            ParsedLangTag::ZhHans | ParsedLangTag::ZhHant | ParsedLangTag::ZhGeneric => 100,
            ParsedLangTag::Unknown => {
                if title_has_zh_hint(t, &lower) {
                    80
                } else {
                    0
                }
            }
            _ => {
                if title_has_zh_hint(t, &lower) {
                    70
                } else {
                    0
                }
            }
        },
        TargetLang::En => match tag {
            ParsedLangTag::En => 100,
            ParsedLangTag::Unknown => {
                if title_has_en_hint(t, &lower) {
                    80
                } else {
                    0
                }
            }
            _ => {
                if title_has_en_hint(t, &lower) {
                    60
                } else {
                    0
                }
            }
        },
        TargetLang::Ja => match tag {
            ParsedLangTag::Ja => 100,
            ParsedLangTag::Unknown => {
                if title_has_ja_hint(t, &lower) {
                    80
                } else {
                    0
                }
            }
            _ => {
                if title_has_ja_hint(t, &lower) {
                    60
                } else {
                    0
                }
            }
        },
        TargetLang::Ko => match tag {
            ParsedLangTag::Ko => 100,
            ParsedLangTag::Unknown => {
                if title_has_ko_hint(t, &lower) {
                    80
                } else {
                    0
                }
            }
            _ => {
                if title_has_ko_hint(t, &lower) {
                    60
                } else {
                    0
                }
            }
        },
    }
}

/// Chooses the preferred audio track `aid` for `pref`, or `None` for `Auto` / no match.
pub(crate) fn choose_audio_track_id(tracks: &[MpvTrack], pref: AudioLangPref) -> Option<i64> {
    let audios: Vec<&MpvTrack> = tracks.iter().filter(|t| t.kind == "audio").collect();
    if audios.is_empty() {
        return None;
    }
    match pref {
        AudioLangPref::Auto => None,
        AudioLangPref::Original => {
            // Rank original audio highest: explicit "Original"/"原声" > non-dub default/first track >
            // other non-dub non-commentary tracks > dubs > commentary/AD.
            audios
                .iter()
                .enumerate()
                .max_by_key(|(idx, t)| {
                    let mut score = 0i32;
                    if is_original_title(t.title.as_deref()) {
                        score += 50;
                    }
                    if t.is_default {
                        score += 25;
                    }
                    if *idx == 0 {
                        score += 10;
                    }
                    if is_dub_title(t.title.as_deref()) {
                        score -= 45;
                    }
                    if is_commentary_or_ad_title(t.title.as_deref()) {
                        score -= 60;
                    }
                    // Break exact ties by earliest container order.
                    (score, std::cmp::Reverse(*idx))
                })
                .map(|(_, t)| t.id)
        }
        AudioLangPref::Zh | AudioLangPref::En | AudioLangPref::Ja | AudioLangPref::Ko => {
            let target = match pref {
                AudioLangPref::Zh => TargetLang::Zh,
                AudioLangPref::En => TargetLang::En,
                AudioLangPref::Ja => TargetLang::Ja,
                AudioLangPref::Ko => TargetLang::Ko,
                _ => unreachable!(),
            };
            audios
                .iter()
                .enumerate()
                .filter_map(|(idx, t)| {
                    let base = score_lang_match(t.lang.as_deref(), t.title.as_deref(), target);
                    if base == 0 {
                        return None;
                    }
                    let mut score = base;
                    if t.is_default {
                        score += 5;
                    }
                    if is_commentary_or_ad_title(t.title.as_deref()) {
                        score = (score - 30).max(1);
                    }
                    Some((score, std::cmp::Reverse(idx), t.id))
                })
                .max_by_key(|&(score, rev_idx, _)| (score, rev_idx))
                .map(|(_, _, id)| id)
        }
    }
}

/// Chooses the preferred primary subtitle across embedded mpv tracks and external sidecars.
pub(crate) fn choose_primary_subtitle(
    tracks: &[MpvTrack],
    external_subs: &[ExternalSub],
    pref: SubtitleLangPref,
) -> Option<SubTrackRef> {
    let target = match pref {
        SubtitleLangPref::Auto | SubtitleLangPref::Off => return None,
        SubtitleLangPref::ZhHans => TargetLang::ZhHans,
        SubtitleLangPref::ZhHant => TargetLang::ZhHant,
        SubtitleLangPref::Zh => TargetLang::Zh,
        SubtitleLangPref::En => TargetLang::En,
        SubtitleLangPref::Ja => TargetLang::Ja,
        SubtitleLangPref::Ko => TargetLang::Ko,
    };
    choose_subtitle_for_target(tracks, external_subs, target, false, None)
}

/// Chooses the preferred secondary subtitle (`secondary-sid`), restricted to text-capable tracks and
/// excluding `exclude_primary`.
pub(crate) fn choose_secondary_subtitle(
    tracks: &[MpvTrack],
    external_subs: &[ExternalSub],
    pref: SecondarySubtitleLangPref,
    exclude_primary: Option<SubTrackRef>,
) -> Option<SubTrackRef> {
    let target = match pref {
        SecondarySubtitleLangPref::Off => return None,
        SecondarySubtitleLangPref::En => TargetLang::En,
        SecondarySubtitleLangPref::ZhHans => TargetLang::ZhHans,
        SecondarySubtitleLangPref::ZhHant => TargetLang::ZhHant,
        SecondarySubtitleLangPref::Zh => TargetLang::Zh,
        SecondarySubtitleLangPref::Ja => TargetLang::Ja,
        SecondarySubtitleLangPref::Ko => TargetLang::Ko,
    };
    choose_subtitle_for_target(tracks, external_subs, target, true, exclude_primary)
}

fn choose_subtitle_for_target(
    tracks: &[MpvTrack],
    external_subs: &[ExternalSub],
    target: TargetLang,
    require_secondary_supported: bool,
    exclude: Option<SubTrackRef>,
) -> Option<SubTrackRef> {
    let mut best: Option<(i32, usize, SubTrackRef)> = None;
    let mut order = 0usize;

    for t in tracks {
        if t.kind != "sub" || t.external || external_subs.iter().any(|e| e.mpv_sid == Some(t.id)) {
            continue;
        }
        let candidate = SubTrackRef::Embedded(t.id);
        let ordinal = order;
        order += 1;
        if exclude == Some(candidate) {
            continue;
        }
        if require_secondary_supported && !is_secondary_supported_codec(t.codec.as_deref()) {
            continue;
        }
        let base = score_lang_match(t.lang.as_deref(), t.title.as_deref(), target);
        if base == 0 {
            continue;
        }
        let mut score = base + 4; // Slight preference for embedded container subtitles on ties.
        if t.is_default {
            score += 3;
        }
        if is_forced_or_signs_sub(t.is_forced, t.title.as_deref()) {
            score = (score - 20).max(1);
        }
        update_best(&mut best, score, ordinal, candidate);
    }

    for ext in external_subs {
        let candidate = SubTrackRef::External(ext.index);
        let ordinal = order;
        order += 1;
        if exclude == Some(candidate) {
            continue;
        }
        let loaded_codec = ext.mpv_sid.and_then(|sid| {
            tracks
                .iter()
                .find(|t| t.kind == "sub" && t.id == sid)
                .and_then(|t| t.codec.as_deref())
        });
        if require_secondary_supported && !is_secondary_supported_external(ext, loaded_codec) {
            continue;
        }
        let base = score_lang_match(ext.language.as_deref(), ext.name.as_deref(), target);
        if base == 0 {
            continue;
        }
        let mut score = base;
        if is_forced_or_signs_sub(false, ext.name.as_deref()) {
            score = (score - 20).max(1);
        }
        update_best(&mut best, score, ordinal, candidate);
    }

    best.map(|(_, _, r)| r)
}

fn update_best(
    best: &mut Option<(i32, usize, SubTrackRef)>,
    score: i32,
    ordinal: usize,
    candidate: SubTrackRef,
) {
    let better = match best {
        None => true,
        Some((best_score, best_ord, _)) => {
            score > *best_score || (score == *best_score && ordinal < *best_ord)
        }
    };
    if better {
        *best = Some((score, ordinal, candidate));
    }
}

// ---------------------------------------------------------------- Video Chapters (`chapter-list`)

/// Minimum separation (seconds) between distinct chapter markers after deduplication.
const CHAPTER_DEDUP_EPSILON_SEC: f64 = 0.5;

/// Optional classification for chapters matching standard opening/ending markers.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(crate) enum ChapterKind {
    Intro,
    Outro,
}

impl ChapterKind {
    fn as_str(self) -> &'static str {
        match self {
            Self::Intro => "intro",
            Self::Outro => "outro",
        }
    }
}

/// One normalized video chapter marker parsed from `mpv`'s `chapter-list` node.
#[derive(Debug, Clone, PartialEq)]
pub(crate) struct Chapter {
    pub(crate) title: Option<String>,
    pub(crate) time: f64,
    pub(crate) kind: Option<ChapterKind>,
}

/// Parses `mpv`'s `chapter-list` JSON array into sorted, `< 0.5s`-deduplicated, intro/outro-classified chapters.
pub(crate) fn parse_chapters(node: &Value) -> Vec<Chapter> {
    let Some(items) = node.as_array() else {
        return Vec::new();
    };
    let mut parsed: Vec<Chapter> = items
        .iter()
        .filter_map(|item| {
            let obj = item.as_object()?;
            let raw_time = obj.get("time")?.as_f64()?;
            if !raw_time.is_finite() || raw_time < 0.0 {
                return None;
            }
            let time = if raw_time == 0.0 { 0.0 } else { raw_time };
            let title = non_empty_str(obj.get("title"));
            let kind = title.as_deref().and_then(classify_chapter_kind);
            Some(Chapter { title, time, kind })
        })
        .collect();

    parsed.sort_by(|a, b| a.time.total_cmp(&b.time));

    let mut deduped: Vec<Chapter> = Vec::with_capacity(parsed.len());
    for ch in parsed {
        if let Some(last) = deduped.last_mut()
            && (ch.time - last.time) < CHAPTER_DEDUP_EPSILON_SEC
        {
            // Keep the earlier timestamp, but adopt a non-empty title if the kept stub was untitled.
            if last.title.is_none() && ch.title.is_some() {
                last.title = ch.title;
                last.kind = ch.kind;
            }
            continue;
        }
        deduped.push(ch);
    }
    deduped
}

/// Classifies a chapter title as `Intro` or `Outro` via case-insensitive boundary matching.
pub(crate) fn classify_chapter_kind(title: &str) -> Option<ChapterKind> {
    let trimmed = title.trim();
    if trimmed.is_empty() {
        return None;
    }
    let lower = trimmed.to_ascii_lowercase();
    // Check intro before outro so titles like "Opening Credits" classify as Intro.
    if trimmed.contains("片头")
        || trimmed.contains("片頭")
        || contains_ascii_word(&lower, "opening")
        || contains_ascii_word(&lower, "intro")
        || contains_ascii_tag_with_opt_digits(&lower, "op")
    {
        return Some(ChapterKind::Intro);
    }
    if trimmed.contains("片尾")
        || contains_ascii_word(&lower, "ending")
        || contains_ascii_word(&lower, "outro")
        || contains_ascii_word(&lower, "credits")
        || contains_ascii_tag_with_opt_digits(&lower, "ed")
    {
        return Some(ChapterKind::Outro);
    }
    None
}

/// Builds the `chapters` event payload `{ chapters: Chapter[] }` matching `components/VideoPlayer.ts`.
pub(crate) fn build_chapters_event(chapters: &[Chapter]) -> Value {
    let items: Vec<Value> = chapters
        .iter()
        .map(|ch| {
            let mut obj = serde_json::Map::with_capacity(3);
            if let Some(title) = ch.title.as_ref() {
                obj.insert("title".to_owned(), Value::String(title.clone()));
            }
            obj.insert("time".to_owned(), json!(ch.time));
            if let Some(kind) = ch.kind {
                obj.insert("kind".to_owned(), Value::String(kind.as_str().to_owned()));
            }
            Value::Object(obj)
        })
        .collect();
    json!({ "chapters": items })
}

/// Matches an ASCII lowercase word `needle` inside `haystack_lower` at ASCII alphanumeric boundaries.
fn contains_ascii_word(haystack_lower: &str, needle: &str) -> bool {
    let bytes = haystack_lower.as_bytes();
    for (idx, _) in haystack_lower.match_indices(needle) {
        let prev_ok = idx == 0 || !bytes[idx - 1].is_ascii_alphanumeric();
        let end = idx + needle.len();
        let next_ok = end == bytes.len() || !bytes[end].is_ascii_alphanumeric();
        if prev_ok && next_ok {
            return true;
        }
    }
    false
}

/// Matches an ASCII tag (`"op"` / `"ed"`) at a leading ASCII alphanumeric boundary with optional trailing digits
/// (`"OP"`, `"OP1"`, `"[ED2]"`, `"片头OP"`), rejecting words like `"Open"`, `"Stop"`, `"Edited"`, `"ED2K"`.
fn contains_ascii_tag_with_opt_digits(haystack_lower: &str, needle: &str) -> bool {
    let bytes = haystack_lower.as_bytes();
    for (idx, _) in haystack_lower.match_indices(needle) {
        let prev_ok = idx == 0 || !bytes[idx - 1].is_ascii_alphanumeric();
        if !prev_ok {
            continue;
        }
        let mut end = idx + needle.len();
        while end < bytes.len() && bytes[end].is_ascii_digit() {
            end += 1;
        }
        let next_ok = end == bytes.len() || !bytes[end].is_ascii_alphanumeric();
        if next_ok {
            return true;
        }
    }
    false
}

/// Deduplicated video heights sorted highest-first; empty when fewer than 2 distinct heights exist.
pub(crate) fn selectable_video_heights(tracks: &[MpvTrack]) -> Vec<i64> {
    let heights: BTreeSet<i64> = tracks
        .iter()
        .filter(|t| t.kind == "video" && t.demux_h > 0)
        .map(|t| t.demux_h)
        .collect();
    if heights.len() < 2 {
        return Vec::new();
    }
    heights.into_iter().rev().collect()
}

/// Chooses the `libmpv` video track ID (`vid`) matching `pref`, or `None` for `"auto"` / single-variant streams.
///
/// Mirrors `components/player/quality.ts`:
/// - `Highest`: picks the highest resolution (breaking ties by highest bitrate).
/// - `MaxHeight(h)`: picks the highest resolution `<= h`, or the lowest available height if all exceed `h`.
pub(crate) fn choose_video_track_id(tracks: &[MpvTrack], pref: QualityPref) -> Option<i64> {
    let videos: Vec<&MpvTrack> = tracks
        .iter()
        .filter(|t| t.kind == "video" && t.demux_h > 0)
        .collect();
    let distinct: BTreeSet<i64> = videos.iter().map(|t| t.demux_h).collect();
    if distinct.len() < 2 {
        return None;
    }
    match pref {
        QualityPref::Auto => None,
        QualityPref::Highest => videos
            .into_iter()
            .max_by_key(|t| (t.demux_h, t.demux_bitrate))
            .map(|t| t.id),
        QualityPref::MaxHeight(limit) => {
            let under = videos
                .iter()
                .copied()
                .filter(|t| t.demux_h <= limit)
                .max_by_key(|t| (t.demux_h, t.demux_bitrate));
            under
                .or_else(|| {
                    videos
                        .into_iter()
                        .min_by_key(|t| (t.demux_h, -t.demux_bitrate))
                })
                .map(|t| t.id)
        }
    }
}

/// Minimum interval between throttled bitrate / estimated-FPS `info` event emissions.
#[cfg_attr(not(target_os = "android"), allow(dead_code))]
pub(crate) const INFO_THROTTLE_INTERVAL: Duration = Duration::from_millis(2000);

/// Wraps [`StreamTelemetry`] with payload deduplication and throttling for high-frequency `info` updates.
///
/// Structural changes (resolution, codec, HDR, decoder, container FPS) emit immediately whenever the
/// serialized JSON changes. High-frequency bitrate and `estimated-vf-fps` updates are throttled to at
/// most once per [`INFO_THROTTLE_INTERVAL`], and `estimated-vf-fps` updates are dropped completely
/// whenever `container_fps > 0.0` (where [`StreamTelemetry::to_json`] ignores `estimated_vf_fps`).
#[cfg_attr(not(target_os = "android"), allow(dead_code))]
#[derive(Debug, Default, Clone)]
pub(crate) struct InfoEmitter {
    pub(crate) telemetry: StreamTelemetry,
    last_throttled_emit: Option<Instant>,
    last_emitted_json: Option<String>,
}

#[cfg_attr(not(target_os = "android"), allow(dead_code))]
impl InfoEmitter {
    pub(crate) fn new(
        display_hdr: Vec<String>,
        audio_passthrough_capabilities: Vec<String>,
    ) -> Self {
        Self {
            telemetry: StreamTelemetry {
                display_hdr,
                audio_passthrough_capabilities,
                ..Default::default()
            },
            last_throttled_emit: None,
            last_emitted_json: None,
        }
    }

    /// Clears per-episode telemetry, throttle timestamps, and deduplication state.
    pub(crate) fn reset_for_episode(&mut self) {
        self.telemetry.reset_for_episode();
        self.last_throttled_emit = None;
        self.last_emitted_json = None;
    }

    /// Serializes and records the initial episode `info` payload so identical follow-ups are skipped.
    pub(crate) fn emit_initial(&mut self) -> String {
        let json = self.telemetry.to_json().to_string();
        self.last_emitted_json = Some(json.clone());
        json
    }

    /// Emits immediately if the serialized `info` payload changed since the last emission.
    pub(crate) fn emit_immediate(&mut self) -> Option<String> {
        let json = self.telemetry.to_json().to_string();
        if self.last_emitted_json.as_deref() == Some(json.as_str()) {
            return None;
        }
        self.last_emitted_json = Some(json.clone());
        Some(json)
    }

    /// Records a `video-bitrate` sample and emits if the throttle window elapsed and the payload changed.
    pub(crate) fn update_video_bitrate(&mut self, bitrate: f64, now: Instant) -> Option<String> {
        if !bitrate.is_finite() {
            return None;
        }
        self.telemetry.video_bitrate = bitrate;
        self.emit_throttled(now)
    }

    /// Records an `audio-bitrate` sample and emits if the throttle window elapsed and the payload changed.
    pub(crate) fn update_audio_bitrate(&mut self, bitrate: f64, now: Instant) -> Option<String> {
        if !bitrate.is_finite() {
            return None;
        }
        self.telemetry.audio_bitrate = bitrate;
        self.emit_throttled(now)
    }

    /// Records `container-fps` and emits immediately if the serialized payload changed.
    pub(crate) fn update_container_fps(&mut self, fps: f64) -> Option<String> {
        if !fps.is_finite() {
            return None;
        }
        self.telemetry.container_fps = fps;
        self.emit_immediate()
    }

    /// Records `estimated-vf-fps` only when `container_fps <= 0.0`, throttled by [`INFO_THROTTLE_INTERVAL`].
    pub(crate) fn update_estimated_vf_fps(&mut self, fps: f64, now: Instant) -> Option<String> {
        if !fps.is_finite() || self.telemetry.container_fps > 0.0 {
            return None;
        }
        self.telemetry.estimated_vf_fps = fps;
        self.emit_throttled(now)
    }

    fn emit_throttled(&mut self, now: Instant) -> Option<String> {
        let due = self
            .last_throttled_emit
            .is_none_or(|t| now.saturating_duration_since(t) >= INFO_THROTTLE_INTERVAL);
        if !due {
            return None;
        }
        let json = self.telemetry.to_json().to_string();
        if self.last_emitted_json.as_deref() == Some(json.as_str()) {
            // Advance the throttle timer once active so constant-bitrate streams do not re-serialize every tick.
            if self.last_throttled_emit.is_some() {
                self.last_throttled_emit = Some(now);
            }
            return None;
        }
        self.last_throttled_emit = Some(now);
        self.last_emitted_json = Some(json.clone());
        Some(json)
    }
}

/// Telemetry snapshot aggregated from observed `libmpv` properties for `VideoPlayerEvents["info"]`.
#[derive(Debug, Default, Clone)]
pub(crate) struct StreamTelemetry {
    pub(crate) video_params: Value,
    pub(crate) audio_params: Value,
    pub(crate) audio_out_params: Value,
    pub(crate) video_codec: String,
    pub(crate) audio_codec_name: String,
    pub(crate) audio_codec_desc: String,
    pub(crate) hwdec_current: String,
    pub(crate) container_fps: f64,
    pub(crate) estimated_vf_fps: f64,
    pub(crate) video_bitrate: f64,
    pub(crate) audio_bitrate: f64,
    pub(crate) dropped_frames: i64,
    pub(crate) display_hdr: Vec<String>,
    pub(crate) audio_passthrough_capabilities: Vec<String>,
}

impl StreamTelemetry {
    /// Clears per-episode format fields while keeping host-level display HDR and passthrough capability lists.
    pub(crate) fn reset_for_episode(&mut self) {
        self.video_params = Value::Null;
        self.audio_params = Value::Null;
        self.audio_out_params = Value::Null;
        self.video_codec.clear();
        self.audio_codec_name.clear();
        self.audio_codec_desc.clear();
        self.hwdec_current.clear();
        self.container_fps = 0.0;
        self.estimated_vf_fps = 0.0;
        self.video_bitrate = 0.0;
        self.audio_bitrate = 0.0;
        self.dropped_frames = 0;
    }

    /// Serializes into NTV's `StreamInfo` schema (`components/VideoPlayer.ts`).
    pub(crate) fn to_json(&self) -> Value {
        let video = self.video_json();
        let audio = self.audio_json();
        json!({
            "video": video,
            "audio": audio,
            "droppedFrames": self.dropped_frames.max(0),
            "displayHdr": self.display_hdr,
            "audioPassthroughCapabilities": self.audio_passthrough_capabilities,
        })
    }

    fn video_json(&self) -> Value {
        let vp = self.video_params.as_object();
        let width = vp
            .and_then(|m| m.get("w"))
            .and_then(Value::as_i64)
            .unwrap_or(0);
        let height = vp
            .and_then(|m| m.get("h"))
            .and_then(Value::as_i64)
            .unwrap_or(0);
        if width <= 0 && height <= 0 && self.video_codec.is_empty() {
            return Value::Null;
        }
        let fps = if self.container_fps > 0.0 {
            self.container_fps
        } else if self.estimated_vf_fps > 0.0 {
            self.estimated_vf_fps
        } else {
            0.0
        };
        let codec = format_video_codec(&self.video_codec);
        let range = format_dynamic_range(vp);
        let bit_depth = detect_bit_depth(vp);
        let bitrate = if self.video_bitrate > 0.0 && self.video_bitrate.is_finite() {
            self.video_bitrate.round() as i64
        } else {
            0
        };
        let decoder = format_video_decoder(&self.hwdec_current, &self.video_codec);
        json!({
            "width": width.max(0),
            "height": height.max(0),
            "frameRate": fps,
            "codec": codec,
            "range": range,
            "bitDepth": bit_depth,
            "bitrate": bitrate,
            "decoder": decoder,
        })
    }

    fn audio_json(&self) -> Value {
        let ap = self.audio_params.as_object();
        let sample_rate = ap
            .and_then(|m| m.get("samplerate"))
            .and_then(Value::as_i64)
            .unwrap_or(0);
        let channel_count = ap
            .and_then(|m| m.get("channel-count"))
            .and_then(Value::as_i64)
            .unwrap_or(0);
        if sample_rate <= 0 && channel_count <= 0 && self.audio_codec_name.is_empty() {
            return Value::Null;
        }
        let codec = format_audio_codec(&self.audio_codec_name);
        let channels = format_channels(channel_count);
        let bitrate = if self.audio_bitrate > 0.0 && self.audio_bitrate.is_finite() {
            self.audio_bitrate.round() as i64
        } else {
            0
        };
        let decoder = format_audio_decoder(&self.audio_codec_name, &self.audio_codec_desc);
        let passthrough =
            is_audio_passthrough_active(&self.audio_out_params, &self.audio_codec_desc);
        json!({
            "codec": codec,
            "channels": channels,
            "sampleRate": sample_rate.max(0),
            "bitrate": bitrate,
            "decoder": decoder,
            "passthrough": passthrough,
        })
    }
}

/// Returns true when libmpv is actively outputting an IEC 61937 bitstream passthrough stream
/// (`audio-out-params.format` starts with `"spdif-"` or `audio-codec` description mentions `"spdif"`).
pub(crate) fn is_audio_passthrough_active(
    audio_out_params: &Value,
    audio_codec_desc: &str,
) -> bool {
    if let Some(fmt) = audio_out_params
        .as_object()
        .and_then(|m| m.get("format"))
        .and_then(Value::as_str)
        && fmt.trim().to_ascii_lowercase().starts_with("spdif-")
    {
        return true;
    }
    audio_codec_desc.to_ascii_lowercase().contains("spdif")
}

/// Conventional video codec name from FFmpeg/mpv codec identifier (`video-format` / `video-codec` / track `codec`).
pub(crate) fn format_video_codec(raw: &str) -> String {
    let lower = raw.trim().to_ascii_lowercase();
    if lower.is_empty() {
        return String::new();
    }
    if lower.contains("h264") || lower.contains("avc") {
        "H.264".to_owned()
    } else if lower.contains("hevc") || lower.contains("h265") {
        "HEVC".to_owned()
    } else if lower.contains("vvc") || lower.contains("h266") {
        "H.266".to_owned()
    } else if lower.contains("av1") || lower.contains("dav1d") {
        "AV1".to_owned()
    } else if lower.contains("vp9") {
        "VP9".to_owned()
    } else if lower.contains("vp8") {
        "VP8".to_owned()
    } else if lower.contains("vp6") {
        "VP6".to_owned()
    } else if lower.contains("mpeg2") {
        "MPEG-2".to_owned()
    } else if lower.contains("mpeg1") {
        "MPEG-1".to_owned()
    } else if lower.contains("mpeg4") || lower.contains("divx") || lower.contains("xvid") {
        "MPEG-4".to_owned()
    } else if lower.contains("vc1") {
        "VC-1".to_owned()
    } else if lower.contains("wmv") {
        "WMV".to_owned()
    } else if lower.starts_with("rv") || lower.contains("realvideo") {
        "RealVideo".to_owned()
    } else if lower.contains("prores") {
        "ProRes".to_owned()
    } else if lower.contains("theora") {
        "Theora".to_owned()
    } else if lower.contains("flv1") || lower.contains("sorenson") {
        "FLV".to_owned()
    } else if lower.contains("h263") {
        "H.263".to_owned()
    } else if lower.contains("mjpeg") {
        "MJPEG".to_owned()
    } else {
        raw.trim().to_ascii_uppercase()
    }
}

/// Conventional audio codec name from FFmpeg/mpv `audio-codec-name` / track `codec`.
pub(crate) fn format_audio_codec(raw: &str) -> String {
    let lower = raw.trim().to_ascii_lowercase();
    if lower.is_empty() {
        return String::new();
    }
    match lower.as_str() {
        "aac" | "aac_latm" => "AAC".to_owned(),
        "mp3" | "mp3float" => "MP3".to_owned(),
        "mp2" | "mp2float" => "MP2".to_owned(),
        "ac3" => "AC-3".to_owned(),
        "eac3" => "E-AC-3".to_owned(),
        "ac4" => "AC-4".to_owned(),
        "truehd" => "TrueHD".to_owned(),
        "mlp" => "MLP".to_owned(),
        "dts" | "dca" => "DTS".to_owned(),
        "flac" => "FLAC".to_owned(),
        "alac" => "ALAC".to_owned(),
        "opus" => "Opus".to_owned(),
        "vorbis" => "Vorbis".to_owned(),
        "wmav1" | "wmav2" => "WMA".to_owned(),
        "wmapro" => "WMA Pro".to_owned(),
        "wmalossless" => "WMA Lossless".to_owned(),
        "cook" | "sipr" | "ra_144" | "ra_288" | "ralf" => "RealAudio".to_owned(),
        "amr_nb" | "amr_wb" => "AMR".to_owned(),
        "ape" => "APE".to_owned(),
        "wavpack" => "WavPack".to_owned(),
        "atrac3" | "atrac3p" => "ATRAC3".to_owned(),
        _ if lower.starts_with("pcm_") => "PCM".to_owned(),
        _ => raw.trim().to_ascii_uppercase(),
    }
}

/// Localized channel count label (`Mono`, `Stereo`, `5.1`, `7.1`, or `N channels`).
pub(crate) fn format_channels(count: i64) -> String {
    match count {
        1 => tr!("codec.mono"),
        2 => tr!("codec.stereo"),
        6 => "5.1".to_owned(),
        8 => "7.1".to_owned(),
        n if n > 0 => tr!("codec.channels", count = n),
        _ => String::new(),
    }
}

fn audio_detail(codec: Option<&str>, channels: i64) -> String {
    let c = codec.map(format_audio_codec).unwrap_or_default();
    let ch = format_channels(channels);
    match (c.is_empty(), ch.is_empty()) {
        (true, true) => String::new(),
        (false, true) => c,
        (true, false) => ch,
        (false, false) => format!("{c} {ch}"),
    }
}

fn format_dynamic_range(vp: Option<&serde_json::Map<String, Value>>) -> String {
    let Some(vp) = vp else {
        return "SDR".to_owned();
    };
    let colormatrix = vp.get("colormatrix").and_then(Value::as_str).unwrap_or("");
    if colormatrix.eq_ignore_ascii_case("dolbyvision") {
        if let Some(profile) = vp.get("dv-profile").and_then(Value::as_i64) {
            return tr!("codec.dolby_vision_profile", profile = profile);
        }
        return tr!("codec.dolby_vision");
    }
    let gamma = vp.get("gamma").and_then(Value::as_str).unwrap_or("");
    if gamma.eq_ignore_ascii_case("pq") {
        return "HDR10".to_owned();
    }
    if gamma.eq_ignore_ascii_case("hlg") {
        return "HLG".to_owned();
    }
    "SDR".to_owned()
}

fn detect_bit_depth(vp: Option<&serde_json::Map<String, Value>>) -> i64 {
    let Some(vp) = vp else {
        return 0;
    };
    for key in ["hw-pixelformat", "pixelformat"] {
        if let Some(fmt) = vp.get(key).and_then(Value::as_str) {
            let lower = fmt.to_ascii_lowercase();
            if lower.contains("p12") || lower.contains("12le") || lower.contains("12be") {
                return 12;
            }
            if lower.contains("p10")
                || lower.contains("p010")
                || lower.contains("10le")
                || lower.contains("10be")
            {
                return 10;
            }
            if lower.contains("p16") || lower.contains("p016") {
                return 16;
            }
            if lower.starts_with("yuv") || lower == "nv12" || lower == "nv21" {
                return 8;
            }
        }
    }
    0
}

fn format_video_decoder(hwdec: &str, video_codec: &str) -> String {
    let hw = hwdec.trim();
    if !hw.is_empty() && !hw.eq_ignore_ascii_case("no") {
        let lower = hw.to_ascii_lowercase();
        let label = if lower.starts_with("mediacodec") {
            "MediaCodec"
        } else if lower.starts_with("d3d11va") {
            "D3D11VA"
        } else if lower.starts_with("dxva2") {
            "DXVA2"
        } else if lower.starts_with("nvdec") || lower.starts_with("cuda") {
            "NVDEC"
        } else if lower.starts_with("vulkan") {
            "Vulkan"
        } else {
            "HW"
        };
        return format!("{label} ({hw})");
    }
    let vc = video_codec.trim();
    if vc.is_empty() {
        return "FFmpeg (SW)".to_owned();
    }
    if vc.to_ascii_lowercase().contains("dav1d") {
        return "dav1d (SW)".to_owned();
    }
    let short = vc.split_whitespace().next().unwrap_or(vc);
    format!("FFmpeg ({short})")
}

fn format_audio_decoder(codec_name: &str, codec_desc: &str) -> String {
    let name = codec_name.trim();
    if !name.is_empty() {
        return format!("FFmpeg ({name})");
    }
    let desc = codec_desc.trim();
    if desc.is_empty() {
        String::new()
    } else {
        format!("FFmpeg ({desc})")
    }
}

fn track_label(
    title: Option<&str>,
    lang: Option<&str>,
    codec: Option<&str>,
    ordinal: usize,
    is_audio: bool,
) -> String {
    if let Some(t) = title
        && !t.trim().is_empty()
    {
        return t.trim().to_owned();
    }
    if let Some(l) = lang
        && let Some(name) = language_display_name(l)
    {
        return name.to_owned();
    }
    if !is_audio
        && let Some(c) = codec
        && (c.eq_ignore_ascii_case("eia_608") || c.to_ascii_lowercase().contains("cea"))
    {
        return "CC".to_owned();
    }
    if is_audio {
        tr!("codec.audio_track", number = ordinal)
    } else {
        tr!("codec.subtitle_track", number = ordinal)
    }
}

/// Maps ISO 639-1 / 639-2 / BCP-47 language tags to a localized display name in the active UI language.
pub(crate) fn language_display_name(raw: &str) -> Option<&'static str> {
    language_display_name_for(raw, ntv_i18n::language())
}

fn language_display_name_for(raw: &str, lang: Language) -> Option<&'static str> {
    let tag = raw.trim().to_ascii_lowercase().replace('_', "-");
    if tag.is_empty() || tag == "und" || tag == "unknown" {
        return None;
    }
    let zh = lang == Language::Zh;
    let pick = |en: &'static str, cn: &'static str| Some(if zh { cn } else { en });
    if tag.starts_with("zh-hans")
        || tag == "zh-cn"
        || tag == "zh-sg"
        || tag == "chs"
        || tag == "sc"
        || tag == "zhs"
    {
        return pick("Chinese (Simplified)", "简体中文");
    }
    if tag.starts_with("zh-hant")
        || tag == "zh-tw"
        || tag == "zh-hk"
        || tag == "zh-mo"
        || tag == "cht"
        || tag == "tc"
        || tag == "zht"
    {
        return pick("Chinese (Traditional)", "繁体中文");
    }
    if tag == "pt-br" || tag == "pob" || tag == "pb" {
        return pick("Portuguese (Brazil)", "巴西葡萄牙语");
    }
    let primary = tag.split('-').next().unwrap_or(&tag);
    match primary {
        "zh" | "chi" | "zho" => pick("Chinese", "中文"),
        "yue" => pick("Cantonese", "粤语"),
        "en" | "eng" => pick("English", "英语"),
        "ja" | "jpn" => pick("Japanese", "日语"),
        "ko" | "kor" => pick("Korean", "韩语"),
        "fr" | "fre" | "fra" => pick("French", "法语"),
        "de" | "ger" | "deu" => pick("German", "德语"),
        "es" | "spa" => pick("Spanish", "西班牙语"),
        "it" | "ita" => pick("Italian", "意大利语"),
        "pt" | "por" => pick("Portuguese", "葡萄牙语"),
        "ru" | "rus" => pick("Russian", "俄语"),
        "ar" | "ara" => pick("Arabic", "阿拉伯语"),
        "hi" | "hin" => pick("Hindi", "印地语"),
        "th" | "tha" => pick("Thai", "泰语"),
        "vi" | "vie" => pick("Vietnamese", "越南语"),
        "id" | "ind" => pick("Indonesian", "印尼语"),
        "ms" | "msa" | "may" => pick("Malay", "马来语"),
        "nl" | "nld" | "dut" => pick("Dutch", "荷兰语"),
        "pl" | "pol" => pick("Polish", "波兰语"),
        "tr" | "tur" => pick("Turkish", "土耳其语"),
        "uk" | "ukr" => pick("Ukrainian", "乌克兰语"),
        "sv" | "swe" => pick("Swedish", "瑞典语"),
        "da" | "dan" => pick("Danish", "丹麦语"),
        "no" | "nor" | "nb" | "nn" => pick("Norwegian", "挪威语"),
        "fi" | "fin" => pick("Finnish", "芬兰语"),
        "cs" | "ces" | "cze" => pick("Czech", "捷克语"),
        "el" | "ell" | "gre" => pick("Greek", "希腊语"),
        "he" | "heb" => pick("Hebrew", "希伯来语"),
        "hu" | "hun" => pick("Hungarian", "匈牙利语"),
        "ro" | "ron" | "rum" => pick("Romanian", "罗马尼亚语"),
        "bg" | "bul" => pick("Bulgarian", "保加利亚语"),
        "hr" | "hrv" => pick("Croatian", "克罗地亚语"),
        "sr" | "srp" | "scc" => pick("Serbian", "塞尔维亚语"),
        "sl" | "slv" => pick("Slovenian", "斯洛文尼亚语"),
        "sk" | "slk" | "slo" => pick("Slovak", "斯洛伐克语"),
        "et" | "est" => pick("Estonian", "爱沙尼亚语"),
        "lv" | "lav" => pick("Latvian", "拉脱维亚语"),
        "lt" | "lit" => pick("Lithuanian", "立陶宛语"),
        "ca" | "cat" => pick("Catalan", "加泰罗尼亚语"),
        "eu" | "baq" | "eus" => pick("Basque", "巴斯克语"),
        "gl" | "glg" => pick("Galician", "加利西亚语"),
        "fa" | "per" | "fas" => pick("Persian", "波斯语"),
        "bn" | "ben" => pick("Bengali", "孟加拉语"),
        "ta" | "tam" => pick("Tamil", "泰米尔语"),
        "te" | "tel" => pick("Telugu", "泰卢固语"),
        "ur" | "urd" => pick("Urdu", "乌尔都语"),
        "tl" | "tgl" | "fil" => pick("Tagalog", "他加禄语"),
        "is" | "ice" | "isl" => pick("Icelandic", "冰岛语"),
        "sq" | "alb" | "sqi" => pick("Albanian", "阿尔巴尼亚语"),
        "mk" | "mac" | "mkd" => pick("Macedonian", "马其顿语"),
        "bs" | "bos" => pick("Bosnian", "波斯尼亚语"),
        "ka" | "geo" | "kat" => pick("Georgian", "格鲁吉亚语"),
        "hy" | "arm" | "hye" => pick("Armenian", "亚美尼亚语"),
        "az" | "aze" => pick("Azerbaijani", "阿塞拜疆语"),
        "kk" | "kaz" => pick("Kazakh", "哈萨克语"),
        "mn" | "mon" => pick("Mongolian", "蒙古语"),
        "my" | "mya" | "bur" => pick("Burmese", "缅甸语"),
        "km" | "khm" => pick("Khmer", "高棉语"),
        "lo" | "lao" => pick("Lao", "老挝语"),
        _ => None,
    }
}

fn non_empty_str(v: Option<&Value>) -> Option<String> {
    v.and_then(Value::as_str)
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(str::to_owned)
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::media::MediaSubtitleFormat;

    #[test]
    fn builds_audio_subtitle_and_video_quality_tracks() {
        let raw = json!([
            { "id": 1, "type": "video", "demux-w": 1920, "demux-h": 1080, "demux-bitrate": 6000000, "selected": true },
            { "id": 2, "type": "video", "demux-w": 1280, "demux-h": 720, "demux-bitrate": 2500000, "selected": false },
            { "id": 1, "type": "audio", "lang": "eng", "codec": "truehd", "demux-channel-count": 8, "selected": true },
            { "id": 2, "type": "audio", "lang": "jpn", "codec": "aac", "demux-channel-count": 2, "selected": false },
            { "id": 1, "type": "sub", "title": "Signs & Songs", "lang": "eng", "codec": "ass", "selected": false }
        ]);
        let parsed = parse_track_list(&raw);
        let ext = vec![ExternalSub {
            index: 0,
            url: "https://a.com/zh.srt".to_owned(),
            name: Some("简体中文".to_owned()),
            language: Some("zh-Hans".to_owned()),
            format: MediaSubtitleFormat::Srt,
            headers: BTreeMap::new(),
            isolate_headers: false,
            mpv_sid: None,
        }];
        let event = build_tracks_event(&parsed, &ext);
        let eng = language_display_name("eng").unwrap();
        let jpn = language_display_name("jpn").unwrap();
        let stereo = tr!("codec.stereo");
        assert_eq!(event["audio"][0]["id"], "a:1");
        assert_eq!(event["audio"][0]["label"], format!("{eng} · TrueHD 7.1"));
        assert_eq!(event["audio"][1]["label"], format!("{jpn} · AAC {stereo}"));
        assert_eq!(event["text"][0]["id"], "s:1");
        assert_eq!(event["text"][0]["label"], "Signs & Songs");
        assert_eq!(event["text"][1]["id"], "ext:0");
        assert_eq!(event["text"][1]["label"], "简体中文");
        assert_eq!(event["textOff"], true);
        assert_eq!(event["video"], json!([1080, 720]));
        assert_eq!(
            language_display_name_for("eng", Language::En),
            Some("English")
        );
        assert_eq!(language_display_name_for("eng", Language::Zh), Some("英语"));
        assert_eq!(
            language_display_name_for("zh-Hans", Language::Zh),
            Some("简体中文")
        );
    }

    #[test]
    fn quality_selection_matches_tier_rules() {
        let raw = json!([
            { "id": 1, "type": "video", "demux-h": 2160, "demux-bitrate": 15000000 },
            { "id": 2, "type": "video", "demux-h": 1080, "demux-bitrate": 5000000 },
            { "id": 3, "type": "video", "demux-h": 720, "demux-bitrate": 2000000 }
        ]);
        let tracks = parse_track_list(&raw);
        assert_eq!(choose_video_track_id(&tracks, QualityPref::Auto), None);
        assert_eq!(
            choose_video_track_id(&tracks, QualityPref::Highest),
            Some(1)
        );
        assert_eq!(
            choose_video_track_id(&tracks, QualityPref::MaxHeight(1080)),
            Some(2)
        );
        assert_eq!(
            choose_video_track_id(&tracks, QualityPref::MaxHeight(480)),
            Some(3)
        );
    }

    #[test]
    fn telemetry_formats_hdr_bit_depth_and_decoders() {
        let t = StreamTelemetry {
            video_params: json!({
                "w": 3840,
                "h": 2160,
                "gamma": "pq",
                "pixelformat": "p010"
            }),
            audio_params: json!({
                "samplerate": 48000,
                "channel-count": 6
            }),
            audio_out_params: Value::Null,
            video_codec: "hevc (HEVC)".to_owned(),
            audio_codec_name: "eac3".to_owned(),
            audio_codec_desc: "ATSC A/52B".to_owned(),
            hwdec_current: "no".to_owned(),
            container_fps: 23.976,
            estimated_vf_fps: 24.0,
            video_bitrate: 18_500_000.0,
            audio_bitrate: 640_000.0,
            dropped_frames: 2,
            display_hdr: vec!["HDR10".to_owned(), "HLG".to_owned()],
            audio_passthrough_capabilities: Vec::new(),
        };
        let out = t.to_json();
        assert_eq!(out["video"]["width"], 3840);
        assert_eq!(out["video"]["codec"], "HEVC");
        assert_eq!(out["video"]["range"], "HDR10");
        assert_eq!(out["video"]["bitDepth"], 10);
        assert_eq!(out["video"]["decoder"], "FFmpeg (hevc)");
        assert_eq!(out["audio"]["codec"], "E-AC-3");
        assert_eq!(out["audio"]["channels"], "5.1");
        assert_eq!(out["audio"]["decoder"], "FFmpeg (eac3)");
        assert_eq!(out["audio"]["passthrough"], false);
        assert_eq!(out["droppedFrames"], 2);
        assert_eq!(out["displayHdr"], json!(["HDR10", "HLG"]));
        assert_eq!(out["audioPassthroughCapabilities"], json!([]));
    }

    #[test]
    fn telemetry_detects_spdif_passthrough_and_preserves_host_capabilities() {
        let mut t = StreamTelemetry {
            audio_params: json!({ "samplerate": 48000, "channel-count": 6 }),
            audio_out_params: json!({ "format": "spdif-eac3", "samplerate": 192000 }),
            audio_codec_name: "eac3".to_owned(),
            audio_codec_desc: "ATSC A/52B".to_owned(),
            display_hdr: vec!["HDR10".to_owned()],
            audio_passthrough_capabilities: vec![
                "AC-3".to_owned(),
                "E-AC-3".to_owned(),
                "DTS".to_owned(),
            ],
            ..Default::default()
        };
        let spdif_out = t.to_json();
        assert_eq!(spdif_out["audio"]["passthrough"], true);
        assert_eq!(
            spdif_out["audioPassthroughCapabilities"],
            json!(["AC-3", "E-AC-3", "DTS"])
        );

        // Fallback detection via `audio-codec` description mentioning `spdif`.
        t.audio_out_params = json!({ "format": "floatp" });
        assert_eq!(t.to_json()["audio"]["passthrough"], false);
        t.audio_codec_desc = "spdif (ac3)".to_owned();
        assert_eq!(t.to_json()["audio"]["passthrough"], true);

        // Episode reset clears per-episode audio_out_params while retaining host capabilities.
        t.reset_for_episode();
        assert_eq!(t.audio_out_params, Value::Null);
        assert_eq!(t.display_hdr, vec!["HDR10"]);
        assert_eq!(
            t.audio_passthrough_capabilities,
            vec!["AC-3", "E-AC-3", "DTS"]
        );
    }

    #[test]
    fn enriches_missing_and_und_bluray_track_languages_by_demux_id() {
        let raw = json!([
            { "id": 1, "type": "video", "demux-id": 0x1011, "demux-h": 2160, "selected": true },
            { "id": 1, "type": "audio", "demux-id": 0x1100, "codec": "truehd", "demux-channel-count": 8, "selected": true },
            { "id": 2, "type": "audio", "demux-id": 0x1101, "lang": "und", "codec": "ac3", "demux-channel-count": 6, "selected": false },
            { "id": 3, "type": "audio", "demux-id": 0x1102, "lang": "fra", "codec": "dts", "demux-channel-count": 6, "selected": false },
            { "id": 1, "type": "sub", "demux-id": 0x1200, "codec": "hdmv_pgs_subtitle", "selected": false },
            { "id": 2, "type": "sub", "demux-id": 0x1201, "external": true, "codec": "subrip", "selected": false },
            { "id": 3, "type": "sub", "codec": "hdmv_pgs_subtitle", "selected": false }
        ]);
        let pid_langs = parse_disc_track_languages(
            r#"{"4113":"eng","4352":"eng","4353":"zho","4354":"jpn","4608":"jpn","4609":"kor","bad":"eng","-1":"eng","4700":"und"}"#,
        );
        assert_eq!(pid_langs.get(&0x1100).map(String::as_str), Some("eng"));
        assert_eq!(pid_langs.get(&0x1101).map(String::as_str), Some("zho"));
        assert_eq!(pid_langs.get(&0x1200).map(String::as_str), Some("jpn"));
        assert!(!pid_langs.contains_key(&-1));
        assert!(!pid_langs.contains_key(&4700));

        let mut tracks = parse_track_list(&raw);
        enrich_track_languages(&mut tracks, &pid_langs);

        // Video and external subtitle tracks are never mutated.
        assert_eq!(tracks[0].lang, None);
        assert_eq!(tracks[5].lang, None);
        // Existing non-und container language is preserved.
        assert_eq!(tracks[3].lang.as_deref(), Some("fra"));
        // Track without demux-id stays unenriched.
        assert_eq!(tracks[6].lang, None);
        // Embedded audio/subtitle tracks with missing or `und` lang get MPLS language by PID.
        assert_eq!(tracks[1].lang.as_deref(), Some("eng"));
        assert_eq!(tracks[2].lang.as_deref(), Some("zho"));
        assert_eq!(tracks[4].lang.as_deref(), Some("jpn"));

        let event = build_tracks_event(&tracks, &[]);
        let eng = language_display_name("eng").unwrap();
        let zho = language_display_name("zho").unwrap();
        let fra = language_display_name("fra").unwrap();
        let jpn = language_display_name("jpn").unwrap();
        assert_eq!(event["audio"][0]["label"], format!("{eng} · TrueHD 7.1"));
        assert_eq!(event["audio"][1]["label"], format!("{zho} · AC-3 5.1"));
        assert_eq!(event["audio"][2]["label"], format!("{fra} · DTS 5.1"));
        assert_eq!(event["text"][0]["label"], jpn);
    }

    #[test]
    fn parse_disc_track_languages_handles_invalid_inputs() {
        assert!(parse_disc_track_languages("").is_empty());
        assert!(parse_disc_track_languages("not json").is_empty());
        assert!(parse_disc_track_languages("[]").is_empty());
    }

    #[test]
    fn format_video_decoder_handles_zero_copy_copy_and_software() {
        // Zero-copy MediaCodec (AImageReader + EGL interop) and frame-copy MediaCodec.
        assert_eq!(
            format_video_decoder("mediacodec", "h264 (H.264 / AVC)"),
            "MediaCodec (mediacodec)"
        );
        assert_eq!(
            format_video_decoder(" mediacodec ", "hevc (HEVC)"),
            "MediaCodec (mediacodec)"
        );
        assert_eq!(
            format_video_decoder("mediacodec-copy", "hevc (HEVC)"),
            "MediaCodec (mediacodec-copy)"
        );

        // Windows and generic hardware decoders.
        assert_eq!(
            format_video_decoder("d3d11va", "hevc (HEVC)"),
            "D3D11VA (d3d11va)"
        );
        assert_eq!(
            format_video_decoder("d3d11va-copy", "av1 (AV1)"),
            "D3D11VA (d3d11va-copy)"
        );
        assert_eq!(
            format_video_decoder("dxva2-copy", "h264 (H.264)"),
            "DXVA2 (dxva2-copy)"
        );
        assert_eq!(
            format_video_decoder("nvdec", "hevc (HEVC)"),
            "NVDEC (nvdec)"
        );
        assert_eq!(
            format_video_decoder("vulkan", "av1 (AV1)"),
            "Vulkan (vulkan)"
        );
        assert_eq!(format_video_decoder("vaapi", "h264 (H.264)"), "HW (vaapi)");

        // Software fallback: `hwdec-current` == "no" or unavailable (None -> "").
        assert_eq!(format_video_decoder("no", "hevc (HEVC)"), "FFmpeg (hevc)");
        assert_eq!(format_video_decoder("NO", "h264 (H.264)"), "FFmpeg (h264)");
        assert_eq!(format_video_decoder("", "h264 (H.264)"), "FFmpeg (h264)");
        assert_eq!(
            format_video_decoder("", "libdav1d (dav1d AV1 decoder)"),
            "dav1d (SW)"
        );
        assert_eq!(
            format_video_decoder("no", "libdav1d (dav1d AV1 decoder)"),
            "dav1d (SW)"
        );
        assert_eq!(format_video_decoder("", ""), "FFmpeg (SW)");

        // End-to-end telemetry serialization for zero-copy `mediacodec` and `mediacodec-copy`.
        let mut telemetry = StreamTelemetry {
            video_params: json!({
                "w": 1920,
                "h": 1080,
                "pixelformat": "mediacodec",
                "hw-pixelformat": "nv12"
            }),
            video_codec: "h264 (H.264 / AVC / MPEG-4 AVC)".to_owned(),
            hwdec_current: "mediacodec".to_owned(),
            ..Default::default()
        };
        let zero_copy = telemetry.to_json();
        assert_eq!(zero_copy["video"]["decoder"], "MediaCodec (mediacodec)");
        assert_eq!(zero_copy["video"]["bitDepth"], 8);

        telemetry.hwdec_current = "mediacodec-copy".to_owned();
        assert_eq!(
            telemetry.to_json()["video"]["decoder"],
            "MediaCodec (mediacodec-copy)"
        );

        telemetry.hwdec_current.clear();
        assert_eq!(telemetry.to_json()["video"]["decoder"], "FFmpeg (h264)");
    }

    #[test]
    fn stremio_and_opensubtitles_iso_639_2_language_table_coverage() {
        let cases = [
            ("pob", "Portuguese (Brazil)", "巴西葡萄牙语"),
            ("pb", "Portuguese (Brazil)", "巴西葡萄牙语"),
            ("pt-BR", "Portuguese (Brazil)", "巴西葡萄牙语"),
            ("zht", "Chinese (Traditional)", "繁体中文"),
            ("zhs", "Chinese (Simplified)", "简体中文"),
            ("bul", "Bulgarian", "保加利亚语"),
            ("hrv", "Croatian", "克罗地亚语"),
            ("srp", "Serbian", "塞尔维亚语"),
            ("slv", "Slovenian", "斯洛文尼亚语"),
            ("slk", "Slovak", "斯洛伐克语"),
            ("est", "Estonian", "爱沙尼亚语"),
            ("lav", "Latvian", "拉脱维亚语"),
            ("lit", "Lithuanian", "立陶宛语"),
            ("cat", "Catalan", "加泰罗尼亚语"),
            ("baq", "Basque", "巴斯克语"),
            ("eus", "Basque", "巴斯克语"),
            ("glg", "Galician", "加利西亚语"),
            ("per", "Persian", "波斯语"),
            ("fas", "Persian", "波斯语"),
            ("ben", "Bengali", "孟加拉语"),
            ("tam", "Tamil", "泰米尔语"),
            ("tel", "Telugu", "泰卢固语"),
            ("urd", "Urdu", "乌尔都语"),
            ("tgl", "Tagalog", "他加禄语"),
            ("ice", "Icelandic", "冰岛语"),
            ("isl", "Icelandic", "冰岛语"),
            ("alb", "Albanian", "阿尔巴尼亚语"),
            ("sqi", "Albanian", "阿尔巴尼亚语"),
            ("mac", "Macedonian", "马其顿语"),
            ("mkd", "Macedonian", "马其顿语"),
            ("bos", "Bosnian", "波斯尼亚语"),
            ("geo", "Georgian", "格鲁吉亚语"),
            ("kat", "Georgian", "格鲁吉亚语"),
            ("arm", "Armenian", "亚美尼亚语"),
            ("hye", "Armenian", "亚美尼亚语"),
            ("aze", "Azerbaijani", "阿塞拜疆语"),
            ("kaz", "Kazakh", "哈萨克语"),
            ("mon", "Mongolian", "蒙古语"),
            ("mya", "Burmese", "缅甸语"),
            ("bur", "Burmese", "缅甸语"),
            ("khm", "Khmer", "高棉语"),
            ("lao", "Lao", "老挝语"),
        ];
        for (code, expected_en, expected_zh) in cases {
            assert_eq!(
                language_display_name_for(code, Language::En),
                Some(expected_en),
                "EN mismatch for {code}"
            );
            assert_eq!(
                language_display_name_for(code, Language::Zh),
                Some(expected_zh),
                "ZH mismatch for {code}"
            );
        }
    }

    #[test]
    fn info_emitter_ignores_estimated_vf_fps_when_container_fps_is_present() {
        let mut emitter = InfoEmitter::new(vec!["HDR10".to_owned()], Vec::new());
        let _ = emitter.emit_initial();
        emitter.telemetry.video_params = json!({ "w": 1920, "h": 1080 });
        emitter.telemetry.video_codec = "h264".to_owned();
        assert!(emitter.emit_immediate().is_some());

        let emitted = emitter
            .update_container_fps(23.976)
            .expect("container_fps should emit immediately");
        let parsed: Value = serde_json::from_str(&emitted).unwrap();
        assert_eq!(parsed["video"]["frameRate"], 23.976);

        // Once container_fps > 0, estimated-vf-fps must be dropped completely regardless of elapsed time.
        let t0 = Instant::now();
        assert!(emitter.update_estimated_vf_fps(24.0, t0).is_none());
        assert!(
            emitter
                .update_estimated_vf_fps(59.94, t0 + Duration::from_secs(10))
                .is_none()
        );
        assert_eq!(emitter.telemetry.estimated_vf_fps, 0.0);
    }

    #[test]
    fn info_emitter_throttles_bitrate_and_keeps_structural_updates_immediate() {
        let mut emitter = InfoEmitter::new(Vec::new(), Vec::new());
        let initial = emitter.emit_initial();
        let t0 = Instant::now();

        // Bitrate arriving before video_params/video_codec produces the same `video: null` JSON and is skipped
        // without arming the throttle timer.
        assert!(emitter.update_video_bitrate(2_000_000.0, t0).is_none());
        assert_eq!(emitter.telemetry.to_json().to_string(), initial);

        // Structural metadata emits immediately (carrying the already-recorded bitrate).
        emitter.telemetry.video_params = json!({ "w": 1920, "h": 1080 });
        emitter.telemetry.video_codec = "h264".to_owned();
        emitter.telemetry.audio_params = json!({ "samplerate": 48000, "channel-count": 2 });
        emitter.telemetry.audio_codec_name = "aac".to_owned();
        let structural = emitter
            .emit_immediate()
            .expect("structural update should emit immediately");
        let parsed: Value = serde_json::from_str(&structural).unwrap();
        assert_eq!(parsed["video"]["bitrate"], 2_000_000);

        // Identical structural re-emit is deduplicated.
        assert!(emitter.emit_immediate().is_none());

        // First changed bitrate emits immediately and arms the 2000ms throttle window.
        let first_br = emitter
            .update_video_bitrate(2_500_000.0, t0)
            .expect("first bitrate change should emit");
        assert_eq!(
            serde_json::from_str::<Value>(&first_br).unwrap()["video"]["bitrate"],
            2_500_000
        );

        // Bitrate and estimated-fps updates within 2000ms are suppressed while state is still updated.
        assert!(
            emitter
                .update_video_bitrate(2_800_000.0, t0 + Duration::from_millis(500))
                .is_none()
        );
        assert!(
            emitter
                .update_audio_bitrate(128_000.0, t0 + Duration::from_millis(1200))
                .is_none()
        );
        assert!(
            emitter
                .update_estimated_vf_fps(29.97, t0 + Duration::from_millis(1999))
                .is_none()
        );

        // Structural hwdec change inside the throttle window must still emit immediately.
        emitter.telemetry.hwdec_current = "mediacodec".to_owned();
        let hwdec_emit = emitter
            .emit_immediate()
            .expect("structural decoder change must bypass bitrate throttle");
        let hwdec_val: Value = serde_json::from_str(&hwdec_emit).unwrap();
        assert_eq!(hwdec_val["video"]["decoder"], "MediaCodec (mediacodec)");
        assert_eq!(hwdec_val["video"]["bitrate"], 2_800_000);
        assert_eq!(hwdec_val["audio"]["bitrate"], 128_000);

        // At +2000ms, a sample rounding to the same already-emitted bitrate is skipped (deduped).
        assert!(
            emitter
                .update_video_bitrate(2_800_000.2, t0 + INFO_THROTTLE_INTERVAL)
                .is_none()
        );

        // After the next throttle window (+4000ms), a new bitrate emits cleanly.
        let next_br = emitter
            .update_video_bitrate(3_200_000.0, t0 + INFO_THROTTLE_INTERVAL * 2)
            .expect("changed bitrate after throttle interval should emit");
        assert_eq!(
            serde_json::from_str::<Value>(&next_br).unwrap()["video"]["bitrate"],
            3_200_000
        );

        // Episode reset clears both dedup and throttle timers.
        emitter.reset_for_episode();
        let _ = emitter.emit_initial();
        emitter.telemetry.video_codec = "hevc".to_owned();
        assert!(emitter.emit_immediate().is_some());
        assert!(
            emitter
                .update_video_bitrate(4_000_000.0, t0 + INFO_THROTTLE_INTERVAL * 2)
                .is_some()
        );
    }

    #[test]
    fn info_emitter_throttles_estimated_vf_fps_when_container_fps_is_absent() {
        let mut emitter = InfoEmitter::new(Vec::new(), Vec::new());
        let _ = emitter.emit_initial();
        emitter.telemetry.video_codec = "h264".to_owned();
        assert!(emitter.emit_immediate().is_some());

        let t0 = Instant::now();
        let first = emitter
            .update_estimated_vf_fps(24.0, t0)
            .expect("first estimated-vf-fps should emit when container_fps is 0");
        assert_eq!(
            serde_json::from_str::<Value>(&first).unwrap()["video"]["frameRate"],
            24.0
        );
        assert!(
            emitter
                .update_estimated_vf_fps(24.5, t0 + Duration::from_millis(1000))
                .is_none()
        );
        let second = emitter
            .update_estimated_vf_fps(25.0, t0 + INFO_THROTTLE_INTERVAL)
            .expect("estimated-vf-fps after throttle interval should emit");
        assert_eq!(
            serde_json::from_str::<Value>(&second).unwrap()["video"]["frameRate"],
            25.0
        );
        assert!(
            emitter
                .update_estimated_vf_fps(f64::NAN, t0 + INFO_THROTTLE_INTERVAL * 2)
                .is_none()
        );
        assert!(
            emitter
                .update_video_bitrate(f64::INFINITY, t0 + INFO_THROTTLE_INTERVAL * 2)
                .is_none()
        );
    }

    #[test]
    fn dual_subtitle_main_selection_and_bitmap_support_flags() {
        let raw = json!([
            { "id": 1, "type": "sub", "title": "简体中文", "lang": "zh-Hans", "codec": "subrip", "selected": true, "main-selection": 0 },
            { "id": 2, "type": "sub", "title": "English", "lang": "eng", "codec": "ass", "selected": true, "main-selection": 1 },
            { "id": 3, "type": "sub", "title": "Blu-ray PGS", "lang": "eng", "codec": "hdmv_pgs_subtitle", "selected": false },
            { "id": 4, "type": "sub", "title": "DVD", "lang": "jpn", "codec": "dvd_subtitle", "selected": false },
            { "id": 5, "type": "sub", "title": "DVB", "lang": "fra", "codec": "dvb_subtitle", "selected": false },
            { "id": 6, "type": "sub", "title": "XSUB", "lang": "spa", "codec": "xsub", "selected": false },
            { "id": 7, "type": "sub", "title": "Ext Loaded", "lang": "eng", "codec": "subrip", "external": true, "selected": false }
        ]);
        let parsed = parse_track_list(&raw);
        let ext = vec![
            ExternalSub {
                index: 0,
                url: "https://subs.example/en.srt".to_owned(),
                name: Some("External EN".to_owned()),
                language: Some("en".to_owned()),
                format: MediaSubtitleFormat::Srt,
                headers: BTreeMap::new(),
                isolate_headers: false,
                mpv_sid: Some(7),
            },
            ExternalSub {
                index: 1,
                url: "https://subs.example/movie.sup".to_owned(),
                name: Some("External PGS".to_owned()),
                language: Some("zh".to_owned()),
                format: MediaSubtitleFormat::Auto,
                headers: BTreeMap::new(),
                isolate_headers: false,
                mpv_sid: None,
            },
            ExternalSub {
                index: 2,
                url: "https://subs.example/movie.idx".to_owned(),
                name: Some("External VobSub".to_owned()),
                language: Some("en".to_owned()),
                format: MediaSubtitleFormat::Idx,
                headers: BTreeMap::new(),
                isolate_headers: false,
                mpv_sid: None,
            },
        ];

        let event = build_tracks_event(&parsed, &ext);
        assert_eq!(event["textOff"], false);
        assert_eq!(event["secondaryTextOff"], false);
        assert_eq!(event["text"][0]["id"], "s:1");
        assert_eq!(event["text"][0]["selected"], true);
        assert_eq!(event["text"][0]["secondarySelected"], false);
        assert_eq!(event["text"][0]["secondarySupported"], true);

        assert_eq!(event["text"][1]["id"], "s:2");
        assert_eq!(event["text"][1]["selected"], false);
        assert_eq!(event["text"][1]["secondarySelected"], true);
        assert_eq!(event["text"][1]["secondarySupported"], true);

        // All four bitmap codecs report secondarySupported: false.
        assert_eq!(event["text"][2]["secondarySupported"], false);
        assert_eq!(event["text"][3]["secondarySupported"], false);
        assert_eq!(event["text"][4]["secondarySupported"], false);
        assert_eq!(event["text"][5]["secondarySupported"], false);

        // External text vs bitmap (.sup / .idx).
        assert_eq!(event["text"][6]["id"], "ext:0");
        assert_eq!(event["text"][6]["secondarySupported"], true);
        assert_eq!(event["text"][7]["id"], "ext:1");
        assert_eq!(event["text"][7]["secondarySupported"], false);
        assert_eq!(event["text"][8]["id"], "ext:2");
        assert_eq!(event["text"][8]["secondarySupported"], false);

        // Test fallback normalization when mpv omits `main-selection` on two selected tracks.
        let mut no_main_sel = parse_track_list(&json!([
            { "id": 1, "type": "sub", "codec": "subrip", "selected": true },
            { "id": 2, "type": "sub", "codec": "subrip", "selected": true }
        ]));
        normalize_sub_main_selection(&mut no_main_sel, Some(2), Some(1));
        assert_eq!(active_sub_ids(&no_main_sel), (Some(2), Some(1)));

        // Parse mpv sid strings cleanly into 3-state Id / Off / Auto.
        assert_eq!(parse_mpv_sid("3"), MpvSidProp::Id(3));
        assert_eq!(parse_mpv_sid(" 42 "), MpvSidProp::Id(42));
        assert_eq!(parse_mpv_sid("no"), MpvSidProp::Off);
        assert_eq!(parse_mpv_sid("NO"), MpvSidProp::Off);
        assert_eq!(parse_mpv_sid("false"), MpvSidProp::Off);
        assert_eq!(parse_mpv_sid("0"), MpvSidProp::Off);
        assert_eq!(parse_mpv_sid("auto"), MpvSidProp::Auto);
        assert_eq!(parse_mpv_sid("AUTO"), MpvSidProp::Auto);
        assert_eq!(parse_mpv_sid(""), MpvSidProp::Auto);
        assert_eq!(parse_mpv_sid("-1"), MpvSidProp::Auto);
        assert_eq!(MpvSidProp::Id(3).id(), Some(3));
        assert_eq!(MpvSidProp::Off.id(), None);
        assert_eq!(MpvSidProp::Auto.id(), None);
    }

    #[test]
    fn dual_subtitle_collision_off_and_external_slot_rules() {
        let tracks = parse_track_list(&json!([
            { "id": 1, "type": "sub", "codec": "subrip", "selected": true, "main-selection": 0 },
            { "id": 2, "type": "sub", "codec": "ass", "selected": true, "main-selection": 1 },
            { "id": 3, "type": "sub", "codec": "hdmv_pgs_subtitle", "selected": false }
        ]));
        let ext = vec![
            ExternalSub {
                index: 0,
                url: "https://subs.example/zh.srt".to_owned(),
                name: Some("ZH".to_owned()),
                language: Some("zh-Hans".to_owned()),
                format: MediaSubtitleFormat::Srt,
                headers: BTreeMap::new(),
                isolate_headers: false,
                mpv_sid: None,
            },
            ExternalSub {
                index: 1,
                url: "https://subs.example/pgs.sup".to_owned(),
                name: Some("PGS".to_owned()),
                language: Some("en".to_owned()),
                format: MediaSubtitleFormat::Auto,
                headers: BTreeMap::new(),
                isolate_headers: false,
                mpv_sid: None,
            },
        ];

        // Picking current secondary (s:2) as primary clears secondary-sid=no FIRST, then sets sid=2.
        let promote = plan_track_selection("text", "s:2", &tracks, &ext, Some(1), Some(2));
        assert_eq!(
            promote.actions,
            vec![
                TrackAction::SetProp("secondary-sid", "no".to_owned()),
                TrackAction::SetProp("sid", "2".to_owned()),
            ]
        );
        assert!(promote.mark_manual_sub);

        // Picking current primary (s:1) as secondary clears secondary cleanly without touching primary.
        let collide =
            plan_track_selection("secondary-text", "s:1", &tracks, &ext, Some(1), Some(2));
        assert_eq!(
            collide.actions,
            vec![TrackAction::SetProp("secondary-sid", "no".to_owned())]
        );
        // When secondary is already off, picking current primary as secondary is a clean no-op.
        let collide_off =
            plan_track_selection("secondary-text", "s:1", &tracks, &ext, Some(1), None);
        assert!(collide_off.actions.is_empty());

        // Turning primary text Off clears BOTH secondary-sid and sid.
        let off = plan_track_selection("text", "", &tracks, &ext, Some(1), Some(2));
        assert_eq!(
            off.actions,
            vec![
                TrackAction::SetProp("secondary-sid", "no".to_owned()),
                TrackAction::SetProp("sid", "no".to_owned()),
            ]
        );
        assert!(off.mark_manual_sub && off.mark_manual_secondary_sub);

        // Bitmap embedded (s:3) and external (.sup) tracks are rejected for secondary slot.
        assert!(
            plan_track_selection("secondary-text", "s:3", &tracks, &ext, Some(1), None)
                .actions
                .is_empty()
        );
        assert!(
            plan_track_selection("secondary-text", "ext:1", &tracks, &ext, Some(1), None)
                .actions
                .is_empty()
        );

        // Lazy external text subtitle in secondary slot loads via SubSlot::Secondary (never hijacks sid).
        let ext_sec = plan_track_selection("secondary-text", "ext:0", &tracks, &ext, Some(1), None);
        assert_eq!(
            ext_sec.actions,
            vec![TrackAction::LoadExternalSub {
                index: 0,
                slot: SubSlot::Secondary,
            }]
        );
        assert!(ext_sec.mark_manual_secondary_sub);

        // Resolving newly added external sub ID from `sub-add <path> cached`.
        let prev_ids: HashSet<i64> = [1, 2, 3].into_iter().collect();
        let after_add = parse_track_list(&json!([
            { "id": 1, "type": "sub", "selected": true, "main-selection": 0 },
            { "id": 4, "type": "sub", "external": true, "external-filename": "/cache/ntv-subs/g2-0.srt", "selected": false }
        ]));
        assert_eq!(
            resolve_added_external_sub_id(&after_add, "/cache/ntv-subs/g2-0.srt", &prev_ids),
            Some(4)
        );
    }

    #[test]
    fn language_matcher_distinguishes_zh_hans_zh_hant_original_and_forced() {
        let tracks = parse_track_list(&json!([
            { "id": 1, "type": "audio", "title": "国语配音", "lang": "zho", "default": true, "selected": true },
            { "id": 2, "type": "audio", "title": "English Original 5.1", "lang": "eng", "default": false, "selected": false },
            { "id": 3, "type": "audio", "title": "Director Commentary", "lang": "eng", "default": false, "selected": false },
            { "id": 4, "type": "audio", "title": "日本語", "lang": "jpn", "default": false, "selected": false },
            { "id": 1, "type": "sub", "title": "Forced Signs", "lang": "zh-Hans", "codec": "ass", "forced": true, "selected": false },
            { "id": 2, "type": "sub", "title": "简体中文", "lang": "chi", "codec": "subrip", "selected": false },
            { "id": 3, "type": "sub", "title": "繁體中文", "lang": "chi", "codec": "subrip", "selected": false },
            { "id": 4, "type": "sub", "title": "English PGS", "lang": "eng", "codec": "hdmv_pgs_subtitle", "selected": false },
            { "id": 5, "type": "sub", "title": "English SRT", "lang": "eng", "codec": "subrip", "selected": false }
        ]));

        // Original audio picks non-dub "English Original 5.1" over default dub "国语配音" and commentary.
        assert_eq!(
            choose_audio_track_id(&tracks, AudioLangPref::Original),
            Some(2)
        );
        assert_eq!(choose_audio_track_id(&tracks, AudioLangPref::En), Some(2));
        assert_eq!(choose_audio_track_id(&tracks, AudioLangPref::Zh), Some(1));
        assert_eq!(choose_audio_track_id(&tracks, AudioLangPref::Ja), Some(4));
        assert_eq!(choose_audio_track_id(&tracks, AudioLangPref::Auto), None);

        // Simplified prefers full non-forced `简体中文` (s:2) over forced signs (s:1) and skips `繁體中文` (s:3).
        assert_eq!(
            choose_primary_subtitle(&tracks, &[], SubtitleLangPref::ZhHans),
            Some(SubTrackRef::Embedded(2))
        );
        assert_eq!(
            choose_primary_subtitle(&tracks, &[], SubtitleLangPref::ZhHant),
            Some(SubTrackRef::Embedded(3))
        );
        // Secondary English skips bitmap PGS (s:4) and chooses text SRT (s:5).
        assert_eq!(
            choose_secondary_subtitle(
                &tracks,
                &[],
                SecondarySubtitleLangPref::En,
                Some(SubTrackRef::Embedded(2))
            ),
            Some(SubTrackRef::Embedded(5))
        );

        // ZhHans must NOT match an explicitly ZhHant-only track; generic `zh` matches both.
        let hant_only = parse_track_list(&json!([
            { "id": 1, "type": "sub", "title": "繁體中文", "lang": "zh-Hant", "codec": "subrip" }
        ]));
        assert_eq!(
            choose_primary_subtitle(&hant_only, &[], SubtitleLangPref::ZhHans),
            None
        );
        assert_eq!(
            choose_primary_subtitle(&hant_only, &[], SubtitleLangPref::Zh),
            Some(SubTrackRef::Embedded(1))
        );
    }

    #[test]
    fn auto_track_prefs_applies_once_respects_manual_override_and_handles_late_external_subs() {
        let tracks = parse_track_list(&json!([
            { "id": 1, "type": "audio", "lang": "eng", "selected": true },
            { "id": 2, "type": "audio", "lang": "jpn", "selected": false },
            { "id": 1, "type": "sub", "title": "English", "lang": "eng", "codec": "subrip", "selected": true, "main-selection": 0 }
        ]));
        let prefs = TrackPrefs {
            audio_lang: AudioLangPref::Ja,
            subtitle_lang: SubtitleLangPref::ZhHans,
            secondary_subtitle_lang: SecondarySubtitleLangPref::En,
        };
        let mut auto_state = AutoTrackState::default();

        // Initial load: audio switches to Japanese; no zh-Hans sub yet so auto_sub_applied stays false;
        // English is already primary so secondary cannot pick s:1 either.
        let initial = plan_auto_track_prefs(&tracks, &[], prefs, &mut auto_state, Some(1), None);
        assert_eq!(initial, vec![TrackAction::SetProp("aid", "2".to_owned())]);
        assert!(auto_state.auto_audio_applied);
        assert!(!auto_state.auto_sub_applied);
        assert!(!auto_state.auto_secondary_sub_applied);

        // Late external subtitle arrives (Stremio append_external_subtitles): zh-Hans triggers async primary load
        // while holding off secondary until primary takes over sid.
        let mut ext = vec![ExternalSub {
            index: 0,
            url: "https://stremio.example/zh.srt".to_owned(),
            name: Some("简体中文".to_owned()),
            language: Some("zh-Hans".to_owned()),
            format: MediaSubtitleFormat::Srt,
            headers: BTreeMap::new(),
            isolate_headers: true,
            mpv_sid: None,
        }];
        let on_append = plan_auto_track_prefs(&tracks, &ext, prefs, &mut auto_state, Some(1), None);
        assert_eq!(
            on_append,
            vec![TrackAction::LoadExternalSub {
                index: 0,
                slot: SubSlot::Primary,
            }]
        );
        assert!(auto_state.auto_sub_applied);
        assert!(!auto_state.auto_secondary_sub_applied);

        // Once ext:0 finishes loading into sid=2, secondary auto-select pairs it with embedded English (s:1).
        ext[0].mpv_sid = Some(2);
        let after_primary_load =
            plan_auto_track_prefs(&tracks, &ext, prefs, &mut auto_state, Some(2), None);
        assert_eq!(
            after_primary_load,
            vec![TrackAction::SetProp("secondary-sid", "1".to_owned())]
        );
        assert!(auto_state.auto_secondary_sub_applied);

        // Manual override guard: once user manually picks a subtitle, auto-prefs never overrides even on late subs.
        let mut manual_state = AutoTrackState::default();
        let manual = plan_track_selection("text", "s:1", &tracks, &[], Some(1), None);
        manual_state.record_manual(&manual);
        let after_manual =
            plan_auto_track_prefs(&tracks, &ext, prefs, &mut manual_state, Some(1), None);
        assert_eq!(
            after_manual,
            vec![TrackAction::SetProp("aid", "2".to_owned())]
        );

        // `subtitleLang: Off` turns both primary and secondary off and locks both slots.
        let mut off_state = AutoTrackState::default();
        let off_prefs = TrackPrefs {
            audio_lang: AudioLangPref::Auto,
            subtitle_lang: SubtitleLangPref::Off,
            secondary_subtitle_lang: SecondarySubtitleLangPref::En,
        };
        let off_actions =
            plan_auto_track_prefs(&tracks, &ext, off_prefs, &mut off_state, Some(1), Some(2));
        assert_eq!(
            off_actions,
            vec![
                TrackAction::SetProp("secondary-sid", "no".to_owned()),
                TrackAction::SetProp("sid", "no".to_owned()),
            ]
        );
        assert!(off_state.auto_sub_applied && off_state.auto_secondary_sub_applied);

        // `subtitleLang: Off` still emits explicit `sid=no` + `secondary-sid=no` even when `active_sid`
        // is initially `None` (e.g. HLS streams where subtitles arrive after load) so mpv leaves `"auto"`.
        let mut hls_off_state = AutoTrackState::default();
        let hls_tracks = parse_track_list(&json!([
            { "id": 1, "type": "audio", "lang": "eng", "selected": true }
        ]));
        let hls_off_actions =
            plan_auto_track_prefs(&hls_tracks, &[], off_prefs, &mut hls_off_state, None, None);
        assert_eq!(
            hls_off_actions,
            vec![
                TrackAction::SetProp("secondary-sid", "no".to_owned()),
                TrackAction::SetProp("sid", "no".to_owned()),
            ]
        );
        assert!(hls_off_state.auto_sub_applied && hls_off_state.auto_secondary_sub_applied);
        // Subsequent late subtitle arrival does not re-emit or override.
        assert!(
            plan_auto_track_prefs(&tracks, &ext, off_prefs, &mut hls_off_state, None, None)
                .is_empty()
        );
    }

    #[test]
    fn chapters_sort_deduplicate_and_classify_intro_outro_with_word_boundaries() {
        let raw = json!([
            { "title": "End Credits", "time": 1350.0 },
            { "title": "Part A", "time": 90.0 },
            { "title": "", "time": 0.0 },
            { "title": "OP1 - Theme", "time": 0.25 },
            { "title": "Duplicate near Part A", "time": 90.4 },
            { "title": "Stop & Open", "time": 600.0 },
            { "title": "Red Episode Edited", "time": 900.0 },
            { "title": "片尾曲", "time": 1350.45 },
            { "title": "Invalid negative", "time": -1.0 }
        ]);
        let chapters = parse_chapters(&raw);
        assert_eq!(chapters.len(), 5);
        // 0.0 untitled stub adopts "OP1 - Theme" from duplicate 0.25 (< 0.5s) and classifies as intro.
        assert_eq!(chapters[0].time, 0.0);
        assert_eq!(chapters[0].title.as_deref(), Some("OP1 - Theme"));
        assert_eq!(chapters[0].kind, Some(ChapterKind::Intro));

        assert_eq!(chapters[1].time, 90.0);
        assert_eq!(chapters[1].title.as_deref(), Some("Part A"));
        assert_eq!(chapters[1].kind, None);

        // False-positive boundary checks: "Stop & Open" and "Red Episode Edited" must NOT classify.
        assert_eq!(chapters[2].title.as_deref(), Some("Stop & Open"));
        assert_eq!(chapters[2].kind, None);
        assert_eq!(chapters[3].title.as_deref(), Some("Red Episode Edited"));
        assert_eq!(chapters[3].kind, None);

        // "End Credits" kept at 1350.0, duplicate "片尾曲" at 1350.45 (< 0.5s) dropped.
        assert_eq!(chapters[4].time, 1350.0);
        assert_eq!(chapters[4].title.as_deref(), Some("End Credits"));
        assert_eq!(chapters[4].kind, Some(ChapterKind::Outro));

        // Exhaustive intro/outro boundary cases.
        for intro in [
            "OP",
            "op",
            "OP2",
            "[OP]",
            "Opening",
            "Opening Credits",
            "Intro",
            "片头",
            "片頭曲",
        ] {
            assert_eq!(
                classify_chapter_kind(intro),
                Some(ChapterKind::Intro),
                "expected intro for {intro}"
            );
        }
        for outro in [
            "ED",
            "ed",
            "ED1",
            "[ED]",
            "Ending",
            "Outro",
            "Credits",
            "Closing Credits",
            "片尾",
        ] {
            assert_eq!(
                classify_chapter_kind(outro),
                Some(ChapterKind::Outro),
                "expected outro for {outro}"
            );
        }
        for normal in [
            "Open",
            "Top",
            "Stop",
            "Hope",
            "Operation",
            "Red",
            "Edited",
            "Episode",
            "ED2K",
            "Introspection",
            "Discredited",
        ] {
            assert_eq!(
                classify_chapter_kind(normal),
                None,
                "unexpected classification for {normal}"
            );
        }

        // Serialized event omits absent title / kind.
        let ev = build_chapters_event(&[
            Chapter {
                title: None,
                time: 0.0,
                kind: None,
            },
            Chapter {
                title: Some("Opening".to_owned()),
                time: 12.5,
                kind: Some(ChapterKind::Intro),
            },
        ]);
        assert_eq!(
            ev,
            json!({
                "chapters": [
                    { "time": 0.0 },
                    { "title": "Opening", "time": 12.5, "kind": "intro" }
                ]
            })
        );
    }
}
