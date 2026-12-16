//! Dynamic `libmpv` C ABI bindings (API 2.2+) across Android and Windows.
//!
//! - **Android (`cfg(target_os = "android")`)**: dynamically loads `libmpv.so` (`RTLD_NOW | RTLD_LOCAL`)
//!   packaged in `android/mpv/ntv-libmpv.aar` and registers `JavaVM*` via `av_jni_set_java_vm` /
//!   `mpv_lavc_set_java_vm` once before the first `mpv_initialize`.
//! - **Windows (`cfg(target_os = "windows")`)**: dynamically loads `libmpv-2.dll` (or `mpv-2.dll`)
//!   through `libloading` using `LoadLibraryExW` restricted to the executable directory (or an explicit
//!   `NTV_LIBMPV_PATH` override) plus `System32`, preventing CWD/PATH DLL search-order hijacking.
//! - Structured properties (`track-list`, `video-params`, `audio-params`) use `MPV_FORMAT_NODE`
//!   converted directly into `serde_json::Value`.

#![allow(non_camel_case_types, dead_code)]

use std::{
    ffi::{CStr, CString, c_char, c_double, c_int, c_void},
    path::{Path, PathBuf},
    ptr,
    sync::OnceLock,
};

use serde_json::{Map, Value};

#[repr(C)]
pub(crate) struct mpv_handle {
    _private: [u8; 0],
}

pub(crate) const MPV_FORMAT_NONE: c_int = 0;
pub(crate) const MPV_FORMAT_STRING: c_int = 1;
pub(crate) const MPV_FORMAT_OSD_STRING: c_int = 2;
pub(crate) const MPV_FORMAT_FLAG: c_int = 3;
pub(crate) const MPV_FORMAT_INT64: c_int = 4;
pub(crate) const MPV_FORMAT_DOUBLE: c_int = 5;
pub(crate) const MPV_FORMAT_NODE: c_int = 6;
pub(crate) const MPV_FORMAT_NODE_ARRAY: c_int = 7;
pub(crate) const MPV_FORMAT_NODE_MAP: c_int = 8;
pub(crate) const MPV_FORMAT_BYTE_ARRAY: c_int = 9;

pub(crate) const MPV_EVENT_NONE: c_int = 0;
pub(crate) const MPV_EVENT_SHUTDOWN: c_int = 1;
pub(crate) const MPV_EVENT_LOG_MESSAGE: c_int = 2;
pub(crate) const MPV_EVENT_SET_PROPERTY_REPLY: c_int = 4;
pub(crate) const MPV_EVENT_START_FILE: c_int = 6;
pub(crate) const MPV_EVENT_END_FILE: c_int = 7;
pub(crate) const MPV_EVENT_FILE_LOADED: c_int = 8;
pub(crate) const MPV_EVENT_VIDEO_RECONFIG: c_int = 17;
pub(crate) const MPV_EVENT_SEEK: c_int = 20;
pub(crate) const MPV_EVENT_PLAYBACK_RESTART: c_int = 21;
pub(crate) const MPV_EVENT_PROPERTY_CHANGE: c_int = 22;

pub(crate) const MPV_END_FILE_REASON_EOF: c_int = 0;
pub(crate) const MPV_END_FILE_REASON_STOP: c_int = 2;
pub(crate) const MPV_END_FILE_REASON_QUIT: c_int = 3;
pub(crate) const MPV_END_FILE_REASON_ERROR: c_int = 4;
pub(crate) const MPV_END_FILE_REASON_REDIRECT: c_int = 5;

pub(crate) const MPV_ERROR_SUCCESS: c_int = 0;
pub(crate) const MPV_ERROR_LOADING_FAILED: c_int = -13;
pub(crate) const MPV_ERROR_UNSUPPORTED: c_int = -18;
pub(crate) const MPV_ERROR_GENERIC: c_int = -20;

/// Environment variable overriding the `libmpv-2.dll` path (file or directory) on Windows.
pub(crate) const WINDOWS_LIBMPV_ENV: &str = "NTV_LIBMPV_PATH";

/// Windows DLL filenames probed inside the application directory or `NTV_LIBMPV_PATH` directory.
const WINDOWS_DLL_NAMES: &[&str] = &["libmpv-2.dll", "mpv-2.dll"];

#[repr(C)]
pub(crate) struct mpv_event {
    pub(crate) event_id: c_int,
    pub(crate) error: c_int,
    pub(crate) reply_userdata: u64,
    pub(crate) data: *mut c_void,
}

#[repr(C)]
pub(crate) struct mpv_event_property {
    pub(crate) name: *const c_char,
    pub(crate) format: c_int,
    pub(crate) data: *mut c_void,
}

#[repr(C)]
pub(crate) struct mpv_event_end_file {
    pub(crate) reason: c_int,
    pub(crate) error: c_int,
    pub(crate) playlist_entry_id: i64,
    pub(crate) playlist_insert_id: i64,
    pub(crate) playlist_insert_num_entries: c_int,
}

#[repr(C)]
pub(crate) struct mpv_event_log_message {
    pub(crate) prefix: *const c_char,
    pub(crate) level: *const c_char,
    pub(crate) text: *const c_char,
    pub(crate) log_level: c_int,
}

