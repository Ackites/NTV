//! Background `libmpv` event loop and lifecycle/property event handlers.

use std::{
    ffi::{CStr, c_void},
    sync::{Arc, atomic::Ordering},
    time::Instant,
};

use serde_json::json;

use super::{
    shared::{
        DROPPED_NOTIFY_INTERVAL, EngineState, OBS_AUDIO_BITRATE, OBS_AUDIO_CODEC,
        OBS_AUDIO_CODEC_NAME, OBS_AUDIO_OUT_PARAMS, OBS_AUDIO_PARAMS, OBS_CHAPTER_LIST,
        OBS_CONTAINER_FPS, OBS_CORE_IDLE, OBS_DECODER_DROPPED, OBS_DISPLAY_SWAPCHAIN, OBS_DURATION,
        OBS_EOF_REACHED, OBS_ESTIMATED_VF_FPS, OBS_HWDEC_CURRENT, OBS_PAUSE, OBS_PAUSED_FOR_CACHE,
        OBS_SECONDARY_SID, OBS_SID, OBS_SPEED, OBS_TIME_POS, OBS_TRACK_LIST, OBS_VIDEO_BITRATE,
        OBS_VIDEO_CODEC, OBS_VIDEO_PARAMS, OBS_VO_CONFIGURED, OBS_VO_DROPPED, PROGRESS_INTERVAL,
        REPLY_RELOAD_VIDEO, REPLY_SET_HWDEC, Shared, apply_video_quality, emit_progress_to_host,
        emit_to_host, ensure_disc_track_languages, notify_host_state,
    },
    subtitles::execute_track_actions,
};
use crate::mpv::{
    errors,
    ffi::{
        MPV_END_FILE_REASON_EOF, MPV_END_FILE_REASON_ERROR, MPV_EVENT_END_FILE,
        MPV_EVENT_FILE_LOADED, MPV_EVENT_LOG_MESSAGE, MPV_EVENT_PLAYBACK_RESTART,
        MPV_EVENT_PROPERTY_CHANGE, MPV_EVENT_SET_PROPERTY_REPLY, MPV_EVENT_SHUTDOWN,
        MPV_EVENT_START_FILE, MPV_EVENT_VIDEO_RECONFIG, MPV_FORMAT_DOUBLE, MPV_FORMAT_FLAG,
        MPV_FORMAT_INT64, MPV_FORMAT_NODE, MPV_FORMAT_NONE, MPV_FORMAT_STRING, mpv_event_end_file,
        mpv_event_log_message, mpv_event_property, mpv_node, node_to_json,
    },
    tracks::{self, MpvSidProp},
};

pub(super) fn event_loop(shared: Arc<Shared>) {
    let api = shared.api;
    let ctx = shared.handle.0;
    loop {
        if shared.shutting_down.load(Ordering::Acquire) {
            break;
        }
        let ev_ptr = unsafe { (api.wait_event)(ctx, -1.0) };
        if ev_ptr.is_null() {
            continue;
        }
        let ev = unsafe { &*ev_ptr };
        match ev.event_id {
            MPV_EVENT_SHUTDOWN => break,
            MPV_EVENT_LOG_MESSAGE => handle_log(&shared, ev.data),
            MPV_EVENT_SET_PROPERTY_REPLY => handle_set_property_reply(&shared, ev.reply_userdata),
            MPV_EVENT_START_FILE => handle_start_file(&shared),
            MPV_EVENT_FILE_LOADED => {
                if shared.host.observe_video_output() {
                    shared.host.on_video_output_change(api, ctx, None);
                }
                handle_file_loaded(&shared);
            }
            MPV_EVENT_VIDEO_RECONFIG => {
                if shared.host.observe_video_output() {
                    shared.host.on_video_output_change(api, ctx, None);
                }
                refresh_video_decoder_info(&shared);
            }
            MPV_EVENT_PLAYBACK_RESTART => {
                if shared.host.observe_video_output() {
                    shared.host.on_video_output_change(api, ctx, None);
                }
                handle_playback_restart(&shared);
            }
            MPV_EVENT_END_FILE => handle_end_file(&shared, ev.data),
            MPV_EVENT_PROPERTY_CHANGE => {
                handle_property_change(&shared, ev.reply_userdata, ev.data)
            }
            _ => {}
        }
    }
}

