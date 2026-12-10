//! Custom `ntv://` stream protocol for `libmpv` (`mpv_stream_cb_add_ro`) and OpenSubtitles 64-bit hashing.
//!
//! - **Platform-independent**: OpenSubtitles 64 KiB head + tail media hashing (`compute_opensubtitles_hash`,
//!   `opensubtitles_hash_from_chunks`) and packed subtitle response decoding (`unpack_fetched_subtitle`),
//!   compiled and unit-tested on all host and desktop targets as well as Android.
//! - **Android (`cfg(target_os = "android")`)**: `StreamContext` bridges `ntv://` directly to Java `StreamBridge`
//!   (HTTP/HTTPS, WebDAV, cloud drives via `TransferHub`, SMB2/3 via `SmbDataSource`, offline `SimpleCache`,
//!   and Blu-ray/DVD discs via `DiscDataSource`) without loopback HTTP overhead.
//!
//! ABI invariants enforced in the Android bridge:
//! - Every JNI callback attaches via `attach_current_thread_as_daemon()` and runs inside `with_local_frame`
//!   so mpv demuxer threads never leak JNI local references.
//! - Immediately after `open_fn`, libmpv probes seekability by calling `seek_fn(cookie, 0)`; returning `0`
//!   without reopening preserves seekability and eliminates a redundant upstream request.
//! - `read_fn` wraps libmpv's destination buffer directly in a JNI `DirectByteBuffer` for zero extra native copies.

use std::io::{self, Read, Seek, SeekFrom};

/// Byte count read from both the start and the end of a media file for the OpenSubtitles 64-bit hash.
#[cfg_attr(target_os = "android", allow(dead_code))]
pub(crate) const OPENSUBTITLES_CHUNK_SIZE: usize = 65_536;

/// Minimum media length (128 KiB) eligible for OpenSubtitles hash computation.
#[cfg_attr(target_os = "android", allow(dead_code))]
pub(crate) const OPENSUBTITLES_MIN_SIZE: u64 = 131_072;

/// Computed OpenSubtitles media fingerprint (`{ hash, size }`), formatted as 16-char lowercase hex.
#[cfg_attr(target_os = "android", allow(dead_code))]
#[derive(Debug, Clone, PartialEq, Eq)]
pub(crate) struct VideoHash {
    pub(crate) hash: String,
    pub(crate) size: u64,
}

/// Computes the standard OpenSubtitles 64-bit hash from `file_size`, the first 64 KiB (`head`),
/// and the last 64 KiB (`tail`) as little-endian `u64` wrapping sums.
///
/// Returns `None` if `file_size < OPENSUBTITLES_MIN_SIZE` or either chunk is not exactly 64 KiB.
#[cfg_attr(target_os = "android", allow(dead_code))]
pub(crate) fn opensubtitles_hash_from_chunks(
    file_size: u64,
    head: &[u8],
    tail: &[u8],
) -> Option<VideoHash> {
    if file_size < OPENSUBTITLES_MIN_SIZE
        || head.len() != OPENSUBTITLES_CHUNK_SIZE
        || tail.len() != OPENSUBTITLES_CHUNK_SIZE
    {
        return None;
    }
    let mut hash = file_size;
    let (head_words, _) = head.as_chunks::<8>();
    for &chunk in head_words {
        hash = hash.wrapping_add(u64::from_le_bytes(chunk));
    }
    let (tail_words, _) = tail.as_chunks::<8>();
    for &chunk in tail_words {
        hash = hash.wrapping_add(u64::from_le_bytes(chunk));
    }
    Some(VideoHash {
        hash: format!("{hash:016x}"),
        size: file_size,
    })
}

/// Computes the standard OpenSubtitles 64-bit hash from any seekable reader (`Read + Seek`).
///
/// Returns `Ok(None)` when the stream is smaller than 128 KiB (`OPENSUBTITLES_MIN_SIZE`).
#[cfg_attr(target_os = "android", allow(dead_code))]
pub(crate) fn compute_opensubtitles_hash<R: Read + Seek>(
    reader: &mut R,
) -> io::Result<Option<VideoHash>> {
    let size = reader.seek(SeekFrom::End(0))?;
    if size < OPENSUBTITLES_MIN_SIZE {
        return Ok(None);
    }
    let mut head = vec![0u8; OPENSUBTITLES_CHUNK_SIZE];
    reader.seek(SeekFrom::Start(0))?;
    reader.read_exact(&mut head)?;

    let mut tail = vec![0u8; OPENSUBTITLES_CHUNK_SIZE];
    reader.seek(SeekFrom::Start(size - OPENSUBTITLES_CHUNK_SIZE as u64))?;
    reader.read_exact(&mut tail)?;

    Ok(opensubtitles_hash_from_chunks(size, &head, &tail))
}