#[repr(C)]
pub(crate) union mpv_node_u {
    pub(crate) string: *mut c_char,
    pub(crate) flag: c_int,
    pub(crate) int64: i64,
    pub(crate) double_: c_double,
    pub(crate) list: *mut mpv_node_list,
    pub(crate) ba: *mut c_void,
}

#[repr(C)]
pub(crate) struct mpv_node {
    pub(crate) u: mpv_node_u,
    pub(crate) format: c_int,
}

#[repr(C)]
pub(crate) struct mpv_node_list {
    pub(crate) num: c_int,
    pub(crate) values: *mut mpv_node,
    pub(crate) keys: *mut *mut c_char,
}

pub(crate) type mpv_stream_cb_read_fn =
    unsafe extern "C" fn(cookie: *mut c_void, buf: *mut c_char, nbytes: u64) -> i64;
pub(crate) type mpv_stream_cb_seek_fn =
    unsafe extern "C" fn(cookie: *mut c_void, offset: i64) -> i64;
pub(crate) type mpv_stream_cb_size_fn = unsafe extern "C" fn(cookie: *mut c_void) -> i64;
pub(crate) type mpv_stream_cb_close_fn = unsafe extern "C" fn(cookie: *mut c_void);
pub(crate) type mpv_stream_cb_cancel_fn = unsafe extern "C" fn(cookie: *mut c_void);
pub(crate) type mpv_stream_cb_open_ro_fn = unsafe extern "C" fn(
    user_data: *mut c_void,
    uri: *mut c_char,
    info: *mut mpv_stream_cb_info,
) -> c_int;

#[repr(C)]
pub(crate) struct mpv_stream_cb_info {
    pub(crate) cookie: *mut c_void,
    pub(crate) read_fn: Option<mpv_stream_cb_read_fn>,
    pub(crate) seek_fn: Option<mpv_stream_cb_seek_fn>,
    pub(crate) size_fn: Option<mpv_stream_cb_size_fn>,
    pub(crate) close_fn: Option<mpv_stream_cb_close_fn>,
    pub(crate) cancel_fn: Option<mpv_stream_cb_cancel_fn>,
}

/// Platform handle keeping the dynamically loaded `libmpv` module mapped for process lifetime.
struct LoadedLibrary {
    #[cfg(target_os = "android")]
    _handle: *mut c_void,
    #[cfg(target_os = "windows")]
    _handle: libloading::os::windows::Library,
}

/// Resolved function table dynamically loaded from `libmpv.so` (Android) or `libmpv-2.dll` (Windows).
pub(crate) struct MpvApi {
    _lib: LoadedLibrary,
    pub(crate) client_api_version: unsafe extern "C" fn() -> u64,
    pub(crate) error_string: unsafe extern "C" fn(c_int) -> *const c_char,
    pub(crate) free: unsafe extern "C" fn(*mut c_void),
    pub(crate) free_node_contents: unsafe extern "C" fn(*mut mpv_node),
    pub(crate) create: unsafe extern "C" fn() -> *mut mpv_handle,
    pub(crate) initialize: unsafe extern "C" fn(*mut mpv_handle) -> c_int,
    pub(crate) terminate_destroy: unsafe extern "C" fn(*mut mpv_handle),
    pub(crate) set_option_string:
        unsafe extern "C" fn(*mut mpv_handle, *const c_char, *const c_char) -> c_int,
    pub(crate) command: unsafe extern "C" fn(*mut mpv_handle, *mut *const c_char) -> c_int,
    pub(crate) command_async:
        unsafe extern "C" fn(*mut mpv_handle, u64, *mut *const c_char) -> c_int,
    pub(crate) command_string: unsafe extern "C" fn(*mut mpv_handle, *const c_char) -> c_int,
    pub(crate) set_property:
        unsafe extern "C" fn(*mut mpv_handle, *const c_char, c_int, *mut c_void) -> c_int,
    pub(crate) set_property_async:
        unsafe extern "C" fn(*mut mpv_handle, u64, *const c_char, c_int, *mut c_void) -> c_int,
    pub(crate) set_property_string:
        unsafe extern "C" fn(*mut mpv_handle, *const c_char, *const c_char) -> c_int,
    pub(crate) get_property:
        unsafe extern "C" fn(*mut mpv_handle, *const c_char, c_int, *mut c_void) -> c_int,
    pub(crate) get_property_string:
        unsafe extern "C" fn(*mut mpv_handle, *const c_char) -> *mut c_char,
    pub(crate) observe_property:
        unsafe extern "C" fn(*mut mpv_handle, u64, *const c_char, c_int) -> c_int,
    pub(crate) wait_event: unsafe extern "C" fn(*mut mpv_handle, c_double) -> *mut mpv_event,
    pub(crate) wakeup: unsafe extern "C" fn(*mut mpv_handle),
    pub(crate) request_log_messages: unsafe extern "C" fn(*mut mpv_handle, *const c_char) -> c_int,
    pub(crate) stream_cb_add_ro: unsafe extern "C" fn(
        *mut mpv_handle,
        *const c_char,
        *mut c_void,
        mpv_stream_cb_open_ro_fn,
    ) -> c_int,
    #[cfg(target_os = "android")]
    pub(crate) av_jni_set_java_vm: Option<unsafe extern "C" fn(*mut c_void, *mut c_void) -> c_int>,
    #[cfg(target_os = "android")]
    pub(crate) mpv_lavc_set_java_vm: Option<unsafe extern "C" fn(*mut c_void) -> c_int>,
}

