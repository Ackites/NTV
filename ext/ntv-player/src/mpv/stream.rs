//! Custom `ntv://` stream protocol for `libmpv` (`mpv_stream_cb_add_ro`), bridging directly to Java `StreamBridge`.
//!
//! Serves single files (HTTP/HTTPS, WebDAV, cloud drives via `TransferHub`, SMB2/3 via `SmbDataSource`,
//! offline `SimpleCache`, and Blu-ray/DVD discs via `DiscDataSource`) without loopback HTTP overhead.
//!
//! ABI invariants enforced here:
//! - Every JNI callback attaches via `attach_current_thread_as_daemon()` and runs inside `with_local_frame`
//!   so mpv demuxer threads never leak JNI local references.
//! - Immediately after `open_fn`, libmpv probes seekability by calling `seek_fn(cookie, 0)`; returning `0`
//!   without reopening preserves seekability and eliminates a redundant upstream request.
//! - `read_fn` wraps libmpv's destination buffer directly in a JNI `DirectByteBuffer` for zero extra native copies.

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
    objects::{GlobalRef, JClass, JLongArray, JValue},
};

use crate::{
    jvm,
    mpv::{
        ffi::{
            MPV_ERROR_GENERIC, MPV_ERROR_LOADING_FAILED, MPV_ERROR_SUCCESS, MPV_ERROR_UNSUPPORTED,
            MpvApi, mpv_handle, mpv_stream_cb_info,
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
        let bridge_class =
            jvm::class(env, STREAM_BRIDGE_CLASS).map_err(|e| format!("load StreamBridge: {e}"))?;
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
            let res = env.call_static_method(cls, "cancel", "(J)V", &[JValue::Long(open_handle)]);
            if let Err(err) = res {
                clear_exception(env);
                return Err(err.to_string());
            }
            Ok(())
        })
    }

    fn call_close(&self, open_handle: i64) {
        let _ = self.with_env(|env, cls| {
            let res = env.call_static_method(cls, "close", "(J)V", &[JValue::Long(open_handle)]);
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

    /// Downloads an external subtitle URL (HTTP/HTTPS with episode headers, or `smb://`) via Java `StreamBridge`.
    pub(crate) fn fetch_subtitle_bytes(
        &self,
        stream_id: i64,
        url: &str,
        max_bytes: i32,
    ) -> Result<Vec<u8>, String> {
        self.with_env(|env, cls| {
            let jurl = env.new_string(url).map_err(|e| e.to_string())?;
            let res = env.call_static_method(
                cls,
                "fetchSubtitle",
                "(JLjava/lang/String;I)[B",
                &[
                    JValue::Long(stream_id),
                    JValue::Object(&jurl),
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
            env.convert_byte_array(nsh::jni::objects::JByteArray::from(obj))
                .map_err(|e| e.to_string())
        })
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