/// Unpacks Java `StreamBridge.fetchSubtitle`'s binary envelope:
/// `[u32 BE content_type_len][content_type UTF-8][raw subtitle payload bytes]`.
pub(crate) fn unpack_fetched_subtitle(packed: &[u8]) -> Option<(Option<String>, Vec<u8>)> {
    if packed.len() < 4 {
        return None;
    }
    let ct_len = u32::from_be_bytes([packed[0], packed[1], packed[2], packed[3]]) as usize;
    let body_start = 4usize.checked_add(ct_len)?;
    if body_start > packed.len() {
        return None;
    }
    let content_type = if ct_len == 0 {
        None
    } else {
        let raw = String::from_utf8_lossy(&packed[4..body_start]);
        let trimmed = raw.trim();
        (!trimmed.is_empty()).then(|| trimmed.to_owned())
    };
    Some((content_type, packed[body_start..].to_vec()))
}

#[cfg(target_os = "android")]
pub(crate) use android_bridge::StreamContext;

#[cfg(target_os = "android")]
mod android_bridge {
    use std::{
        collections::BTreeMap,
        ffi::{CStr, c_char, c_int, c_void},
        sync::{
            Arc, Mutex,
            atomic::{AtomicBool, Ordering},
        },
    };

    use nsh::jni::{
        JNIEnv, JavaVM,
        objects::{GlobalRef, JByteArray, JClass, JLongArray, JValue},
    };

    use super::unpack_fetched_subtitle;
    use crate::{
        jvm,
        mpv::{
            ffi::{
                MPV_ERROR_GENERIC, MPV_ERROR_LOADING_FAILED, MPV_ERROR_SUCCESS,
                MPV_ERROR_UNSUPPORTED, MpvApi, mpv_handle, mpv_stream_cb_info,
            },
            parse_stream_id,
        },
    };

    const STREAM_BRIDGE_CLASS: &str = "com.ntv.player.StreamBridge";
    /// Cap per-call JNI reads to 256 KiB so `cancel_fn` interrupts promptly during seeks and stops.
    const MAX_READ_CHUNK: usize = 256 * 1024;

    /// Shared context pinned for the lifetime of one `MpvEngine` and passed as `user_data` to `mpv_stream_cb_add_ro`.
    pub(crate) struct StreamContext {
        vm: JavaVM,
        bridge_class: GlobalRef,
        active: Mutex<Vec<Arc<CancelEntry>>>,
    }

    struct CancelEntry {
        open_handle: i64,
        canceled: AtomicBool,
    }

    struct OpenCookie {
        ctx: Arc<StreamContext>,
        entry: Arc<CancelEntry>,
        total_size: i64,
        position: i64,
    }

    impl StreamContext {
        pub(crate) fn new(env: &mut JNIEnv<'_>) -> Result<Arc<Self>, String> {
            let vm = env.get_java_vm().map_err(|e| format!("get_java_vm: {e}"))?;
            let bridge_class = jvm::class(env, STREAM_BRIDGE_CLASS)
                .map_err(|e| format!("load StreamBridge: {e}"))?;
            Ok(Arc::new(Self {
                vm,
                bridge_class,
                active: Mutex::new(Vec::new()),
            }))
        }

        /// Registers the `ntv` stream protocol on an initialized `mpv_handle`.
        ///
        /// Returns a raw pointer cloned from `self` that MUST be reclaimed via [`reclaim_user_data`]
        /// only after `mpv_terminate_destroy` completes.
        pub(crate) fn register(
            self: &Arc<Self>,
            api: &MpvApi,
            handle: *mut mpv_handle,
        ) -> Result<*mut c_void, String> {
            let raw = Arc::into_raw(Arc::clone(self)) as *mut c_void;
            let rc = unsafe { (api.stream_cb_add_ro)(handle, c"ntv".as_ptr(), raw, ntv_open_cb) };
            if rc != MPV_ERROR_SUCCESS {
                unsafe {
                    drop(Arc::from_raw(raw as *const StreamContext));
                }
                return Err(format!(
                    "mpv_stream_cb_add_ro(ntv) failed: {}",
                    api.error_text(rc)
                ));
            }
            Ok(raw)
        }