// SAFETY: Every field is a process-global function pointer or OS module handle valid for process lifetime.
unsafe impl Send for MpvApi {}
unsafe impl Sync for MpvApi {}

static API: OnceLock<Result<MpvApi, String>> = OnceLock::new();

#[cfg(target_os = "android")]
static JVM_INIT: std::sync::Once = std::sync::Once::new();

/// Loads the platform `libmpv` shared library once and returns its resolved function table.
pub(crate) fn load() -> Result<&'static MpvApi, String> {
    match API.get_or_init(load_inner) {
        Ok(api) => Ok(api),
        Err(err) => Err(err.clone()),
    }
}

#[cfg(target_os = "android")]
fn load_inner() -> Result<MpvApi, String> {
    // SAFETY: `libmpv.so` is packaged in `ntv-libmpv.aar` with zero non-system DT_NEEDED dependencies.
    let lib = unsafe { libc::dlopen(c"libmpv.so".as_ptr(), libc::RTLD_NOW | libc::RTLD_LOCAL) };
    if lib.is_null() {
        let msg = unsafe {
            let err = libc::dlerror();
            if err.is_null() {
                "unknown dlopen error".to_owned()
            } else {
                CStr::from_ptr(err).to_string_lossy().into_owned()
            }
        };
        return Err(format!("dlopen(libmpv.so) failed: {msg}"));
    }

    unsafe fn sym_cast<T>(ptr: *mut c_void) -> T {
        debug_assert_eq!(std::mem::size_of::<T>(), std::mem::size_of::<*mut c_void>());
        // SAFETY: `dlsym` returns a function pointer with the exact ABI declared on `MpvApi`.
        unsafe { std::mem::transmute_copy(&ptr) }
    }

    macro_rules! sym {
        ($name:literal) => {{
            let ptr = unsafe { libc::dlsym(lib, $name.as_ptr()) };
            if ptr.is_null() {
                return Err(format!(
                    "libmpv.so missing required symbol {:?}",
                    $name.to_str().unwrap_or("")
                ));
            }
            unsafe { sym_cast(ptr) }
        }};
    }

    macro_rules! opt_sym {
        ($name:literal) => {{
            let ptr = unsafe { libc::dlsym(lib, $name.as_ptr()) };
            if ptr.is_null() {
                None
            } else {
                Some(unsafe { sym_cast(ptr) })
            }
        }};
    }

    let api = MpvApi {
        _lib: LoadedLibrary { _handle: lib },
        client_api_version: sym!(c"mpv_client_api_version"),
        error_string: sym!(c"mpv_error_string"),
        free: sym!(c"mpv_free"),
        free_node_contents: sym!(c"mpv_free_node_contents"),
        create: sym!(c"mpv_create"),
        initialize: sym!(c"mpv_initialize"),
        terminate_destroy: sym!(c"mpv_terminate_destroy"),
        set_option_string: sym!(c"mpv_set_option_string"),
        command: sym!(c"mpv_command"),
        command_async: sym!(c"mpv_command_async"),
        command_string: sym!(c"mpv_command_string"),
        set_property: sym!(c"mpv_set_property"),
        set_property_async: sym!(c"mpv_set_property_async"),
        set_property_string: sym!(c"mpv_set_property_string"),
        get_property: sym!(c"mpv_get_property"),
        get_property_string: sym!(c"mpv_get_property_string"),
        observe_property: sym!(c"mpv_observe_property"),
        wait_event: sym!(c"mpv_wait_event"),
        wakeup: sym!(c"mpv_wakeup"),
        request_log_messages: sym!(c"mpv_request_log_messages"),
        stream_cb_add_ro: sym!(c"mpv_stream_cb_add_ro"),
        av_jni_set_java_vm: opt_sym!(c"av_jni_set_java_vm"),
        mpv_lavc_set_java_vm: opt_sym!(c"mpv_lavc_set_java_vm"),
    };

    let version = unsafe { (api.client_api_version)() };
    log::info!(
        "ntv.player: loaded libmpv.so (client API {}.{:#x})",
        version >> 16,
        version & 0xFFFF
    );
    Ok(api)
}

/// Strategy for loading a Windows `libmpv` DLL candidate with `LoadLibraryExW` search restrictions.
#[derive(Debug, Clone, PartialEq, Eq)]
pub(crate) struct WindowsDllCandidate {
    pub(crate) path: PathBuf,
    pub(crate) use_dll_load_dir: bool,
}