fn handle_log(shared: &Arc<Shared>, data: *mut c_void) {
    if data.is_null() {
        return;
    }
    let msg = unsafe { &*(data as *const mpv_event_log_message) };
    let level = cstr_lossy(msg.level);
    let prefix = cstr_lossy(msg.prefix);
    let text = cstr_lossy(msg.text).trim().to_owned();
    if text.is_empty() {
        return;
    }
    if level == "fatal" || level == "error" {
        log::warn!("mpv/{prefix}: {text}");
        let mut st = shared.state.lock().unwrap_or_else(|e| e.into_inner());
        st.last_error_log = Some(format!("{prefix}: {text}"));
    } else {
        log::debug!("mpv/{prefix} [{level}]: {text}");
    }
}

fn handle_start_file(shared: &Arc<Shared>) {
    {
        let mut st = shared.state.lock().unwrap_or_else(|e| e.into_inner());
        st.buffering = true;
        st.ended_reported = false;
    }
    emit_to_host(shared, "buffer", r#"{"isBuffering":true}"#);
    notify_host_state(shared);
}

fn handle_file_loaded(shared: &Arc<Shared>) {
    let api = shared.api;
    let ctx = shared.handle.0;
    let duration = api.get_prop_f64(ctx, "duration").unwrap_or(0.0).max(0.0);
    let width = api
        .get_prop_i64(ctx, "dwidth")
        .or_else(|| api.get_prop_i64(ctx, "width"))
        .unwrap_or(0)
        .max(0);
    let height = api
        .get_prop_i64(ctx, "dheight")
        .or_else(|| api.get_prop_i64(ctx, "height"))
        .unwrap_or(0)
        .max(0);
    let mut parsed_tracks = api
        .get_prop_node_json(ctx, "track-list")
        .map(|node| tracks::parse_track_list(&node));
    let sid_hint = api
        .get_prop_str(ctx, "sid")
        .and_then(|s| tracks::parse_mpv_sid(&s).id());
    let sec_sid_hint = api
        .get_prop_str(ctx, "secondary-sid")
        .and_then(|s| tracks::parse_mpv_sid(&s).id());
    let parsed_chapters = api
        .get_prop_node_json(ctx, "chapter-list")
        .map(|node| tracks::parse_chapters(&node))
        .unwrap_or_default();
    if parsed_tracks.as_ref().is_some_and(|list| !list.is_empty()) {
        ensure_disc_track_languages(shared);
    }
    let hwdec_current = api.get_prop_str(ctx, "hwdec-current").unwrap_or_default();
    let video_codec = api.get_prop_str(ctx, "video-codec");
    let audio_out_params = api.get_prop_node_json(ctx, "audio-out-params");

    let (should_emit_load, tracks_json, chapters_json, info_json, chosen_vid, auto_actions) = {
        let mut st = shared.state.lock().unwrap_or_else(|e| e.into_inner());
        st.duration_sec = duration;
        st.buffering = false;
        let emit_load = !st.load_reported;
        st.load_reported = true;
        st.info.telemetry.hwdec_current = hwdec_current;
        if let Some(vc) = video_codec
            && !vc.is_empty()
        {
            st.info.telemetry.video_codec = vc;
        }
        if let Some(aop) = audio_out_params {
            st.info.telemetry.audio_out_params = aop;
        }
        if let Some(mut list) = parsed_tracks.take() {
            if let Some(langs) = st.disc_track_languages.as_ref() {
                tracks::enrich_track_languages(&mut list, langs);
            }
            tracks::normalize_sub_main_selection(&mut list, sid_hint, sec_sid_hint);
            let (p_sid, s_sid) = tracks::active_sub_ids(&list);
            st.active_sid = p_sid;
            st.active_secondary_sid = s_sid;
            if let Some(vid) = list
                .iter()
                .find(|t| t.kind == "video" && t.selected)
                .map(|t| t.id)
            {
                st.last_selected_vid = Some(vid);
            }
            st.tracks = list;
        }
        let chosen = if !st.quality_applied_for_load {
            st.quality_applied_for_load = true;
            tracks::choose_video_track_id(&st.tracks, st.quality)
        } else {
            None
        };
        let auto_actions = {
            let prefs = st.track_prefs;
            let active_sid = st.active_sid;
            let active_sec = st.active_secondary_sid;
            let EngineState {
                tracks,
                external_subs,
                auto_track,
                ..
            } = &mut *st;
            tracks::plan_auto_track_prefs(
                tracks,
                external_subs,
                prefs,
                auto_track,
                active_sid,
                active_sec,
            )
        };
        let tr = tracks::build_tracks_event(&st.tracks, &st.external_subs).to_string();
        st.last_tracks_json = Some(tr.clone());
        st.chapters = parsed_chapters;
        let ch_str = tracks::build_chapters_event(&st.chapters).to_string();
        let ch_emit = if st.last_chapters_json.as_deref() != Some(ch_str.as_str()) {
            st.last_chapters_json = Some(ch_str.clone());
            Some(ch_str)
        } else {
            None
        };
        (
            emit_load,
            tr,
            ch_emit,
            st.info.emit_immediate(),
            chosen,
            auto_actions,
        )
    };

    if chosen_vid.is_some() {
        apply_video_quality(api, ctx, chosen_vid);
    }
    if !auto_actions.is_empty() {
        execute_track_actions(shared, auto_actions);
    }

    emit_to_host(shared, "buffer", r#"{"isBuffering":false}"#);
    if should_emit_load {
        let payload = json!({
            "duration": duration,
            "size": { "width": width, "height": height },
        });
        emit_to_host(shared, "load", &payload.to_string());
    }
    emit_to_host(shared, "tracks", &tracks_json);
    if let Some(ch) = chapters_json {
        emit_to_host(shared, "chapters", &ch);
    }
    if let Some(info) = info_json {
        emit_to_host(shared, "info", &info);
    }
    notify_host_state(shared);
}

fn handle_playback_restart(shared: &Arc<Shared>) {
    let pos = shared
        .api
        .get_prop_f64(shared.handle.0, "time-pos")
        .unwrap_or(0.0)
        .max(0.0);
    let duration = {
        let mut st = shared.state.lock().unwrap_or_else(|e| e.into_inner());
        st.position_sec = pos;
        st.last_progress_emit = Some(Instant::now());
        st.duration_sec
    };
    emit_progress_to_host(shared, pos, duration);
    refresh_video_decoder_info(shared);
    notify_host_state(shared);
}

fn handle_set_property_reply(shared: &Arc<Shared>, reply_userdata: u64) {
    match reply_userdata {
        REPLY_RELOAD_VIDEO => {
            let done = {
                let mut st = shared.state.lock().unwrap_or_else(|e| e.into_inner());
                st.video_reload_pending = st.video_reload_pending.saturating_sub(1);
                st.video_reload_pending == 0
            };
            if done {
                refresh_video_decoder_info(shared);
            }
        }
        REPLY_SET_HWDEC => refresh_video_decoder_info(shared),
        _ => {}
    }
}

/// Polls live `hwdec-current` and `video-codec` directly from `libmpv` and emits `info` when changed.
///
/// mpv 0.36 does not reliably emit `MPV_EVENT_PROPERTY_CHANGE` for `hwdec-current` across runtime
/// `hwdec` switches when frame dimensions and pixel format stay unchanged, so we also query live
/// values on `VIDEO_RECONFIG`, `VIDEO_PARAMS`, `PLAYBACK_RESTART`, and `hwdec`/`vid` reload replies.
fn refresh_video_decoder_info(shared: &Arc<Shared>) {
    let api = shared.api;
    let ctx = shared.handle.0;
    let hwdec = api.get_prop_str(ctx, "hwdec-current").unwrap_or_default();
    let video_codec = api.get_prop_str(ctx, "video-codec");
    let info_opt = {
        let mut st = shared.state.lock().unwrap_or_else(|e| e.into_inner());
        if !st.has_media || st.video_reload_pending > 0 {
            return;
        }
        let mut changed = false;
        if st.info.telemetry.hwdec_current != hwdec {
            log::info!(
                "ntv.player: active video hwdec changed {:?} -> {:?}",
                st.info.telemetry.hwdec_current,
                hwdec
            );
            st.info.telemetry.hwdec_current = hwdec;
            changed = true;
        }
        if let Some(vc) = video_codec
            && !vc.is_empty()
            && st.info.telemetry.video_codec != vc
        {
            st.info.telemetry.video_codec = vc;
            changed = true;
        }
        if changed {
            st.info.emit_immediate()
        } else {
            None
        }
    };
    if let Some(info) = info_opt {
        emit_to_host(shared, "info", &info);
    }
}

fn handle_end_file(shared: &Arc<Shared>, data: *mut c_void) {
    if data.is_null() {
        return;
    }
    let end = unsafe { &*(data as *const mpv_event_end_file) };
    if end.reason == MPV_END_FILE_REASON_EOF {
        let emit_end = {
            let mut st = shared.state.lock().unwrap_or_else(|e| e.into_inner());
            if st.has_media && st.load_reported && !st.ended_reported {
                st.ended_reported = true;
                st.buffering = false;
                true
            } else {
                false
            }
        };
        if emit_end {
            emit_to_host(shared, "end", "{}");
            notify_host_state(shared);
        }
        return;
    }

    if end.reason == MPV_END_FILE_REASON_ERROR {
        let Some((stream_id, proxy_session, last_log)) = ({
            let mut st = shared.state.lock().unwrap_or_else(|e| e.into_inner());
            if !st.has_media {
                None
            } else {
                st.buffering = false;
                Some((
                    st.active_stream_id,
                    st.active_proxy_session.clone(),
                    st.last_error_log.take(),
                ))
            }
        }) else {
            return;
        };
        let source_err = shared.host.take_source_error(stream_id, &proxy_session);
        let mpv_msg = shared.api.error_text(end.error);
        let payload = errors::build_error_payload(
            source_err.as_deref(),
            end.error,
            &mpv_msg,
            last_log.as_deref(),
        );
        emit_to_host(shared, "buffer", r#"{"isBuffering":false}"#);
        emit_to_host(shared, "error", &payload.to_string());
        notify_host_state(shared);
    }
}

fn handle_property_change(shared: &Arc<Shared>, obs_id: u64, data: *mut c_void) {
    if data.is_null() {
        return;
    }
    let prop = unsafe { &*(data as *const mpv_event_property) };
    match obs_id {
        OBS_DURATION if prop.format == MPV_FORMAT_DOUBLE && !prop.data.is_null() => {
            let dur = unsafe { *(prop.data as *const f64) };
            if dur.is_finite() && dur >= 0.0 {
                {
                    let mut st = shared.state.lock().unwrap_or_else(|e| e.into_inner());
                    st.duration_sec = dur;
                }
                notify_host_state(shared);
            }
        }
        OBS_TIME_POS if prop.format == MPV_FORMAT_DOUBLE && !prop.data.is_null() => {
            let pos = unsafe { *(prop.data as *const f64) };
            if !pos.is_finite() || pos < 0.0 {
                return;
            }
            let emit = {
                let mut st = shared.state.lock().unwrap_or_else(|e| e.into_inner());
                st.position_sec = pos;
                let now = Instant::now();
                let due = st
                    .last_progress_emit
                    .is_none_or(|t| now.duration_since(t) >= PROGRESS_INTERVAL);
                if due && st.load_reported {
                    st.last_progress_emit = Some(now);
                    Some(st.duration_sec)
                } else {
                    None
                }
            };
            if let Some(dur) = emit {
                emit_progress_to_host(shared, pos, dur);
            }
        }
        OBS_PAUSED_FOR_CACHE if prop.format == MPV_FORMAT_FLAG && !prop.data.is_null() => {
            let flag = unsafe { *(prop.data as *const i32) } != 0;
            let changed = {
                let mut st = shared.state.lock().unwrap_or_else(|e| e.into_inner());
                if st.buffering != flag && st.has_media {
                    st.buffering = flag;
                    true
                } else {
                    false
                }
            };
            if changed {
                let json_str = if flag {
                    r#"{"isBuffering":true}"#
                } else {
                    r#"{"isBuffering":false}"#
                };
                emit_to_host(shared, "buffer", json_str);
                notify_host_state(shared);
            }
        }
        OBS_CORE_IDLE if prop.format == MPV_FORMAT_FLAG && !prop.data.is_null() => {
            let flag = unsafe { *(prop.data as *const i32) } != 0;
            {
                let mut st = shared.state.lock().unwrap_or_else(|e| e.into_inner());
                st.core_idle = flag;
            }
            notify_host_state(shared);
        }
        OBS_PAUSE if prop.format == MPV_FORMAT_FLAG && !prop.data.is_null() => {
            let flag = unsafe { *(prop.data as *const i32) } != 0;
            {
                let mut st = shared.state.lock().unwrap_or_else(|e| e.into_inner());
                st.mpv_paused = flag;
            }
            notify_host_state(shared);
        }
        OBS_EOF_REACHED if prop.format == MPV_FORMAT_FLAG && !prop.data.is_null() => {
            let reached = unsafe { *(prop.data as *const i32) } != 0;
            let emit_end = {
                let mut st = shared.state.lock().unwrap_or_else(|e| e.into_inner());
                if reached
                    && st.has_media
                    && st.load_reported
                    && !st.ended_reported
                    && st.video_reload_pending == 0
                {
                    st.ended_reported = true;
                    st.buffering = false;
                    true
                } else {
                    if !reached {
                        st.ended_reported = false;
                    }
                    false
                }
            };
            if emit_end {
                emit_to_host(shared, "end", "{}");
                notify_host_state(shared);
            }
        }
        OBS_TRACK_LIST if prop.format == MPV_FORMAT_NODE && !prop.data.is_null() => {
            let node = unsafe { &*(prop.data as *const mpv_node) };
            let val = unsafe { node_to_json(node) };
            let mut parsed = tracks::parse_track_list(&val);
            if !parsed.is_empty() {
                ensure_disc_track_languages(shared);
            }
            let (tracks_json, chosen_vid, auto_actions) = {
                let mut st = shared.state.lock().unwrap_or_else(|e| e.into_inner());
                if let Some(langs) = st.disc_track_languages.as_ref() {
                    tracks::enrich_track_languages(&mut parsed, langs);
                }
                tracks::normalize_sub_main_selection(
                    &mut parsed,
                    st.active_sid,
                    st.active_secondary_sid,
                );
                let (p_sid, s_sid) = tracks::active_sub_ids(&parsed);
                st.active_sid = p_sid;
                st.active_secondary_sid = s_sid;
                if let Some(vid) = parsed
                    .iter()
                    .find(|t| t.kind == "video" && t.selected)
                    .map(|t| t.id)
                {
                    st.last_selected_vid = Some(vid);
                }
                st.tracks = parsed;
                let chosen = if !st.quality_applied_for_load
                    && st.tracks.iter().any(|t| t.kind == "video")
                {
                    st.quality_applied_for_load = true;
                    tracks::choose_video_track_id(&st.tracks, st.quality)
                } else {
                    None
                };
                let actions = if st.load_reported {
                    let prefs = st.track_prefs;
                    let active_sid = st.active_sid;
                    let active_sec = st.active_secondary_sid;
                    let EngineState {
                        tracks,
                        external_subs,
                        auto_track,
                        ..
                    } = &mut *st;
                    tracks::plan_auto_track_prefs(
                        tracks,
                        external_subs,
                        prefs,
                        auto_track,
                        active_sid,
                        active_sec,
                    )
                } else {
                    Vec::new()
                };
                let tr = tracks::build_tracks_event(&st.tracks, &st.external_subs).to_string();
                let tr_emit = if st.last_tracks_json.as_deref() != Some(tr.as_str()) {
                    st.last_tracks_json = Some(tr.clone());
                    Some(tr)
                } else {
                    None
                };
                (tr_emit, chosen, actions)
            };
            if chosen_vid.is_some() {
                apply_video_quality(shared.api, shared.handle.0, chosen_vid);
            }
            if !auto_actions.is_empty() {
                execute_track_actions(shared, auto_actions);
            }
            if let Some(tr) = tracks_json {
                emit_to_host(shared, "tracks", &tr);
            }
        }
        OBS_SID | OBS_SECONDARY_SID => {
            let parsed = if prop.format == MPV_FORMAT_STRING && !prop.data.is_null() {
                tracks::parse_mpv_sid(&read_prop_string(prop.data))
            } else {
                return;
            };
            let next_sid = match parsed {
                MpvSidProp::Auto => return,
                MpvSidProp::Off => None,
                MpvSidProp::Id(id) => Some(id),
            };
            let tracks_json = {
                let mut st = shared.state.lock().unwrap_or_else(|e| e.into_inner());
                if !st.has_media {
                    return;
                }
                let changed = if obs_id == OBS_SID {
                    if st.active_sid == next_sid {
                        false
                    } else {
                        st.active_sid = next_sid;
                        true
                    }
                } else if st.active_secondary_sid == next_sid {
                    false
                } else {
                    st.active_secondary_sid = next_sid;
                    true
                };
                if !changed {
                    return;
                }
                if let Some(id) = next_sid
                    && !st.tracks.iter().any(|t| t.kind == "sub" && t.id == id)
                {
                    // Wait for the accompanying `track-list` event before emitting an unseen track ID.
                    return;
                }
                let p_sid = st.active_sid;
                let s_sid = st.active_secondary_sid;
                tracks::sync_sub_selection(&mut st.tracks, p_sid, s_sid);
                let tr = tracks::build_tracks_event(&st.tracks, &st.external_subs).to_string();
                if st.last_tracks_json.as_deref() != Some(tr.as_str()) {
                    st.last_tracks_json = Some(tr.clone());
                    Some(tr)
                } else {
                    None
                }
            };
            if let Some(tr) = tracks_json {
                emit_to_host(shared, "tracks", &tr);
            }
        }
        OBS_CHAPTER_LIST => {
            let parsed = if prop.format == MPV_FORMAT_NODE && !prop.data.is_null() {
                let node = unsafe { &*(prop.data as *const mpv_node) };
                let val = unsafe { node_to_json(node) };
                tracks::parse_chapters(&val)
            } else if prop.format == MPV_FORMAT_NONE {
                Vec::new()
            } else {
                return;
            };
            let chapters_json = {
                let mut st = shared.state.lock().unwrap_or_else(|e| e.into_inner());
                if !st.has_media {
                    return;
                }
                st.chapters = parsed;
                let ch = tracks::build_chapters_event(&st.chapters).to_string();
                if st.last_chapters_json.as_deref() != Some(ch.as_str()) {
                    st.last_chapters_json = Some(ch.clone());
                    Some(ch)
                } else {
                    None
                }
            };
            if let Some(ch) = chapters_json {
                emit_to_host(shared, "chapters", &ch);
            }
        }
        OBS_VIDEO_PARAMS if prop.format == MPV_FORMAT_NODE && !prop.data.is_null() => {
            let val = unsafe { node_to_json(&*(prop.data as *const mpv_node)) };
            let hwdec = shared
                .api
                .get_prop_str(shared.handle.0, "hwdec-current")
                .unwrap_or_default();
            let video_codec = shared.api.get_prop_str(shared.handle.0, "video-codec");
            update_info(shared, |st| {
                st.info.telemetry.video_params = val;
                if st.video_reload_pending == 0 {
                    st.info.telemetry.hwdec_current = hwdec;
                    if let Some(vc) = video_codec
                        && !vc.is_empty()
                    {
                        st.info.telemetry.video_codec = vc;
                    }
                }
            });
        }
        OBS_AUDIO_PARAMS if prop.format == MPV_FORMAT_NODE && !prop.data.is_null() => {
            let val = unsafe { node_to_json(&*(prop.data as *const mpv_node)) };
            update_info(shared, |st| st.info.telemetry.audio_params = val);
        }
        OBS_AUDIO_OUT_PARAMS => {
            let val = if prop.format == MPV_FORMAT_NODE && !prop.data.is_null() {
                unsafe { node_to_json(&*(prop.data as *const mpv_node)) }
            } else if prop.format == MPV_FORMAT_NONE {
                serde_json::Value::Null
            } else {
                return;
            };
            update_info(shared, |st| st.info.telemetry.audio_out_params = val);
        }
        OBS_HWDEC_CURRENT => {
            let next = if prop.format == MPV_FORMAT_STRING && !prop.data.is_null() {
                Some(read_prop_string(prop.data))
            } else if prop.format == MPV_FORMAT_NONE {
                Some(String::new())
            } else {
                None
            };
            if let Some(text) = next {
                let info_opt = {
                    let mut st = shared.state.lock().unwrap_or_else(|e| e.into_inner());
                    if st.video_reload_pending > 0 {
                        None
                    } else if st.info.telemetry.hwdec_current != text {
                        st.info.telemetry.hwdec_current = text;
                        st.info.emit_immediate()
                    } else {
                        None
                    }
                };
                if let Some(info) = info_opt {
                    emit_to_host(shared, "info", &info);
                }
            }
        }
        OBS_VIDEO_CODEC if prop.format == MPV_FORMAT_STRING && !prop.data.is_null() => {
            let text = read_prop_string(prop.data);
            update_info(shared, |st| st.info.telemetry.video_codec = text);
        }
        OBS_AUDIO_CODEC_NAME if prop.format == MPV_FORMAT_STRING && !prop.data.is_null() => {
            let text = read_prop_string(prop.data);
            update_info(shared, |st| st.info.telemetry.audio_codec_name = text);
        }
        OBS_AUDIO_CODEC if prop.format == MPV_FORMAT_STRING && !prop.data.is_null() => {
            let text = read_prop_string(prop.data);
            update_info(shared, |st| st.info.telemetry.audio_codec_desc = text);
        }
        OBS_VIDEO_BITRATE if prop.format == MPV_FORMAT_DOUBLE && !prop.data.is_null() => {
            let v = unsafe { *(prop.data as *const f64) };
            let info_opt = {
                let mut st = shared.state.lock().unwrap_or_else(|e| e.into_inner());
                st.info.update_video_bitrate(v, Instant::now())
            };
            if let Some(info) = info_opt {
                emit_to_host(shared, "info", &info);
            }
        }
        OBS_AUDIO_BITRATE if prop.format == MPV_FORMAT_DOUBLE && !prop.data.is_null() => {
            let v = unsafe { *(prop.data as *const f64) };
            let info_opt = {
                let mut st = shared.state.lock().unwrap_or_else(|e| e.into_inner());
                st.info.update_audio_bitrate(v, Instant::now())
            };
            if let Some(info) = info_opt {
                emit_to_host(shared, "info", &info);
            }
        }
        OBS_CONTAINER_FPS if prop.format == MPV_FORMAT_DOUBLE && !prop.data.is_null() => {
            let v = unsafe { *(prop.data as *const f64) };
            let info_opt = {
                let mut st = shared.state.lock().unwrap_or_else(|e| e.into_inner());
                st.info.update_container_fps(v)
            };
            if let Some(info) = info_opt {
                emit_to_host(shared, "info", &info);
            }
        }
        OBS_ESTIMATED_VF_FPS if prop.format == MPV_FORMAT_DOUBLE && !prop.data.is_null() => {
            let v = unsafe { *(prop.data as *const f64) };
            let info_opt = {
                let mut st = shared.state.lock().unwrap_or_else(|e| e.into_inner());
                st.info.update_estimated_vf_fps(v, Instant::now())
            };
            if let Some(info) = info_opt {
                emit_to_host(shared, "info", &info);
            }
        }
        OBS_DECODER_DROPPED | OBS_VO_DROPPED
            if prop.format == MPV_FORMAT_INT64 && !prop.data.is_null() =>
        {
            let count = unsafe { *(prop.data as *const i64) }.max(0);
            let info_opt = {
                let mut st = shared.state.lock().unwrap_or_else(|e| e.into_inner());
                if obs_id == OBS_DECODER_DROPPED {
                    st.decoder_dropped = count;
                } else {
                    st.vo_dropped = count;
                }
                let total = st.decoder_dropped + st.vo_dropped;
                if total != st.info.telemetry.dropped_frames {
                    st.info.telemetry.dropped_frames = total;
                    let now = Instant::now();
                    let due = st
                        .last_dropped_emit
                        .is_none_or(|t| now.duration_since(t) >= DROPPED_NOTIFY_INTERVAL);
                    if due {
                        st.last_dropped_emit = Some(now);
                        st.info.emit_immediate()
                    } else {
                        None
                    }
                } else {
                    None
                }
            };
            if let Some(info) = info_opt {
                emit_to_host(shared, "info", &info);
            }
        }
        OBS_SPEED if prop.format == MPV_FORMAT_DOUBLE && !prop.data.is_null() => {
            let speed = unsafe { *(prop.data as *const f64) };
            if speed.is_finite() && speed > 0.0 {
                {
                    let mut st = shared.state.lock().unwrap_or_else(|e| e.into_inner());
                    st.rate = speed;
                }
                notify_host_state(shared);
            }
        }
        OBS_DISPLAY_SWAPCHAIN => {
            let ptr = if prop.format == MPV_FORMAT_INT64 && !prop.data.is_null() {
                unsafe { *(prop.data as *const i64) as usize }
            } else {
                0
            };
            shared
                .host
                .on_video_output_change(shared.api, shared.handle.0, Some(ptr));
        }
        OBS_VO_CONFIGURED if prop.format == MPV_FORMAT_FLAG && !prop.data.is_null() => {
            let configured = unsafe { *(prop.data as *const i32) } != 0;
            let update = if configured { None } else { Some(0) };
            shared
                .host
                .on_video_output_change(shared.api, shared.handle.0, update);
        }
        _ => {}
    }
}

fn update_info(shared: &Arc<Shared>, mutate: impl FnOnce(&mut EngineState)) {
    let info_opt = {
        let mut st = shared.state.lock().unwrap_or_else(|e| e.into_inner());
        mutate(&mut st);
        st.info.emit_immediate()
    };
    if let Some(info) = info_opt {
        emit_to_host(shared, "info", &info);
    }
}

fn read_prop_string(data: *mut c_void) -> String {
    let ptr = unsafe { *(data as *const *const std::ffi::c_char) };
    cstr_lossy(ptr)
}

fn cstr_lossy(ptr: *const std::ffi::c_char) -> String {
    if ptr.is_null() {
        String::new()
    } else {
        unsafe { CStr::from_ptr(ptr) }
            .to_string_lossy()
            .into_owned()
    }
}
