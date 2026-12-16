//! JNI entrypoints invoked by `com.ntv.player.NtvPlayerView`.

use nsh::{
    ComponentContext,
    jni::{
        JNIEnv,
        objects::{JClass, JObject, JString},
        sys::{jboolean, jdouble, jint, jlong},
    },
};
use nsh_core::JsonValue;

use super::host::AndroidEngine;
use crate::{jvm, mpv::host::LoadRequest};

/// `NtvPlayerView.nativeProgress`: typed fast path for periodic playback progress events.
#[unsafe(no_mangle)]
pub extern "system" fn Java_com_ntv_player_NtvPlayerView_nativeProgress<'local>(
    _: JNIEnv<'local>,
    _: JClass<'local>,
    handle: jlong,
    current_time: jdouble,
    duration: jdouble,
) {
    if handle == 0 {
        return;
    }
    // SAFETY: `handle` comes from `EventSink::handle`; Java zeroes it before releasing in `release()` on the UI thread.
    let context = unsafe { &*(handle as *const ComponentContext) };
    context.emit(
        "progress",
        serde_json::json!({ "currentTime": current_time, "duration": duration }),
    );
}

/// `NtvPlayerView.nativeEvent`: a player event Java sends on the UI thread.
#[unsafe(no_mangle)]
pub extern "system" fn Java_com_ntv_player_NtvPlayerView_nativeEvent<'local>(
    mut env: JNIEnv<'local>,
    _: JClass<'local>,
    handle: jlong,
    name: JString<'local>,
    data: JString<'local>,
) {
    if handle == 0 {
        return;
    }
    // SAFETY: `handle` comes from `EventSink::handle`; Java zeroes it before releasing on the UI thread.
    let context = unsafe { &*(handle as *const ComponentContext) };
    let Some(name) = jvm::read_string(&mut env, &name) else {
        return;
    };
    let data = jvm::read_string(&mut env, &data)
        .and_then(|text| serde_json::from_str(&text).ok())
        .unwrap_or(JsonValue::Null);
    context.emit(&name, data);
}

/// Helper to borrow a live [`AndroidEngine`] from a Java `long` handle.
unsafe fn engine_ref<'a>(handle: jlong) -> Option<&'a AndroidEngine> {
    if handle == 0 {
        None
    } else {
        Some(unsafe { &*(handle as *const AndroidEngine) })
    }
}

/// `NtvPlayerView.nativeMpvCreate`: initializes a new `AndroidEngine` and returns its opaque handle (0 on failure).
#[unsafe(no_mangle)]
pub extern "system" fn Java_com_ntv_player_NtvPlayerView_nativeMpvCreate<'local>(
    mut env: JNIEnv<'local>,
    _: JClass<'local>,
    view: JObject<'local>,
    cache_dir: JString<'local>,
    font_dir: JString<'local>,
    display_hdr_json: JString<'local>,
) -> jlong {
    let cache = jvm::read_string(&mut env, &cache_dir).unwrap_or_default();
    let fonts = jvm::read_string(&mut env, &font_dir).unwrap_or_default();
    let display_hdr: Vec<String> = jvm::read_string(&mut env, &display_hdr_json)
        .and_then(|s| serde_json::from_str(&s).ok())
        .unwrap_or_default();
    match AndroidEngine::create(&mut env, &view, &cache, &fonts, display_hdr) {
        Ok(engine) => Box::into_raw(Box::new(engine)) as jlong,
        Err(err) => {
            log::error!("ntv.player: failed to initialize libmpv engine: {err}");
            0
        }
    }
}

#[unsafe(no_mangle)]
pub extern "system" fn Java_com_ntv_player_NtvPlayerView_nativeMpvAttachSurface<'local>(
    mut env: JNIEnv<'local>,
    _: JClass<'local>,
    mpv_handle: jlong,
    surface: JObject<'local>,
) {
    if let Some(android_engine) = unsafe { engine_ref(mpv_handle) } {
        android_engine.attach_surface(&mut env, &surface);
    }
}