/// Computes the ordered list of safe Windows DLL load candidates without ever searching `PATH`.
///
/// - When `env_override` (`NTV_LIBMPV_PATH`) is set, probes only that explicit file or directory
///   (resolved against `cwd` if relative) using `LOAD_LIBRARY_SEARCH_DLL_LOAD_DIR | SYSTEM32`.
/// - Otherwise probes `<exe_dir>\libmpv-2.dll` and `<exe_dir>\mpv-2.dll` using
///   `LOAD_LIBRARY_SEARCH_DLL_LOAD_DIR | SYSTEM32`, falling back to bare application-directory lookup
///   (`LOAD_LIBRARY_SEARCH_APPLICATION_DIR | SYSTEM32`) only if `exe_dir` cannot be determined.
/// - In debug/dev builds (`include_dev_nsh_dir = true`), also probes `<cwd>\.nsh\mpv-windows\` so
///   `nsh run` finds `tools/mpv-windows/fetch.mjs`'s output automatically; release builds never probe CWD.
pub(crate) fn resolve_windows_dll_candidates(
    exe_dir: Option<&Path>,
    env_override: Option<&str>,
    cwd: Option<&Path>,
    include_dev_nsh_dir: bool,
) -> Vec<WindowsDllCandidate> {
    if let Some(raw) = env_override.map(str::trim).filter(|s| !s.is_empty()) {
        let mut path = PathBuf::from(raw);
        if !path.is_absolute()
            && let Some(base) = cwd
        {
            path = base.join(&path);
        }
        let looks_like_dir = raw.ends_with('\\') || raw.ends_with('/') || path.is_dir();
        if looks_like_dir {
            return WINDOWS_DLL_NAMES
                .iter()
                .map(|name| WindowsDllCandidate {
                    path: path.join(name),
                    use_dll_load_dir: true,
                })
                .collect();
        }
        return vec![WindowsDllCandidate {
            path,
            use_dll_load_dir: true,
        }];
    }

    let mut out: Vec<WindowsDllCandidate> = if let Some(dir) = exe_dir {
        WINDOWS_DLL_NAMES
            .iter()
            .map(|name| WindowsDllCandidate {
                path: dir.join(name),
                use_dll_load_dir: true,
            })
            .collect()
    } else {
        WINDOWS_DLL_NAMES
            .iter()
            .map(|name| WindowsDllCandidate {
                path: PathBuf::from(name),
                use_dll_load_dir: false,
            })
            .collect()
    };

    if include_dev_nsh_dir && let Some(base) = cwd {
        let dev_dir = base.join(".nsh").join("mpv-windows");
        for name in WINDOWS_DLL_NAMES {
            out.push(WindowsDllCandidate {
                path: dev_dir.join(name),
                use_dll_load_dir: true,
            });
        }
    }

    out
}

/// Appends `<repo>/.nsh/mpv-windows/` DLL candidates during `cargo test` when no explicit
/// `NTV_LIBMPV_PATH` override is set, because Cargo runs crate tests with `cwd = ext/ntv-player`.
#[cfg(all(test, target_os = "windows"))]
pub(crate) fn append_test_repo_dll_candidates(
    mut candidates: Vec<WindowsDllCandidate>,
    env_override: Option<&str>,
) -> Vec<WindowsDllCandidate> {
    if env_override.map(str::trim).is_none_or(str::is_empty)
        && let Some(repo_root) = Path::new(env!("CARGO_MANIFEST_DIR"))
            .parent()
            .and_then(Path::parent)
    {
        let dev_dir = repo_root.join(".nsh").join("mpv-windows");
        for name in WINDOWS_DLL_NAMES {
            candidates.push(WindowsDllCandidate {
                path: dev_dir.join(name),
                use_dll_load_dir: true,
            });
        }
    }
    candidates
}