        /// Reclaims the `Arc` pointer handed to `mpv_stream_cb_add_ro` after `mpv_terminate_destroy` returns.
        ///
        /// # Safety
        /// Must be called at most once after the associated `mpv_handle` is fully destroyed.
        pub(crate) unsafe fn reclaim_user_data(raw: *mut c_void) {
            if !raw.is_null() {
                unsafe {
                    drop(Arc::from_raw(raw as *const StreamContext));
                }
            }
        }

        /// Cancels every open `ntv://` stream immediately (unblocking demuxer reads before shutdown).
        pub(crate) fn cancel_all(&self) {
            let entries: Vec<Arc<CancelEntry>> = self
                .active
                .lock()
                .unwrap_or_else(|e| e.into_inner())
                .clone();
            for entry in entries {
                entry.canceled.store(true, Ordering::Release);
                let _ = self.call_cancel(entry.open_handle);
            }
        }

        fn track(&self, entry: &Arc<CancelEntry>) {
            self.active
                .lock()
                .unwrap_or_else(|e| e.into_inner())
                .push(Arc::clone(entry));
        }

        fn untrack(&self, open_handle: i64) {
            self.active
                .lock()
                .unwrap_or_else(|e| e.into_inner())
                .retain(|e| e.open_handle != open_handle);
        }

        fn with_env<T>(
            &self,
            f: impl FnOnce(&mut JNIEnv<'_>, &JClass<'_>) -> Result<T, String>,
        ) -> Result<T, String> {
            let mut env = self
                .vm
                .attach_current_thread_as_daemon()
                .map_err(|e| format!("JNI attach failed: {e}"))?;
            let cls_ref = &self.bridge_class;
            env.with_local_frame(16, |env| {
                let cls: &JClass<'_> = cls_ref.as_obj().into();
                Ok::<_, nsh::jni::errors::Error>(f(env, cls))
            })
            .map_err(|e| format!("JNI local frame failed: {e}"))?
        }

        fn call_open(&self, stream_id: i64) -> Option<(i64, i64)> {
            self.with_env(|env, cls| {
                let res = env.call_static_method(cls, "open", "(J)[J", &[JValue::Long(stream_id)]);
                let obj = match res {
                    Ok(v) => v.l().map_err(|e| e.to_string())?,
                    Err(err) => {
                        clear_exception(env);
                        return Err(err.to_string());
                    }
                };
                if obj.is_null() {
                    return Err("StreamBridge.open returned null".to_owned());
                }
                let arr = JLongArray::from(obj);
                let mut pair = [0i64; 2];
                env.get_long_array_region(&arr, 0, &mut pair)
                    .map_err(|e| e.to_string())?;
                Ok((pair[0], pair[1]))
            })
            .ok()
        }

        fn call_read(&self, open_handle: i64, buf: *mut u8, len: usize) -> i64 {
            self.with_env(|env, cls| {
                // SAFETY: `buf` is valid for `len` bytes during this synchronous JNI call on the demuxer thread.
                let direct =
                    unsafe { env.new_direct_byte_buffer(buf, len) }.map_err(|e| e.to_string())?;
                let res = env.call_static_method(
                    cls,
                    "read",
                    "(JLjava/nio/ByteBuffer;I)I",
                    &[
                        JValue::Long(open_handle),
                        JValue::Object(&direct),
                        JValue::Int(len as i32),
                    ],
                );
                match res {
                    Ok(v) => v.i().map(i64::from).map_err(|e| e.to_string()),
                    Err(err) => {
                        clear_exception(env);
                        Err(err.to_string())
                    }
                }
            })
            .unwrap_or(-1)
        }

        fn call_seek(&self, open_handle: i64, offset: i64) -> i64 {
            self.with_env(|env, cls| {
                let res = env.call_static_method(
                    cls,
                    "seek",
                    "(JJ)J",
                    &[JValue::Long(open_handle), JValue::Long(offset)],
                );
                match res {
                    Ok(v) => v.j().map_err(|e| e.to_string()),
                    Err(err) => {
                        clear_exception(env);
                        Err(err.to_string())
                    }
                }
            })
            .unwrap_or(i64::from(MPV_ERROR_GENERIC))
        }