#[unsafe(no_mangle)]
pub extern "system" fn Java_com_ntv_player_NtvPlayerView_nativeMpvResizeSurface<'local>(
    _: JNIEnv<'local>,
    _: JClass<'local>,
    mpv_handle: jlong,
    width: jint,
    height: jint,
) {
    if let Some(android_engine) = unsafe { engine_ref(mpv_handle) } {
        android_engine.resize_surface(width, height);
    }
}

#[unsafe(no_mangle)]
pub extern "system" fn Java_com_ntv_player_NtvPlayerView_nativeMpvDetachSurface<'local>(
    _: JNIEnv<'local>,
    _: JClass<'local>,
    mpv_handle: jlong,
) {
    if let Some(android_engine) = unsafe { engine_ref(mpv_handle) } {
        android_engine.detach_surface();
    }
}

#[unsafe(no_mangle)]
pub extern "system" fn Java_com_ntv_player_NtvPlayerView_nativeMpvLoad<'local>(
    mut env: JNIEnv<'local>,
    _: JClass<'local>,
    mpv_handle: jlong,
    playback_url: JString<'local>,
    stream_id: jlong,
    proxy_session: JString<'local>,
    subtitles_json: JString<'local>,
    headers_json: JString<'local>,
    live: jboolean,
) {
    let Some(android_engine) = (unsafe { engine_ref(mpv_handle) }) else {
        return;
    };
    let Some(url) = jvm::read_string(&mut env, &playback_url) else {
        return;
    };
    let proxy = jvm::read_string(&mut env, &proxy_session).unwrap_or_default();
    let subs = jvm::read_string(&mut env, &subtitles_json).unwrap_or_default();
    let headers = jvm::read_string(&mut env, &headers_json).unwrap_or_default();
    android_engine.engine().load_media(LoadRequest {
        playback_url: &url,
        stream_id,
        proxy_session: &proxy,
        subtitles_json: &subs,
        headers_json: &headers,
        live: live != 0,
    });
}

#[unsafe(no_mangle)]
pub extern "system" fn Java_com_ntv_player_NtvPlayerView_nativeMpvAddSubtitles<'local>(
    mut env: JNIEnv<'local>,
    _: JClass<'local>,
    mpv_handle: jlong,
    subtitles_json: JString<'local>,
) {
    if let Some(android_engine) = unsafe { engine_ref(mpv_handle) }
        && let Some(subs) = jvm::read_string(&mut env, &subtitles_json)
    {
        android_engine.engine().append_external_subtitles(&subs);
    }
}

#[unsafe(no_mangle)]
pub extern "system" fn Java_com_ntv_player_NtvPlayerView_nativeMpvStop<'local>(
    _: JNIEnv<'local>,
    _: JClass<'local>,
    mpv_handle: jlong,
) {
    if let Some(android_engine) = unsafe { engine_ref(mpv_handle) } {
        android_engine.engine().stop();
    }
}

#[unsafe(no_mangle)]
pub extern "system" fn Java_com_ntv_player_NtvPlayerView_nativeMpvSetPaused<'local>(
    _: JNIEnv<'local>,
    _: JClass<'local>,
    mpv_handle: jlong,
    paused: jboolean,
) {
    if let Some(android_engine) = unsafe { engine_ref(mpv_handle) } {
        android_engine.engine().set_paused(paused != 0);
    }
}

#[unsafe(no_mangle)]
pub extern "system" fn Java_com_ntv_player_NtvPlayerView_nativeMpvSetTransientPaused<'local>(
    _: JNIEnv<'local>,
    _: JClass<'local>,
    mpv_handle: jlong,
    paused: jboolean,
) {
    if let Some(android_engine) = unsafe { engine_ref(mpv_handle) } {
        android_engine.engine().set_transient_paused(paused != 0);
    }
}

#[unsafe(no_mangle)]
pub extern "system" fn Java_com_ntv_player_NtvPlayerView_nativeMpvSetDucked<'local>(
    _: JNIEnv<'local>,
    _: JClass<'local>,
    mpv_handle: jlong,
    ducked: jboolean,
) {
    if let Some(android_engine) = unsafe { engine_ref(mpv_handle) } {
        android_engine.engine().set_ducked(ducked != 0);
    }
}