#[cfg(target_os = "windows")]
fn load_inner() -> Result<MpvApi, String> {
    use libloading::os::windows::{
        LOAD_LIBRARY_SEARCH_APPLICATION_DIR, LOAD_LIBRARY_SEARCH_DLL_LOAD_DIR,
        LOAD_LIBRARY_SEARCH_SYSTEM32, Library,
    };

    let exe_dir = std::env::current_exe()
        .ok()
        .and_then(|p| p.parent().map(Path::to_path_buf));
    let env_override = std::env::var(WINDOWS_LIBMPV_ENV).ok();
    let cwd = std::env::current_dir().ok();
    let candidates = resolve_windows_dll_candidates(
        exe_dir.as_deref(),
        env_override.as_deref(),
        cwd.as_deref(),
        cfg!(debug_assertions),
    );
    #[cfg(test)]
    let candidates = append_test_repo_dll_candidates(candidates, env_override.as_deref());

    let mut errors = Vec::new();
    let mut loaded: Option<(PathBuf, Library)> = None;
    for candidate in candidates {
        let flags = if candidate.use_dll_load_dir && candidate.path.is_absolute() {
            LOAD_LIBRARY_SEARCH_DLL_LOAD_DIR | LOAD_LIBRARY_SEARCH_SYSTEM32
        } else {
            LOAD_LIBRARY_SEARCH_APPLICATION_DIR | LOAD_LIBRARY_SEARCH_SYSTEM32
        };
        // SAFETY: `LoadLibraryExW` with restricted flags loads only from the explicit/application dir and System32.
        match unsafe { Library::load_with_flags(&candidate.path, flags) } {
            Ok(lib) => {
                loaded = Some((candidate.path, lib));
                break;
            }
            Err(err) => errors.push(format!("{}: {err}", candidate.path.display())),
        }
    }

    let (loaded_path, lib) = loaded.ok_or_else(|| {
        format!(
            "failed to load libmpv-2.dll ({})",
            if errors.is_empty() {
                "no candidates".to_owned()
            } else {
                errors.join("; ")
            }
        )
    })?;

    macro_rules! sym {
        ($name:literal, $ty:ty) => {{
            // SAFETY: symbol ABI matches the official libmpv 2.2+ C header.
            let symbol = unsafe { lib.get::<$ty>($name) }.map_err(|err| {
                format!(
                    "{} missing required symbol {}: {err}",
                    loaded_path.display(),
                    String::from_utf8_lossy($name).trim_end_matches('\0')
                )
            })?;
            *symbol
        }};
    }

    let api = MpvApi {
        client_api_version: sym!(b"mpv_client_api_version\0", unsafe extern "C" fn() -> u64),
        error_string: sym!(
            b"mpv_error_string\0",
            unsafe extern "C" fn(c_int) -> *const c_char
        ),
        free: sym!(b"mpv_free\0", unsafe extern "C" fn(*mut c_void)),
        free_node_contents: sym!(
            b"mpv_free_node_contents\0",
            unsafe extern "C" fn(*mut mpv_node)
        ),
        create: sym!(b"mpv_create\0", unsafe extern "C" fn() -> *mut mpv_handle),
        initialize: sym!(
            b"mpv_initialize\0",
            unsafe extern "C" fn(*mut mpv_handle) -> c_int
        ),
        terminate_destroy: sym!(
            b"mpv_terminate_destroy\0",
            unsafe extern "C" fn(*mut mpv_handle)
        ),
        set_option_string: sym!(
            b"mpv_set_option_string\0",
            unsafe extern "C" fn(*mut mpv_handle, *const c_char, *const c_char) -> c_int
        ),
        command: sym!(
            b"mpv_command\0",
            unsafe extern "C" fn(*mut mpv_handle, *mut *const c_char) -> c_int
        ),
        command_async: sym!(
            b"mpv_command_async\0",
            unsafe extern "C" fn(*mut mpv_handle, u64, *mut *const c_char) -> c_int
        ),
        command_string: sym!(
            b"mpv_command_string\0",
            unsafe extern "C" fn(*mut mpv_handle, *const c_char) -> c_int
        ),
        set_property: sym!(
            b"mpv_set_property\0",
            unsafe extern "C" fn(*mut mpv_handle, *const c_char, c_int, *mut c_void) -> c_int
        ),
        set_property_async: sym!(
            b"mpv_set_property_async\0",
            unsafe extern "C" fn(*mut mpv_handle, u64, *const c_char, c_int, *mut c_void) -> c_int
        ),
        set_property_string: sym!(
            b"mpv_set_property_string\0",
            unsafe extern "C" fn(*mut mpv_handle, *const c_char, *const c_char) -> c_int
        ),
        get_property: sym!(
            b"mpv_get_property\0",
            unsafe extern "C" fn(*mut mpv_handle, *const c_char, c_int, *mut c_void) -> c_int
        ),
        get_property_string: sym!(
            b"mpv_get_property_string\0",
            unsafe extern "C" fn(*mut mpv_handle, *const c_char) -> *mut c_char
        ),
        observe_property: sym!(
            b"mpv_observe_property\0",
            unsafe extern "C" fn(*mut mpv_handle, u64, *const c_char, c_int) -> c_int
        ),
        wait_event: sym!(
            b"mpv_wait_event\0",
            unsafe extern "C" fn(*mut mpv_handle, c_double) -> *mut mpv_event
        ),
        wakeup: sym!(b"mpv_wakeup\0", unsafe extern "C" fn(*mut mpv_handle)),
        request_log_messages: sym!(
            b"mpv_request_log_messages\0",
            unsafe extern "C" fn(*mut mpv_handle, *const c_char) -> c_int
        ),
        stream_cb_add_ro: sym!(
            b"mpv_stream_cb_add_ro\0",
            unsafe extern "C" fn(
                *mut mpv_handle,
                *const c_char,
                *mut c_void,
                mpv_stream_cb_open_ro_fn,
            ) -> c_int
        ),
        _lib: LoadedLibrary { _handle: lib },
    };

    let version = unsafe { (api.client_api_version)() };
    log::info!(
        "ntv.player: loaded {} (client API {}.{:#x})",
        loaded_path.display(),
        version >> 16,
        version & 0xFFFF
    );
    Ok(api)
}

#[cfg(not(any(target_os = "android", target_os = "windows")))]
fn load_inner() -> Result<MpvApi, String> {
    Err("libmpv dynamic loading is unsupported on this platform".to_owned())
}

impl MpvApi {
    /// Registers the process `JavaVM*` with FFmpeg/mpv JNI once (mandatory on Android even for `hwdec=no`).
    #[cfg(target_os = "android")]
    pub(crate) fn ensure_java_vm(&self, vm: *mut c_void) {
        if vm.is_null() {
            return;
        }
        JVM_INIT.call_once(|| {
            if let Some(f) = self.av_jni_set_java_vm {
                let rc = unsafe { f(vm, ptr::null_mut()) };
                log::info!("ntv.player: av_jni_set_java_vm returned {rc}");
            } else if let Some(f) = self.mpv_lavc_set_java_vm {
                let rc = unsafe { f(vm) };
                log::info!("ntv.player: mpv_lavc_set_java_vm returned {rc}");
            } else {
                log::warn!(
                    "ntv.player: neither av_jni_set_java_vm nor mpv_lavc_set_java_vm exported"
                );
            }
        });
    }

    pub(crate) fn error_text(&self, code: c_int) -> String {
        // SAFETY: `mpv_error_string` returns a static NUL-terminated string.
        let ptr = unsafe { (self.error_string)(code) };
        if ptr.is_null() {
            format!("mpv error {code}")
        } else {
            unsafe { CStr::from_ptr(ptr) }
                .to_string_lossy()
                .into_owned()
        }
    }