        fn call_cancel(&self, open_handle: i64) -> Result<(), String> {
            self.with_env(|env, cls| {
                let res =
                    env.call_static_method(cls, "cancel", "(J)V", &[JValue::Long(open_handle)]);
                if let Err(err) = res {
                    clear_exception(env);
                    return Err(err.to_string());
                }
                Ok(())
            })
        }

        fn call_close(&self, open_handle: i64) {
            let _ = self.with_env(|env, cls| {
                let res =
                    env.call_static_method(cls, "close", "(J)V", &[JValue::Long(open_handle)]);
                if let Err(err) = res {
                    clear_exception(env);
                    return Err(err.to_string());
                }
                Ok(())
            });
        }

        /// Reads the last structured error JSON recorded for `stream_id` (if any) and clears it.
        pub(crate) fn take_last_error(&self, stream_id: i64) -> Option<String> {
            if stream_id <= 0 {
                return None;
            }
            self.with_env(|env, cls| {
                let res = env.call_static_method(
                    cls,
                    "takeLastError",
                    "(J)Ljava/lang/String;",
                    &[JValue::Long(stream_id)],
                );
                let obj = match res {
                    Ok(v) => v.l().map_err(|e| e.to_string())?,
                    Err(err) => {
                        clear_exception(env);
                        return Err(err.to_string());
                    }
                };
                if obj.is_null() {
                    return Ok(None);
                }
                Ok(jvm::read_string(env, &obj.into()))
            })
            .ok()
            .flatten()
        }

        /// Queries Blu-ray MPLS PID -> ISO 639-2 language metadata for `stream_id`.
        ///
        /// Returns `None` while disc probing has not completed yet (or the stream is unknown),
        /// `Some(empty)` once probed without MPLS languages, and `Some(map)` when languages are available.
        pub(crate) fn track_languages(&self, stream_id: i64) -> Option<BTreeMap<i64, String>> {
            if stream_id <= 0 {
                return Some(BTreeMap::new());
            }
            let raw = self
                .with_env(|env, cls| {
                    let res = env.call_static_method(
                        cls,
                        "trackLanguages",
                        "(J)Ljava/lang/String;",
                        &[JValue::Long(stream_id)],
                    );
                    let obj = match res {
                        Ok(v) => v.l().map_err(|e| e.to_string())?,
                        Err(err) => {
                            clear_exception(env);
                            return Err(err.to_string());
                        }
                    };
                    if obj.is_null() {
                        return Ok(None);
                    }
                    Ok(jvm::read_string(env, &obj.into()))
                })
                .ok()
                .flatten()?;
            if raw.is_empty() {
                return Some(BTreeMap::new());
            }
            Some(crate::mpv::tracks::parse_disc_track_languages(&raw))
        }

        /// Downloads an external subtitle URL via Java `StreamBridge` with optional header isolation,
        /// returning `(content_type, raw_bytes)`.
        pub(crate) fn fetch_subtitle(
            &self,
            stream_id: i64,
            url: &str,
            headers_json: &str,
            isolate_headers: bool,
            max_bytes: i32,
        ) -> Result<(Option<String>, Vec<u8>), String> {
            let packed = self.with_env(|env, cls| {
                let jurl = env.new_string(url).map_err(|e| e.to_string())?;
                let jheaders = env.new_string(headers_json).map_err(|e| e.to_string())?;
                let res = env.call_static_method(
                    cls,
                    "fetchSubtitle",
                    "(JLjava/lang/String;Ljava/lang/String;ZI)[B",
                    &[
                        JValue::Long(stream_id),
                        JValue::Object(&jurl),
                        JValue::Object(&jheaders),
                        JValue::Bool(u8::from(isolate_headers)),
                        JValue::Int(max_bytes),
                    ],
                );
                let obj = match res {
                    Ok(v) => v.l().map_err(|e| e.to_string())?,
                    Err(err) => {
                        clear_exception(env);
                        return Err(err.to_string());
                    }
                };
                if obj.is_null() {
                    return Err("subtitle fetch returned null".to_owned());
                }
                env.convert_byte_array(JByteArray::from(obj))
                    .map_err(|e| e.to_string())
            })?;
            unpack_fetched_subtitle(&packed)
                .ok_or_else(|| "malformed subtitle fetch envelope".to_owned())
        }
    }