#[unsafe(no_mangle)]
pub extern "system" fn Java_com_ntv_player_NtvPlayerView_nativeMpvSetRate<'local>(
    _: JNIEnv<'local>,
    _: JClass<'local>,
    mpv_handle: jlong,
    rate: jdouble,
) {
    if let Some(android_engine) = unsafe { engine_ref(mpv_handle) } {
        android_engine.engine().set_rate(rate);
    }
}

#[unsafe(no_mangle)]
pub extern "system" fn Java_com_ntv_player_NtvPlayerView_nativeMpvSetResizeMode<'local>(
    mut env: JNIEnv<'local>,
    _: JClass<'local>,
    mpv_handle: jlong,
    mode: JString<'local>,
) {
    if let Some(android_engine) = unsafe { engine_ref(mpv_handle) }
        && let Some(mode) = jvm::read_string(&mut env, &mode)
    {
        android_engine.engine().set_resize_mode(&mode);
    }
}

#[unsafe(no_mangle)]
pub extern "system" fn Java_com_ntv_player_NtvPlayerView_nativeMpvSetDecoderMode<'local>(
    mut env: JNIEnv<'local>,
    _: JClass<'local>,
    mpv_handle: jlong,
    mode: JString<'local>,
) {
    if let Some(android_engine) = unsafe { engine_ref(mpv_handle) }
        && let Some(mode) = jvm::read_string(&mut env, &mode)
    {
        android_engine.engine().set_decoder_mode(&mode);
    }
}

#[unsafe(no_mangle)]
pub extern "system" fn Java_com_ntv_player_NtvPlayerView_nativeMpvSetSubtitleInsetPx<'local>(
    _: JNIEnv<'local>,
    _: JClass<'local>,
    mpv_handle: jlong,
    inset_px: jdouble,
) {
    if let Some(android_engine) = unsafe { engine_ref(mpv_handle) } {
        android_engine.engine().set_subtitle_inset_px(inset_px);
    }
}

#[unsafe(no_mangle)]
pub extern "system" fn Java_com_ntv_player_NtvPlayerView_nativeMpvSetSubtitleDelay<'local>(
    _: JNIEnv<'local>,
    _: JClass<'local>,
    mpv_handle: jlong,
    seconds: jdouble,
) {
    if let Some(android_engine) = unsafe { engine_ref(mpv_handle) } {
        android_engine.engine().set_subtitle_delay(seconds);
    }
}

#[unsafe(no_mangle)]
pub extern "system" fn Java_com_ntv_player_NtvPlayerView_nativeMpvSetAudioDelay<'local>(
    _: JNIEnv<'local>,
    _: JClass<'local>,
    mpv_handle: jlong,
    seconds: jdouble,
) {
    if let Some(android_engine) = unsafe { engine_ref(mpv_handle) } {
        android_engine.engine().set_audio_delay(seconds);
    }
}

#[unsafe(no_mangle)]
pub extern "system" fn Java_com_ntv_player_NtvPlayerView_nativeMpvSetQuality<'local>(
    mut env: JNIEnv<'local>,
    _: JClass<'local>,
    mpv_handle: jlong,
    quality: JString<'local>,
) {
    if let Some(android_engine) = unsafe { engine_ref(mpv_handle) }
        && let Some(quality) = jvm::read_string(&mut env, &quality)
    {
        android_engine.engine().set_quality(&quality);
    }
}

#[unsafe(no_mangle)]
pub extern "system" fn Java_com_ntv_player_NtvPlayerView_nativeMpvSetSubtitleStyle<'local>(
    mut env: JNIEnv<'local>,
    _: JClass<'local>,
    mpv_handle: jlong,
    json: JString<'local>,
) {
    if let Some(android_engine) = unsafe { engine_ref(mpv_handle) }
        && let Some(json) = jvm::read_string(&mut env, &json)
    {
        android_engine.engine().set_subtitle_style(&json);
    }
}

