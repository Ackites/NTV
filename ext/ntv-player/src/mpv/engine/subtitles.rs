//! Lazy external subtitle fetching, UTF-8 normalization, VobSub companion loading, and track action dispatch.

use std::{
    collections::HashSet,
    fs,
    path::Path,
    sync::{Arc, atomic::Ordering},
    thread,
};

use super::shared::{
    EngineState, MAX_BITMAP_SUB_BYTES, MAX_TEXT_SUB_BYTES, Shared, emit_to_host,
    ensure_disc_track_languages,
};
use crate::mpv::{
    ffi::MPV_ERROR_SUCCESS,
    state::ExternalSub,
    subtitle,
    tracks::{self, SubSlot, TrackAction},
};

pub(super) fn execute_track_actions(shared: &Arc<Shared>, actions: Vec<TrackAction>) {
    // Hold the mpv call gate across async property mutations and already-loaded subtitle switches
    // so `MpvEngine::shutdown()` waits for background callers (`ntv-media-load`, `ntv-sub-fetch`)
    // before invoking `mpv_terminate_destroy`.
    let Some(_mpv_guard) = shared.try_enter_mpv_call() else {
        return;
    };
    let ctx = shared.handle.0;
    for action in actions {
        match action {
            TrackAction::SetProp(name, value) => {
                shared.api.set_prop_str_async(ctx, name, &value);
            }
            TrackAction::LoadExternalSub { index, slot } => {
                spawn_external_subtitle(shared, index, slot);
            }
        }
    }
}

fn spawn_external_subtitle(shared: &Arc<Shared>, index: usize, slot: SubSlot) {
    let (existing, sub_to_fetch, stream_id, generation, req_gen) = {
        let mut st = shared.state.lock().unwrap_or_else(|e| e.into_inner());
        let Some(ext) = st.external_subs.get(index).cloned() else {
            return;
        };
        if let Some(sid) = ext.mpv_sid {
            let loaded_codec = st
                .tracks
                .iter()
                .find(|t| t.kind == "sub" && t.id == sid)
                .and_then(|t| t.codec.as_deref());
            if slot == SubSlot::Secondary
                && (!tracks::is_secondary_supported_external(&ext, loaded_codec)
                    || st.active_sid == Some(sid))
            {
                return;
            }
            let clear_sec_first = slot == SubSlot::Primary && st.active_secondary_sid == Some(sid);
            (
                Some((sid, clear_sec_first)),
                ext,
                st.active_stream_id,
                shared.episode_gen.load(Ordering::Acquire),
                0,
            )
        } else {
            let req_gen = match slot {
                SubSlot::Primary => {
                    st.primary_sub_req_gen = st.primary_sub_req_gen.wrapping_add(1);
                    st.primary_sub_req_gen
                }
                SubSlot::Secondary => {
                    st.secondary_sub_req_gen = st.secondary_sub_req_gen.wrapping_add(1);
                    st.secondary_sub_req_gen
                }
            };
            (
                None,
                ext,
                st.active_stream_id,
                shared.episode_gen.load(Ordering::Acquire),
                req_gen,
            )
        }
    };
    if let Some((sid, clear_sec_first)) = existing {
        let ctx = shared.handle.0;
        let sid_str = sid.to_string();
        match slot {
            SubSlot::Primary => {
                if clear_sec_first {
                    shared.api.set_prop_str_async(ctx, "secondary-sid", "no");
                }
                shared.api.set_prop_str_async(ctx, "sid", &sid_str);
            }
            SubSlot::Secondary => {
                shared
                    .api
                    .set_prop_str_async(ctx, "secondary-sid", &sid_str);
            }
        }
        return;
    }
    let worker_shared = Arc::clone(shared);
    let _ = thread::Builder::new()
        .name("ntv-sub-fetch".to_owned())
        .spawn(move || {
            load_external_subtitle(
                worker_shared,
                generation,
                req_gen,
                stream_id,
                sub_to_fetch,
                slot,
            )
        });
}

fn is_sub_fetch_current(
    shared: &Arc<Shared>,
    generation: u64,
    req_gen: u64,
    slot: SubSlot,
) -> bool {
    if shared.shutting_down.load(Ordering::Acquire)
        || shared.episode_gen.load(Ordering::Acquire) != generation
    {
        return false;
    }
    let st = shared.state.lock().unwrap_or_else(|e| e.into_inner());
    match slot {
        SubSlot::Primary => st.primary_sub_req_gen == req_gen,
        SubSlot::Secondary => st.secondary_sub_req_gen == req_gen,
    }
}