    fn clear_exception(env: &mut JNIEnv<'_>) {
        if env.exception_check().unwrap_or(false) {
            let _ = env.exception_clear();
        }
    }

    unsafe extern "C" fn ntv_open_cb(
        user_data: *mut c_void,
        uri: *mut c_char,
        info: *mut mpv_stream_cb_info,
    ) -> c_int {
        if user_data.is_null() || uri.is_null() || info.is_null() {
            return MPV_ERROR_LOADING_FAILED;
        }
        let ctx = unsafe {
            let ptr = user_data as *const StreamContext;
            Arc::increment_strong_count(ptr);
            Arc::from_raw(ptr)
        };
        let uri_str = unsafe { CStr::from_ptr(uri) }.to_string_lossy();
        let Some(stream_id) = parse_stream_id(&uri_str) else {
            log::warn!("ntv.player: invalid ntv:// URI: {uri_str}");
            return MPV_ERROR_LOADING_FAILED;
        };
        let Some((open_handle, total_size)) = ctx.call_open(stream_id) else {
            return MPV_ERROR_LOADING_FAILED;
        };
        let entry = Arc::new(CancelEntry {
            open_handle,
            canceled: AtomicBool::new(false),
        });
        ctx.track(&entry);
        let cookie = Box::new(OpenCookie {
            ctx,
            entry,
            total_size,
            position: 0,
        });
        unsafe {
            (*info).cookie = Box::into_raw(cookie).cast();
            (*info).read_fn = Some(ntv_read_cb);
            (*info).seek_fn = Some(ntv_seek_cb);
            (*info).size_fn = Some(ntv_size_cb);
            (*info).close_fn = Some(ntv_close_cb);
            (*info).cancel_fn = Some(ntv_cancel_cb);
        }
        MPV_ERROR_SUCCESS
    }

    unsafe extern "C" fn ntv_read_cb(cookie: *mut c_void, buf: *mut c_char, nbytes: u64) -> i64 {
        if cookie.is_null() || buf.is_null() {
            return -1;
        }
        let state = unsafe { &mut *(cookie as *mut OpenCookie) };
        if state.entry.canceled.load(Ordering::Acquire) {
            return -1;
        }
        let want = (nbytes as usize).min(MAX_READ_CHUNK);
        if want == 0 {
            return 0;
        }
        let n = state
            .ctx
            .call_read(state.entry.open_handle, buf.cast::<u8>(), want);
        if n > 0 {
            state.position += n;
        }
        n
    }

    unsafe extern "C" fn ntv_seek_cb(cookie: *mut c_void, offset: i64) -> i64 {
        if cookie.is_null() || offset < 0 {
            return i64::from(MPV_ERROR_GENERIC);
        }
        let state = unsafe { &mut *(cookie as *mut OpenCookie) };
        if state.entry.canceled.load(Ordering::Acquire) {
            return i64::from(MPV_ERROR_GENERIC);
        }
        // Critical: libmpv probes seekability immediately after open_fn with seek(0).
        // Returning current position without reopening confirms seekability at zero cost.
        if offset == state.position {
            return offset;
        }
        if state.total_size >= 0 && offset > state.total_size {
            return i64::from(MPV_ERROR_GENERIC);
        }
        let pos = state.ctx.call_seek(state.entry.open_handle, offset);
        if pos >= 0 {
            state.position = pos;
            pos
        } else {
            i64::from(MPV_ERROR_GENERIC)
        }
    }

    unsafe extern "C" fn ntv_size_cb(cookie: *mut c_void) -> i64 {
        if cookie.is_null() {
            return i64::from(MPV_ERROR_UNSUPPORTED);
        }
        let state = unsafe { &*(cookie as *const OpenCookie) };
        if state.total_size >= 0 {
            state.total_size
        } else {
            i64::from(MPV_ERROR_UNSUPPORTED)
        }
    }

    unsafe extern "C" fn ntv_cancel_cb(cookie: *mut c_void) {
        if cookie.is_null() {
            return;
        }
        let state = unsafe { &*(cookie as *const OpenCookie) };
        state.entry.canceled.store(true, Ordering::Release);
        let _ = state.ctx.call_cancel(state.entry.open_handle);
    }

    unsafe extern "C" fn ntv_close_cb(cookie: *mut c_void) {
        if cookie.is_null() {
            return;
        }
        let state = unsafe { Box::from_raw(cookie as *mut OpenCookie) };
        state.ctx.untrack(state.entry.open_handle);
        state.ctx.call_close(state.entry.open_handle);
    }
}

