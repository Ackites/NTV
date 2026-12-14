//! JNI entrypoints for Java helper classes (`AdFilter`, `CastProxy`, and `Smb`).

use nsh::jni::{
    JNIEnv,
    errors::Result as JniResult,
    objects::{JByteArray, JByteBuffer, JClass, JString},
    sys::{jboolean, jbyteArray, jint, jlong, jlongArray},
};

use crate::jvm;

/// `AdFilter.nativeStrip`: removes the ad segments from raw UTF-8 playlist bytes; returns null when nothing is removed.
#[unsafe(no_mangle)]
pub extern "system" fn Java_com_ntv_player_AdFilter_nativeStrip<'local>(
    mut env: JNIEnv<'local>,
    _: JClass<'local>,
    uri: JString<'local>,
    input: JByteArray<'local>,
) -> jbyteArray {
    let Some(uri) = jvm::read_string(&mut env, &uri) else {
        return std::ptr::null_mut();
    };
    let Ok(raw) = env.convert_byte_array(&input) else {
        return std::ptr::null_mut();
    };
    let text = String::from_utf8_lossy(&raw);
    let Some(stripped) = crate::ads::strip(&uri, &text) else {
        return std::ptr::null_mut();
    };
    log::info!(
        "ntv.player: stripped {} ad breaks ({} segments, {:.1} s): {uri}",
        stripped.groups,
        stripped.segments,
        stripped.seconds
    );
    env.byte_array_from_slice(stripped.playlist.as_bytes())
        .map(JByteArray::into_raw)
        .unwrap_or(std::ptr::null_mut())
}

/// `CastProxy.nativeRewrite`: rewrites raw UTF-8 HLS playlist bytes for the TV (`crate::cast::rewrite`).
/// Returns a packed `byte[]`: `[u32 BE playlist_len][playlist UTF-8][route + ' ' + target1 UTF-8]\0[...]`.
#[unsafe(no_mangle)]
pub extern "system" fn Java_com_ntv_player_CastProxy_nativeRewrite<'local>(
    mut env: JNIEnv<'local>,
    _: JClass<'local>,
    url: JString<'local>,
    input: JByteArray<'local>,
    base: JString<'local>,
    relay: jboolean,
) -> jbyteArray {
    let (Some(url), Some(base)) = (
        jvm::read_string(&mut env, &url),
        jvm::read_string(&mut env, &base),
    ) else {
        return std::ptr::null_mut();
    };
    let Ok(raw) = env.convert_byte_array(&input) else {
        return std::ptr::null_mut();
    };
    let text = String::from_utf8_lossy(&raw);
    let out = crate::cast::rewrite::rewrite(&url, &text, &base, relay != 0);

    let targets_bytes: usize = out.targets.iter().map(|(_, t)| t.len() + 3).sum();
    let Ok(playlist_len) = u32::try_from(out.playlist.len()) else {
        return std::ptr::null_mut();
    };
    let mut packed = Vec::with_capacity(4 + out.playlist.len() + targets_bytes);
    packed.extend_from_slice(&playlist_len.to_be_bytes());
    packed.extend_from_slice(out.playlist.as_bytes());
    for (route, target) in &out.targets {
        packed.extend_from_slice(route.path().as_bytes());
        packed.push(b' ');
        packed.extend_from_slice(target.as_bytes());
        packed.push(0);
    }
    env.byte_array_from_slice(&packed)
        .map(JByteArray::into_raw)
        .unwrap_or(std::ptr::null_mut())
}