    pub(crate) fn set_option_str(&self, ctx: *mut mpv_handle, name: &str, value: &str) -> c_int {
        let (Ok(n), Ok(v)) = (cstr(name), cstr(value)) else {
            return MPV_ERROR_GENERIC;
        };
        unsafe { (self.set_option_string)(ctx, n.as_ptr(), v.as_ptr()) }
    }

    pub(crate) fn set_prop_str(&self, ctx: *mut mpv_handle, name: &str, value: &str) -> c_int {
        let (Ok(n), Ok(v)) = (cstr(name), cstr(value)) else {
            return MPV_ERROR_GENERIC;
        };
        unsafe { (self.set_property_string)(ctx, n.as_ptr(), v.as_ptr()) }
    }

    pub(crate) fn set_prop_str_async(
        &self,
        ctx: *mut mpv_handle,
        name: &str,
        value: &str,
    ) -> c_int {
        self.set_prop_str_async_reply(ctx, 0, name, value)
    }

    pub(crate) fn set_prop_str_async_reply(
        &self,
        ctx: *mut mpv_handle,
        reply_userdata: u64,
        name: &str,
        value: &str,
    ) -> c_int {
        let (Ok(n), Ok(v)) = (cstr(name), cstr(value)) else {
            return MPV_ERROR_GENERIC;
        };
        let mut ptr_val: *const c_char = v.as_ptr();
        unsafe {
            (self.set_property_async)(
                ctx,
                reply_userdata,
                n.as_ptr(),
                MPV_FORMAT_STRING,
                (&mut ptr_val as *mut *const c_char).cast(),
            )
        }
    }

    pub(crate) fn set_prop_i64(&self, ctx: *mut mpv_handle, name: &str, mut value: i64) -> c_int {
        let Ok(n) = cstr(name) else {
            return MPV_ERROR_GENERIC;
        };
        unsafe {
            (self.set_property)(
                ctx,
                n.as_ptr(),
                MPV_FORMAT_INT64,
                (&mut value as *mut i64).cast(),
            )
        }
    }

    pub(crate) fn set_prop_i64_async(
        &self,
        ctx: *mut mpv_handle,
        name: &str,
        mut value: i64,
    ) -> c_int {
        let Ok(n) = cstr(name) else {
            return MPV_ERROR_GENERIC;
        };
        unsafe {
            (self.set_property_async)(
                ctx,
                0,
                n.as_ptr(),
                MPV_FORMAT_INT64,
                (&mut value as *mut i64).cast(),
            )
        }
    }

    pub(crate) fn set_prop_f64_async(
        &self,
        ctx: *mut mpv_handle,
        name: &str,
        mut value: f64,
    ) -> c_int {
        let Ok(n) = cstr(name) else {
            return MPV_ERROR_GENERIC;
        };
        unsafe {
            (self.set_property_async)(
                ctx,
                0,
                n.as_ptr(),
                MPV_FORMAT_DOUBLE,
                (&mut value as *mut f64).cast(),
            )
        }
    }

    pub(crate) fn set_prop_flag_async(
        &self,
        ctx: *mut mpv_handle,
        name: &str,
        value: bool,
    ) -> c_int {
        let Ok(n) = cstr(name) else {
            return MPV_ERROR_GENERIC;
        };
        let mut flag: c_int = if value { 1 } else { 0 };
        unsafe {
            (self.set_property_async)(
                ctx,
                0,
                n.as_ptr(),
                MPV_FORMAT_FLAG,
                (&mut flag as *mut c_int).cast(),
            )
        }
    }

    pub(crate) fn get_prop_f64(&self, ctx: *mut mpv_handle, name: &str) -> Option<f64> {
        let n = cstr(name).ok()?;
        let mut val: f64 = 0.0;
        let rc = unsafe {
            (self.get_property)(
                ctx,
                n.as_ptr(),
                MPV_FORMAT_DOUBLE,
                (&mut val as *mut f64).cast(),
            )
        };
        (rc == MPV_ERROR_SUCCESS && val.is_finite()).then_some(val)
    }

    pub(crate) fn get_prop_i64(&self, ctx: *mut mpv_handle, name: &str) -> Option<i64> {
        let n = cstr(name).ok()?;
        let mut val: i64 = 0;
        let rc = unsafe {
            (self.get_property)(
                ctx,
                n.as_ptr(),
                MPV_FORMAT_INT64,
                (&mut val as *mut i64).cast(),
            )
        };
        (rc == MPV_ERROR_SUCCESS).then_some(val)
    }

    pub(crate) fn get_prop_str(&self, ctx: *mut mpv_handle, name: &str) -> Option<String> {
        let n = cstr(name).ok()?;
        let raw = unsafe { (self.get_property_string)(ctx, n.as_ptr()) };
        if raw.is_null() {
            return None;
        }
        let text = unsafe { CStr::from_ptr(raw) }
            .to_string_lossy()
            .into_owned();
        unsafe { (self.free)(raw.cast()) };
        Some(text)
    }

    pub(crate) fn get_prop_node_json(&self, ctx: *mut mpv_handle, name: &str) -> Option<Value> {
        let n = cstr(name).ok()?;
        let mut node = mpv_node {
            u: mpv_node_u { int64: 0 },
            format: MPV_FORMAT_NONE,
        };
        let rc = unsafe {
            (self.get_property)(
                ctx,
                n.as_ptr(),
                MPV_FORMAT_NODE,
                (&mut node as *mut mpv_node).cast(),
            )
        };
        if rc != MPV_ERROR_SUCCESS {
            return None;
        }
        let value = unsafe { node_to_json(&node) };
        unsafe { (self.free_node_contents)(&mut node) };
        Some(value)
    }