fn load_external_subtitle(
    shared: Arc<Shared>,
    generation: u64,
    req_gen: u64,
    stream_id: i64,
    sub: ExternalSub,
    slot: SubSlot,
) {
    let is_text = subtitle::is_text_format(sub.format);
    let max_bytes = if is_text {
        MAX_TEXT_SUB_BYTES
    } else {
        MAX_BITMAP_SUB_BYTES
    };
    let headers_json = if sub.headers.is_empty() {
        String::new()
    } else {
        serde_json::to_string(&sub.headers).unwrap_or_default()
    };
    let (content_type, raw) = match shared.host.fetch_subtitle(
        stream_id,
        &sub.url,
        &headers_json,
        sub.isolate_headers,
        max_bytes,
    ) {
        Ok(res) => res,
        Err(err) => {
            log::warn!(
                "ntv.player: failed to fetch external subtitle {}: {err}",
                sub.url
            );
            return;
        }
    };
    if !is_sub_fetch_current(&shared, generation, req_gen, slot) {
        return;
    }

    let prepared = match subtitle::prepare_subtitle_payload(
        sub.format,
        &sub.url,
        content_type.as_deref(),
        &raw,
    ) {
        Ok(p) => p,
        Err(err) => {
            log::warn!(
                "ntv.player: failed to decode external subtitle {}: {err}",
                sub.url
            );
            return;
        }
    };

    // Guard against extensionless URLs that sniffed as bitmap PGS/VobSub when requested for secondary slot.
    if slot == SubSlot::Secondary && !subtitle::is_text_format(prepared.format) {
        log::warn!(
            "ntv.player: skipping bitmap external subtitle {} for secondary-sid",
            sub.url
        );
        return;
    }

    let ext = subtitle::file_extension(prepared.format);
    let stem = format!("g{generation}-{}", sub.index);
    let path = shared.sub_cache_dir.join(format!("{stem}.{ext}"));
    if let Err(err) = fs::write(&path, &prepared.bytes) {
        log::warn!(
            "ntv.player: failed to write subtitle cache {}: {err}",
            path.display()
        );
        return;
    }

    // For VobSub `.idx`, also fetch the sibling `.sub` file next to it so FFmpeg's vobsub demuxer finds the bitmaps.
    if matches!(prepared.format, crate::media::MediaSubtitleFormat::Idx)
        && let Some(sub_url) = subtitle::vobsub_companion_url(&sub.url)
        && let Ok((_, sub_bytes)) = shared.host.fetch_subtitle(
            stream_id,
            &sub_url,
            &headers_json,
            sub.isolate_headers,
            MAX_BITMAP_SUB_BYTES,
        )
    {
        let companion_path = shared.sub_cache_dir.join(format!("{stem}.sub"));
        let _ = fs::write(&companion_path, &sub_bytes);
    }

    if !is_sub_fetch_current(&shared, generation, req_gen, slot) {
        return;
    }

    let (assigned_sid, mut parsed, sid_hint, sec_hint) = {
        // Hold the mpv call gate around synchronous libmpv calls so destroy waits for in-flight fetches.
        let Some(_mpv_guard) = shared.try_enter_mpv_call() else {
            return;
        };

        let ctx = shared.handle.0;
        let path_str = path.to_string_lossy().into_owned();
        let title = sub.name.as_deref().unwrap_or("");
        let lang = sub.language.as_deref().unwrap_or("");

        // Reuse an existing mpv sid if another worker loaded the same sidecar concurrently.
        let existing_sid = {
            let st = shared.state.lock().unwrap_or_else(|e| e.into_inner());
            if shared.episode_gen.load(Ordering::Acquire) != generation {
                return;
            }
            st.external_subs.get(sub.index).and_then(|e| e.mpv_sid)
        };

        let assigned_sid = match (slot, existing_sid) {
            (SubSlot::Primary, Some(sid)) => {
                let clear_sec = {
                    let st = shared.state.lock().unwrap_or_else(|e| e.into_inner());
                    st.active_secondary_sid == Some(sid)
                };
                if clear_sec {
                    shared.api.set_prop_str(ctx, "secondary-sid", "no");
                }
                shared.api.set_prop_str(ctx, "sid", &sid.to_string());
                Some(sid)
            }
            (SubSlot::Secondary, Some(sid)) => {
                let collides = {
                    let st = shared.state.lock().unwrap_or_else(|e| e.into_inner());
                    st.active_sid == Some(sid)
                };
                if collides {
                    return;
                }
                shared
                    .api
                    .set_prop_str(ctx, "secondary-sid", &sid.to_string());
                Some(sid)
            }
            (SubSlot::Primary, None) => {
                let prev_sub_ids = current_sub_ids(&shared);
                let rc = shared
                    .api
                    .command_sync_args(ctx, &["sub-add", &path_str, "select", title, lang]);
                if rc != MPV_ERROR_SUCCESS {
                    log::warn!(
                        "ntv.player: sub-add (select) failed for {}: {}",
                        path_str,
                        shared.api.error_text(rc)
                    );
                    return;
                }
                shared.api.get_prop_i64(ctx, "sid").or_else(|| {
                    let list = shared
                        .api
                        .get_prop_node_json(ctx, "track-list")
                        .map(|raw| tracks::parse_track_list(&raw))
                        .unwrap_or_default();
                    tracks::resolve_added_external_sub_id(&list, &path_str, &prev_sub_ids)
                })
            }
            (SubSlot::Secondary, None) => {
                let prev_sub_ids = current_sub_ids(&shared);
                // Use `cached` so loading the secondary external subtitle never hijacks primary `sid`.
                let rc = shared
                    .api
                    .command_sync_args(ctx, &["sub-add", &path_str, "cached", title, lang]);
                if rc != MPV_ERROR_SUCCESS {
                    log::warn!(
                        "ntv.player: sub-add (cached) failed for {}: {}",
                        path_str,
                        shared.api.error_text(rc)
                    );
                    return;
                }
                let added = shared
                    .api
                    .get_prop_node_json(ctx, "track-list")
                    .map(|raw| tracks::parse_track_list(&raw))
                    .and_then(|list| {
                        tracks::resolve_added_external_sub_id(&list, &path_str, &prev_sub_ids)
                    });
                let Some(new_sid) = added else {
                    log::warn!(
                        "ntv.player: unable to resolve mpv track id for cached secondary subtitle {}",
                        path_str
                    );
                    return;
                };
                // Always record the assigned mpv_sid for this episode so future selections reuse it.
                let should_activate = {
                    let mut st = shared.state.lock().unwrap_or_else(|e| e.into_inner());
                    if shared.episode_gen.load(Ordering::Acquire) != generation {
                        return;
                    }
                    if let Some(entry) = st.external_subs.get_mut(sub.index) {
                        entry.mpv_sid = Some(new_sid);
                    }
                    st.secondary_sub_req_gen == req_gen && st.active_sid != Some(new_sid)
                };
                if !should_activate {
                    return;
                }
                shared
                    .api
                    .set_prop_str(ctx, "secondary-sid", &new_sid.to_string());
                Some(new_sid)
            }
        };

        let Some(sid) = assigned_sid else {
            return;
        };
        let parsed = shared
            .api
            .get_prop_node_json(ctx, "track-list")
            .map(|raw_tracks| tracks::parse_track_list(&raw_tracks));
        let sid_hint = shared
            .api
            .get_prop_str(ctx, "sid")
            .and_then(|s| tracks::parse_mpv_sid(&s).id());
        let sec_hint = shared
            .api
            .get_prop_str(ctx, "secondary-sid")
            .and_then(|s| tracks::parse_mpv_sid(&s).id());
        (sid, parsed, sid_hint, sec_hint)
    };

    if parsed.as_ref().is_some_and(|list| !list.is_empty()) {
        ensure_disc_track_languages(&shared);
    }
    let (tracks_json, auto_actions) = {
        let mut st = shared.state.lock().unwrap_or_else(|e| e.into_inner());
        if shared.episode_gen.load(Ordering::Acquire) != generation {
            return;
        }
        if let Some(entry) = st.external_subs.get_mut(sub.index) {
            entry.mpv_sid = Some(assigned_sid);
        }
        if let Some(mut list) = parsed.take() {
            if let Some(langs) = st.disc_track_languages.as_ref() {
                tracks::enrich_track_languages(&mut list, langs);
            }
            tracks::normalize_sub_main_selection(&mut list, sid_hint, sec_hint);
            let (p, s) = tracks::active_sub_ids(&list);
            st.active_sid = p;
            st.active_secondary_sid = s;
            st.tracks = list;
        }
        let actions = if slot == SubSlot::Primary && st.load_reported {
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
        st.last_tracks_json = Some(tr.clone());
        (tr, actions)
    };
    emit_to_host(&shared, "tracks", &tracks_json);
    if !auto_actions.is_empty() {
        execute_track_actions(&shared, auto_actions);
    }
}

fn current_sub_ids(shared: &Arc<Shared>) -> HashSet<i64> {
    if let Some(raw) = shared.api.get_prop_node_json(shared.handle.0, "track-list") {
        return tracks::parse_track_list(&raw)
            .into_iter()
            .filter(|t| t.kind == "sub")
            .map(|t| t.id)
            .collect();
    }
    let st = shared.state.lock().unwrap_or_else(|e| e.into_inner());
    st.tracks
        .iter()
        .filter(|t| t.kind == "sub")
        .map(|t| t.id)
        .collect()
}

pub(super) fn clear_sub_cache(dir: &Path) {
    if let Ok(entries) = fs::read_dir(dir) {
        for entry in entries.flatten() {
            let _ = fs::remove_file(entry.path());
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn clear_sub_cache_removes_files_and_ignores_missing_dir() {
        let dir = std::env::temp_dir().join(format!(
            "ntv-sub-cache-test-{}-{}",
            std::process::id(),
            std::time::SystemTime::now()
                .duration_since(std::time::UNIX_EPOCH)
                .unwrap_or_default()
                .as_nanos()
        ));
        // Clearing a non-existent directory is a no-op.
        clear_sub_cache(&dir);

        fs::create_dir_all(&dir).unwrap();
        let file = dir.join("g1-0.srt");
        fs::write(&file, b"1\n00:00:00,000 --> 00:00:01,000\nhi\n").unwrap();
        assert!(file.exists());

        clear_sub_cache(&dir);
        assert!(!file.exists());
        let _ = fs::remove_dir_all(&dir);
    }
}