/// `CastProxy.nativePrepareSubtitle`: decompresses, normalizes to UTF-8, and converts any supported text
/// external subtitle format (SRT/ASS/SSA/VTT/LRC/SMI/TTML) into clean UTF-8 `.srt` bytes; returns null on failure or bitmap input.
#[unsafe(no_mangle)]
pub extern "system" fn Java_com_ntv_player_CastProxy_nativePrepareSubtitle<'local>(
    mut env: JNIEnv<'local>,
    _: JClass<'local>,
    format: JString<'local>,
    url: JString<'local>,
    content_type: JString<'local>,
    input: JByteArray<'local>,
) -> jbyteArray {
    let format_name = jvm::read_string(&mut env, &format).unwrap_or_default();
    let url = jvm::read_string(&mut env, &url).unwrap_or_default();
    let content_type = jvm::read_string(&mut env, &content_type);
    let Ok(raw) = env.convert_byte_array(&input) else {
        return std::ptr::null_mut();
    };
    let requested = crate::cast::subtitle::parse_format_name(&format_name);
    match crate::cast::subtitle::to_srt(requested, &url, content_type.as_deref(), &raw) {
        Ok(srt) => env
            .byte_array_from_slice(&srt)
            .map(JByteArray::into_raw)
            .unwrap_or(std::ptr::null_mut()),
        Err(err) => {
            log::warn!("ntv.cast: subtitle conversion failed for {url}: {err}");
            std::ptr::null_mut()
        }
    }
}

/// Exception thrown on SMB failures (read by Java's `Smb.reasonOf` along the cause chain).
const SMB_EXCEPTION: &str = "com/ntv/player/Smb$SmbException";

/// `Smb.nativeOpen`: opens a file in an SMB share and returns `long[]{handle, length}`.
#[unsafe(no_mangle)]
pub extern "system" fn Java_com_ntv_player_Smb_nativeOpen<'local>(
    mut env: JNIEnv<'local>,
    _: JClass<'local>,
    url: JString<'local>,
    authorization: JString<'local>,
) -> jlongArray {
    let Some(url) = jvm::read_string(&mut env, &url) else {
        return std::ptr::null_mut();
    };
    let authorization = jvm::read_string(&mut env, &authorization);
    match crate::smb::open(&url, authorization.as_deref()) {
        Ok((handle, length)) => {
            let pair = || -> JniResult<jlongArray> {
                let array = env.new_long_array(2)?;
                env.set_long_array_region(&array, 0, &[handle, length as jlong])?;
                Ok(array.into_raw())
            };
            pair().unwrap_or_else(|_| {
                crate::smb::close(handle);
                std::ptr::null_mut()
            })
        }
        Err(e) => {
            let _ = env.throw_new(SMB_EXCEPTION, e.to_string());
            std::ptr::null_mut()
        }
    }
}

/// `Smb.nativeReadDirect`: zero-copy read into a Java `DirectByteBuffer`, returning bytes read or -1 at EOF.
#[unsafe(no_mangle)]
pub extern "system" fn Java_com_ntv_player_Smb_nativeReadDirect<'local>(
    mut env: JNIEnv<'local>,
    _: JClass<'local>,
    handle: jlong,
    position: jlong,
    buffer: JByteBuffer<'local>,
    length: jint,
) -> jint {
    if position < 0 || length <= 0 {
        return 0;
    }
    let (Ok(ptr), Ok(cap)) = (
        env.get_direct_buffer_address(&buffer),
        env.get_direct_buffer_capacity(&buffer),
    ) else {
        let _ = env.throw_new(SMB_EXCEPTION, "SMB buffer must be a direct ByteBuffer");
        return -1;
    };
    let want = (length as usize).min(cap);
    if want == 0 {
        return 0;
    }
    // SAFETY: `buffer` is a live JNI direct buffer owned exclusively by the calling `SmbDataSource` thread.
    let slice = unsafe { std::slice::from_raw_parts_mut(ptr, want) };
    match crate::smb::read(handle, position as u64, slice) {
        Ok(0) => -1,
        Ok(n) => n as jint,
        Err(e) => {
            let _ = env.throw_new(SMB_EXCEPTION, e.to_string());
            -1
        }
    }
}

/// `Smb.nativeClose`: closes the handle (an already closed one is ignored).
#[unsafe(no_mangle)]
pub extern "system" fn Java_com_ntv_player_Smb_nativeClose<'local>(
    _: JNIEnv<'local>,
    _: JClass<'local>,
    handle: jlong,
) {
    crate::smb::close(handle);
}