#[unsafe(no_mangle)]
pub extern "system" fn Java_com_ntv_player_NtvPlayerView_nativeMpvSetTrackPrefs<'local>(
    mut env: JNIEnv<'local>,
    _: JClass<'local>,
    mpv_handle: jlong,
    json: JString<'local>,
) {
    if let Some(android_engine) = unsafe { engine_ref(mpv_handle) }
        && let Some(json) = jvm::read_string(&mut env, &json)
    {
        android_engine.engine().set_track_prefs(&json);
    }
}

#[unsafe(no_mangle)]
pub extern "system" fn Java_com_ntv_player_NtvPlayerView_nativeMpvSetAudioNightMode<'local>(
    _: JNIEnv<'local>,
    _: JClass<'local>,
    mpv_handle: jlong,
    enabled: jboolean,
) {
    if let Some(android_engine) = unsafe { engine_ref(mpv_handle) } {
        android_engine.engine().set_audio_night_mode(enabled != 0);
    }
}

#[unsafe(no_mangle)]
pub extern "system" fn Java_com_ntv_player_NtvPlayerView_nativeMpvSetAudioPassthrough<'local>(
    mut env: JNIEnv<'local>,
    _: JClass<'local>,
    mpv_handle: jlong,
    json: JString<'local>,
) {
    if let Some(android_engine) = unsafe { engine_ref(mpv_handle) }
        && let Some(json) = jvm::read_string(&mut env, &json)
    {
        android_engine.engine().set_audio_passthrough(&json);
    }
}

#[unsafe(no_mangle)]
pub extern "system" fn Java_com_ntv_player_NtvPlayerView_nativeMpvSetHostPassthroughCodecs<
    'local,
>(
    mut env: JNIEnv<'local>,
    _: JClass<'local>,
    mpv_handle: jlong,
    json: JString<'local>,
) {
    if let Some(android_engine) = unsafe { engine_ref(mpv_handle) }
        && let Some(json) = jvm::read_string(&mut env, &json)
    {
        android_engine.engine().set_host_passthrough_codecs(&json);
    }
}

#[unsafe(no_mangle)]
pub extern "system" fn Java_com_ntv_player_NtvPlayerView_nativeMpvSeek<'local>(
    _: JNIEnv<'local>,
    _: JClass<'local>,
    mpv_handle: jlong,
    seconds: jdouble,
) {
    if let Some(android_engine) = unsafe { engine_ref(mpv_handle) } {
        android_engine.engine().seek(seconds);
    }
}

#[unsafe(no_mangle)]
pub extern "system" fn Java_com_ntv_player_NtvPlayerView_nativeMpvSelectTrack<'local>(
    mut env: JNIEnv<'local>,
    _: JClass<'local>,
    mpv_handle: jlong,
    kind: JString<'local>,
    id: JString<'local>,
) {
    if let Some(android_engine) = unsafe { engine_ref(mpv_handle) }
        && let (Some(kind), Some(id)) = (
            jvm::read_string(&mut env, &kind),
            jvm::read_string(&mut env, &id),
        )
    {
        android_engine.engine().select_track(&kind, &id);
    }
}

#[unsafe(no_mangle)]
pub extern "system" fn Java_com_ntv_player_NtvPlayerView_nativeMpvCaptureCover<'local>(
    mut env: JNIEnv<'local>,
    _: JClass<'local>,
    mpv_handle: jlong,
    key: JString<'local>,
    tmp_path: JString<'local>,
) {
    if let Some(android_engine) = unsafe { engine_ref(mpv_handle) }
        && let (Some(key), Some(tmp_path)) = (
            jvm::read_string(&mut env, &key),
            jvm::read_string(&mut env, &tmp_path),
        )
    {
        android_engine.engine().capture_cover(&key, &tmp_path);
    }
}

#[unsafe(no_mangle)]
pub extern "system" fn Java_com_ntv_player_NtvPlayerView_nativeMpvDestroy<'local>(
    _: JNIEnv<'local>,
    _: JClass<'local>,
    mpv_handle: jlong,
) {
    if mpv_handle == 0 {
        return;
    }
    // SAFETY: `mpv_handle` came from `Box::into_raw` in `nativeMpvCreate` and is zeroed on Java side before calling destroy.
    let android_engine = unsafe { Box::from_raw(mpv_handle as *mut AndroidEngine) };
    android_engine.destroy();
}