#[cfg(test)]
mod tests {
    use std::io::Cursor;

    use super::*;

    #[test]
    fn opensubtitles_hash_rejects_short_files_and_formats_zero_padded_hex() {
        let mut short = Cursor::new(vec![0u8; (OPENSUBTITLES_MIN_SIZE - 1) as usize]);
        assert_eq!(compute_opensubtitles_hash(&mut short).unwrap(), None);

        let mut exact = Cursor::new(vec![0u8; OPENSUBTITLES_MIN_SIZE as usize]);
        assert_eq!(
            compute_opensubtitles_hash(&mut exact).unwrap(),
            Some(VideoHash {
                hash: "0000000000020000".to_owned(),
                size: OPENSUBTITLES_MIN_SIZE,
            })
        );
    }

    #[test]
    fn opensubtitles_hash_reference_vector_verifies_little_endian_wrap_and_ignores_middle() {
        // Construct a 200,000-byte synthetic media stream:
        // - head word 0 = 0x0102030405060708 LE
        // - head word 1 = 0xFFFFFFFFFFFFFFF0 LE (forces 64-bit unsigned wrap-around)
        // - middle bytes (65536..134464) = 0xAA (must NOT influence the hash)
        // - tail last word = 0x1122334455667788 LE
        let size: usize = 200_000;
        let mut data = vec![0u8; size];
        data[0..8].copy_from_slice(&0x0102_0304_0506_0708_u64.to_le_bytes());
        data[8..16].copy_from_slice(&0xFFFF_FFFF_FFFF_FFF0_u64.to_le_bytes());
        for b in &mut data[OPENSUBTITLES_CHUNK_SIZE..(size - OPENSUBTITLES_CHUNK_SIZE)] {
            *b = 0xAA;
        }
        data[(size - 8)..size].copy_from_slice(&0x1122_3344_5566_7788_u64.to_le_bytes());

        // Expected: (200_000 + 0x0102030405060708 + 0xFFFFFFFFFFFFFFF0 + 0x1122334455667788) mod 2^64
        // = (0x00030D40 + 0x122436485A6C7E80) mod 2^64 = 0x122436485A6F8BC0
        let expected_u64 = (size as u64)
            .wrapping_add(0x0102_0304_0506_0708)
            .wrapping_add(0xFFFF_FFFF_FFFF_FFF0)
            .wrapping_add(0x1122_3344_5566_7788);
        assert_eq!(expected_u64, 0x1224_3648_5A6F_8BC0);

        let mut cursor = Cursor::new(data.clone());
        let computed = compute_opensubtitles_hash(&mut cursor).unwrap().unwrap();
        assert_eq!(computed.size, size as u64);
        assert_eq!(computed.hash, "122436485a6f8bc0");

        // Mutating middle bytes leaves the hash identical.
        let mut mutated = data;
        mutated[OPENSUBTITLES_CHUNK_SIZE + 100] ^= 0xFF;
        let computed2 = compute_opensubtitles_hash(&mut Cursor::new(mutated))
            .unwrap()
            .unwrap();
        assert_eq!(computed2, computed);
    }

    #[test]
    fn unpacks_subtitle_response_envelope() {
        let ct = b"text/vtt; charset=utf-8";
        let body = b"WEBVTT\n\n00:00:01.000 --> 00:00:02.000\nHi\n";
        let mut packed = Vec::new();
        packed.extend_from_slice(&(ct.len() as u32).to_be_bytes());
        packed.extend_from_slice(ct);
        packed.extend_from_slice(body);
        let (parsed_ct, parsed_body) = unpack_fetched_subtitle(&packed).unwrap();
        assert_eq!(parsed_ct.as_deref(), Some("text/vtt; charset=utf-8"));
        assert_eq!(parsed_body, body);

        // Empty content-type header unpacks to None.
        let mut no_ct = vec![0, 0, 0, 0];
        no_ct.extend_from_slice(body);
        assert_eq!(unpack_fetched_subtitle(&no_ct), Some((None, body.to_vec())));

        // Truncated envelope fails safely.
        assert_eq!(unpack_fetched_subtitle(&[0, 0, 0, 10, b'a']), None);
        assert_eq!(unpack_fetched_subtitle(&[0, 1]), None);
    }
}