    pub(crate) fn observe(&self, ctx: *mut mpv_handle, id: u64, name: &str, format: c_int) {
        if let Ok(n) = cstr(name) {
            unsafe {
                (self.observe_property)(ctx, id, n.as_ptr(), format);
            }
        }
    }

    pub(crate) fn command_async_args(&self, ctx: *mut mpv_handle, args: &[&str]) -> c_int {
        let c_args: Vec<CString> = match args.iter().map(|s| cstr(s)).collect() {
            Ok(v) => v,
            Err(_) => return MPV_ERROR_GENERIC,
        };
        let mut ptrs: Vec<*const c_char> = c_args.iter().map(|s| s.as_ptr()).collect();
        ptrs.push(ptr::null());
        unsafe { (self.command_async)(ctx, 0, ptrs.as_mut_ptr()) }
    }

    pub(crate) fn command_sync_args(&self, ctx: *mut mpv_handle, args: &[&str]) -> c_int {
        let c_args: Vec<CString> = match args.iter().map(|s| cstr(s)).collect() {
            Ok(v) => v,
            Err(_) => return MPV_ERROR_GENERIC,
        };
        let mut ptrs: Vec<*const c_char> = c_args.iter().map(|s| s.as_ptr()).collect();
        ptrs.push(ptr::null());
        unsafe { (self.command)(ctx, ptrs.as_mut_ptr()) }
    }
}

fn cstr(s: &str) -> Result<CString, ()> {
    CString::new(s).map_err(|_| ())
}

/// Recursively converts a borrowed `mpv_node` (e.g. from `MPV_EVENT_PROPERTY_CHANGE`) into a `serde_json::Value`.
///
/// # Safety
/// `node` must point to a valid `mpv_node` returned by libmpv.
pub(crate) unsafe fn node_to_json(node: &mpv_node) -> Value {
    unsafe {
        match node.format {
            MPV_FORMAT_NONE => Value::Null,
            MPV_FORMAT_STRING | MPV_FORMAT_OSD_STRING => {
                if node.u.string.is_null() {
                    Value::Null
                } else {
                    Value::String(CStr::from_ptr(node.u.string).to_string_lossy().into_owned())
                }
            }
            MPV_FORMAT_FLAG => Value::Bool(node.u.flag != 0),
            MPV_FORMAT_INT64 => Value::from(node.u.int64),
            MPV_FORMAT_DOUBLE => {
                serde_json::Number::from_f64(node.u.double_).map_or(Value::Null, Value::Number)
            }
            MPV_FORMAT_NODE_ARRAY => {
                if node.u.list.is_null() {
                    return Value::Array(Vec::new());
                }
                let list = &*node.u.list;
                let count = list.num.max(0) as usize;
                let mut arr = Vec::with_capacity(count);
                if !list.values.is_null() {
                    let slice = std::slice::from_raw_parts(list.values, count);
                    for item in slice {
                        arr.push(node_to_json(item));
                    }
                }
                Value::Array(arr)
            }
            MPV_FORMAT_NODE_MAP => {
                if node.u.list.is_null() {
                    return Value::Object(Map::new());
                }
                let list = &*node.u.list;
                let count = list.num.max(0) as usize;
                let mut map = Map::with_capacity(count);
                if !list.values.is_null() && !list.keys.is_null() {
                    let values = std::slice::from_raw_parts(list.values, count);
                    let keys = std::slice::from_raw_parts(list.keys, count);
                    for (k_ptr, val) in keys.iter().zip(values.iter()) {
                        if !k_ptr.is_null() {
                            let key = CStr::from_ptr(*k_ptr).to_string_lossy().into_owned();
                            map.insert(key, node_to_json(val));
                        }
                    }
                }
                Value::Object(map)
            }
            _ => Value::Null,
        }
    }
}

#[cfg(test)]
mod tests {
    use serde_json::json;

    use super::*;

    #[test]
    fn windows_dll_candidates_prefer_exe_dir_without_path_search() {
        let exe_dir = Path::new(r"C:\Apps\NTV");
        let cwd = Path::new(r"E:\work\NTV");
        let list = resolve_windows_dll_candidates(Some(exe_dir), None, Some(cwd), false);
        assert_eq!(list.len(), 2);
        assert_eq!(list[0].path, exe_dir.join("libmpv-2.dll"));
        assert!(list[0].use_dll_load_dir);
        assert_eq!(list[1].path, exe_dir.join("mpv-2.dll"));
        assert!(list[1].use_dll_load_dir);

        // Dev builds append `<cwd>\.nsh\mpv-windows\` after `<exe_dir>`.
        let dev_list = resolve_windows_dll_candidates(Some(exe_dir), None, Some(cwd), true);
        assert_eq!(dev_list.len(), 4);
        assert_eq!(dev_list[0].path, exe_dir.join("libmpv-2.dll"));
        assert_eq!(
            dev_list[2].path,
            cwd.join(".nsh").join("mpv-windows").join("libmpv-2.dll")
        );
        assert!(dev_list[2].use_dll_load_dir);
    }

    #[test]
    fn windows_dll_candidates_respect_explicit_file_and_dir_overrides() {
        let exe_dir = Path::new(r"C:\Apps\NTV");
        let file_list = resolve_windows_dll_candidates(
            Some(exe_dir),
            Some(r"  E:\deps\custom-mpv.dll  "),
            None,
            true,
        );
        assert_eq!(file_list.len(), 1);
        assert_eq!(file_list[0].path, PathBuf::from(r"E:\deps\custom-mpv.dll"));
        assert!(file_list[0].use_dll_load_dir);

        let dir_list =
            resolve_windows_dll_candidates(Some(exe_dir), Some(r"E:\deps\mpv\"), None, true);
        assert_eq!(dir_list.len(), 2);
        assert_eq!(
            dir_list[0].path,
            PathBuf::from(r"E:\deps\mpv\").join("libmpv-2.dll")
        );
        assert_eq!(
            dir_list[1].path,
            PathBuf::from(r"E:\deps\mpv\").join("mpv-2.dll")
        );

        let rel_list = resolve_windows_dll_candidates(
            Some(exe_dir),
            Some("vendor/libmpv-2.dll"),
            Some(Path::new(r"E:\work")),
            false,
        );
        assert_eq!(
            rel_list[0].path,
            Path::new(r"E:\work").join("vendor/libmpv-2.dll")
        );

        // Relative directory without trailing slash must resolve against `cwd` before `is_dir()`.
        let tmp_root = std::env::temp_dir().join(format!(
            "ntv-mpv-ffi-test-{}-{}",
            std::process::id(),
            std::time::SystemTime::now()
                .duration_since(std::time::UNIX_EPOCH)
                .unwrap_or_default()
                .as_nanos()
        ));
        let rel_sub = tmp_root.join("mpv-bin");
        std::fs::create_dir_all(&rel_sub).unwrap();
        let rel_dir_list =
            resolve_windows_dll_candidates(Some(exe_dir), Some("mpv-bin"), Some(&tmp_root), false);
        let _ = std::fs::remove_dir_all(&tmp_root);
        assert_eq!(rel_dir_list.len(), 2);
        assert_eq!(rel_dir_list[0].path, rel_sub.join("libmpv-2.dll"));
        assert!(rel_dir_list[0].use_dll_load_dir);
        assert_eq!(rel_dir_list[1].path, rel_sub.join("mpv-2.dll"));
    }

    #[test]
    fn windows_dll_candidates_fallback_to_application_dir_when_exe_dir_missing() {
        let list = resolve_windows_dll_candidates(None, Some("   "), None, false);
        assert_eq!(list.len(), 2);
        assert_eq!(list[0].path, PathBuf::from("libmpv-2.dll"));
        assert!(!list[0].use_dll_load_dir);
        assert_eq!(list[1].path, PathBuf::from("mpv-2.dll"));
        assert!(!list[1].use_dll_load_dir);
    }

    #[test]
    fn node_to_json_converts_scalars_arrays_and_maps() {
        let title = CString::new("Main").unwrap();
        let key_title = CString::new("title").unwrap();
        let key_id = CString::new("id").unwrap();
        let key_selected = CString::new("selected").unwrap();
        let key_fps = CString::new("fps").unwrap();
        let key_nan = CString::new("nan").unwrap();

        let mut map_keys = [
            key_title.as_ptr().cast_mut(),
            key_id.as_ptr().cast_mut(),
            key_selected.as_ptr().cast_mut(),
            key_fps.as_ptr().cast_mut(),
            key_nan.as_ptr().cast_mut(),
        ];
        let mut map_vals = [
            mpv_node {
                u: mpv_node_u {
                    string: title.as_ptr().cast_mut(),
                },
                format: MPV_FORMAT_STRING,
            },
            mpv_node {
                u: mpv_node_u { int64: 2 },
                format: MPV_FORMAT_INT64,
            },
            mpv_node {
                u: mpv_node_u { flag: 1 },
                format: MPV_FORMAT_FLAG,
            },
            mpv_node {
                u: mpv_node_u { double_: 23.976 },
                format: MPV_FORMAT_DOUBLE,
            },
            mpv_node {
                u: mpv_node_u { double_: f64::NAN },
                format: MPV_FORMAT_DOUBLE,
            },
        ];
        let mut map_list = mpv_node_list {
            num: map_vals.len() as c_int,
            values: map_vals.as_mut_ptr(),
            keys: map_keys.as_mut_ptr(),
        };
        let mut arr_vals = [
            mpv_node {
                u: mpv_node_u {
                    list: &mut map_list,
                },
                format: MPV_FORMAT_NODE_MAP,
            },
            mpv_node {
                u: mpv_node_u { int64: 0 },
                format: MPV_FORMAT_NONE,
            },
        ];
        let mut arr_list = mpv_node_list {
            num: arr_vals.len() as c_int,
            values: arr_vals.as_mut_ptr(),
            keys: ptr::null_mut(),
        };
        let root = mpv_node {
            u: mpv_node_u {
                list: &mut arr_list,
            },
            format: MPV_FORMAT_NODE_ARRAY,
        };

        let converted = unsafe { node_to_json(&root) };
        assert_eq!(
            converted,
            json!([
                { "title": "Main", "id": 2, "selected": true, "fps": 23.976, "nan": null },
                null
            ])
        );
    }
}
