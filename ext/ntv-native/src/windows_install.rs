//! Windows installer registry synchronization for Add/Remove Programs (`DisplayVersion`).
//!
//! When NTV is installed via the per-user Inno Setup installer (`AppId=com.ntv.app`), later
//! in-place `.zip` updates delivered by `nsh/updater` replace `NTV.exe` directly without running
//! Setup again, leaving the HKCU Uninstall `DisplayVersion` value stale. Calling
//! [`DesktopInstall::sync_display_version`] once on startup updates `DisplayVersion` only when the
//! registered `InstallLocation` matches the running executable's directory (so portable copies
//! never modify an installed instance's entry).

#[cfg(any(windows, test))]
use std::path::Path;

use nsh_core::prelude::*;

/// Windows installer metadata synchronization exported to TSX.
#[module]
pub struct DesktopInstall;

#[module]
impl DesktopInstall {
    /// Syncs the Inno Setup per-user ARP `DisplayVersion` for `app_id` to `version`.
    ///
    /// Returns `true` only when an existing matching ARP entry was updated; returns `false` on
    /// non-Windows targets, portable runs, mismatched `InstallLocation`, or when already current.
    pub fn sync_display_version(app_id: String, version: String) -> bool {
        sync_uninstall_display_version(&app_id, &version)
    }
}

/// Validates and trims a registry-safe Inno Setup `AppId` key segment.
#[cfg(any(windows, test))]
fn validate_app_id(app_id: &str) -> Option<&str> {
    if app_id
        .chars()
        .any(|c| c.is_control() || matches!(c, '\\' | '/'))
    {
        return None;
    }
    let trimmed = app_id.trim();
    if trimmed.is_empty() || trimmed.len() > 128 {
        return None;
    }
    Some(trimmed)
}

/// Validates and trims a version string suitable for ARP `DisplayVersion`.
#[cfg(any(windows, test))]
fn validate_version(version: &str) -> Option<&str> {
    if version.chars().any(char::is_control) {
        return None;
    }
    let trimmed = version.trim();
    if trimmed.is_empty() || trimmed.len() > 64 {
        return None;
    }
    Some(trimmed)
}

/// Normalizes a Windows directory path for case- and separator-insensitive comparison.
#[cfg(any(windows, test))]
fn normalize_windows_dir(raw: &str) -> Option<String> {
    let cleaned = raw.trim().trim_end_matches('\0').trim();
    let unquoted = cleaned
        .strip_prefix('"')
        .and_then(|s| s.strip_suffix('"'))
        .unwrap_or(cleaned)
        .trim();
    if unquoted.is_empty() {
        return None;
    }

    let mut normalized = unquoted.replace('/', "\\");
    if normalized
        .get(..8)
        .is_some_and(|prefix| prefix.eq_ignore_ascii_case(r"\\?\UNC\"))
    {
        normalized = format!(r"\\{}", &normalized[8..]);
    } else if let Some(rest) = normalized.strip_prefix(r"\\?\") {
        normalized = rest.to_owned();
    }

    while normalized.ends_with('\\') && !is_root_dir(&normalized) {
        normalized.pop();
    }

    if normalized.is_empty() {
        return None;
    }
    Some(normalized.to_lowercase())
}

#[cfg(any(windows, test))]
fn is_root_dir(path: &str) -> bool {
    let bytes = path.as_bytes();
    (bytes.len() == 3 && bytes[0].is_ascii_alphabetic() && bytes[1] == b':' && bytes[2] == b'\\')
        || path == r"\"
}

/// Returns `true` when `install_location` points to the same directory as `exe_dir`.
#[cfg(any(windows, test))]
pub(crate) fn paths_match(install_location: &str, exe_dir: &Path) -> bool {
    let Some(lhs) = normalize_windows_dir(install_location) else {
        return false;
    };
    let Some(rhs) = exe_dir.to_str().and_then(normalize_windows_dir) else {
        return false;
    };
    lhs == rhs
}

#[cfg(windows)]
fn sync_uninstall_display_version(app_id: &str, version: &str) -> bool {
    let Some(app_id) = validate_app_id(app_id) else {
        return false;
    };
    let Some(version) = validate_version(version) else {
        return false;
    };
    let Ok(exe_path) = std::env::current_exe() else {
        return false;
    };
    let Some(exe_dir) = exe_path.parent() else {
        return false;
    };
    let subkey = format!(r"Software\Microsoft\Windows\CurrentVersion\Uninstall\{app_id}_is1");
    win_registry::sync_display_version_at(&subkey, exe_dir, version)
}

#[cfg(not(windows))]
fn sync_uninstall_display_version(_app_id: &str, _version: &str) -> bool {
    false
}

#[cfg(windows)]
mod win_registry {
    use std::path::Path;
    use std::ptr::null_mut;

    use windows_sys::Win32::Foundation::{ERROR_SUCCESS, WIN32_ERROR};
    use windows_sys::Win32::System::Registry::{
        HKEY, HKEY_CURRENT_USER, KEY_QUERY_VALUE, KEY_SET_VALUE, REG_EXPAND_SZ, REG_SZ,
        REG_VALUE_TYPE, RegCloseKey, RegOpenKeyExW, RegQueryValueExW, RegSetValueExW,
    };

    use super::paths_match;

    const MAX_REG_STRING_BYTES: u32 = 64 * 1024;

    struct RegKey(HKEY);

    impl Drop for RegKey {
        fn drop(&mut self) {
            if !self.0.is_null() {
                // SAFETY: `self.0` is an open registry key handle returned by `RegOpenKeyExW`.
                unsafe {
                    RegCloseKey(self.0);
                }
            }
        }
    }

    pub(super) fn encode_wide_nul(value: &str) -> Vec<u16> {
        value.encode_utf16().chain(std::iter::once(0)).collect()
    }

    fn open_hkcu_rw(subkey: &str) -> Option<RegKey> {
        let subkey_w = encode_wide_nul(subkey);
        let mut handle: HKEY = null_mut();
        // SAFETY: `subkey_w` is NUL-terminated UTF-16 and `handle` is valid out-storage.
        let status: WIN32_ERROR = unsafe {
            RegOpenKeyExW(
                HKEY_CURRENT_USER,
                subkey_w.as_ptr(),
                0,
                KEY_QUERY_VALUE | KEY_SET_VALUE,
                &mut handle,
            )
        };
        if status == ERROR_SUCCESS && !handle.is_null() {
            Some(RegKey(handle))
        } else {
            None
        }
    }

    fn read_reg_string(key: HKEY, name: &str) -> Option<String> {
        let name_w = encode_wide_nul(name);
        let mut value_type: REG_VALUE_TYPE = 0;
        let mut byte_len: u32 = 0;
        // SAFETY: Querying size only with a NULL data buffer.
        let status = unsafe {
            RegQueryValueExW(
                key,
                name_w.as_ptr(),
                null_mut(),
                &mut value_type,
                null_mut(),
                &mut byte_len,
            )
        };
        if status != ERROR_SUCCESS
            || (value_type != REG_SZ && value_type != REG_EXPAND_SZ)
            || byte_len == 0
            || byte_len > MAX_REG_STRING_BYTES
        {
            return None;
        }

        let u16_cap = (byte_len as usize).div_ceil(2);
        let mut buf = vec![0u16; u16_cap];
        let mut read_len = u32::try_from(buf.len().checked_mul(2)?).ok()?;
        // SAFETY: `buf` is writable for `read_len` bytes.
        let status = unsafe {
            RegQueryValueExW(
                key,
                name_w.as_ptr(),
                null_mut(),
                &mut value_type,
                buf.as_mut_ptr().cast::<u8>(),
                &mut read_len,
            )
        };
        if status != ERROR_SUCCESS || (value_type != REG_SZ && value_type != REG_EXPAND_SZ) {
            return None;
        }

        let unit_len = ((read_len as usize) / 2).min(buf.len());
        let trimmed = match buf[..unit_len].iter().position(|&c| c == 0) {
            Some(nul) => &buf[..nul],
            None => &buf[..unit_len],
        };
        String::from_utf16(trimmed).ok()
    }

    pub(super) fn write_reg_sz(key: HKEY, name: &str, value: &str) -> bool {
        let name_w = encode_wide_nul(name);
        let value_w = encode_wide_nul(value);
        let Some(byte_len) = value_w
            .len()
            .checked_mul(2)
            .and_then(|n| u32::try_from(n).ok())
        else {
            return false;
        };
        // SAFETY: Both `name_w` and `value_w` are NUL-terminated UTF-16 slices.
        let status = unsafe {
            RegSetValueExW(
                key,
                name_w.as_ptr(),
                0,
                REG_SZ,
                value_w.as_ptr().cast::<u8>(),
                byte_len,
            )
        };
        status == ERROR_SUCCESS
    }

    pub(super) fn sync_display_version_at(subkey: &str, exe_dir: &Path, version: &str) -> bool {
        let Some(key) = open_hkcu_rw(subkey) else {
            return false;
        };
        let Some(install_location) = read_reg_string(key.0, "InstallLocation") else {
            return false;
        };
        if !paths_match(&install_location, exe_dir) {
            return false;
        }
        if read_reg_string(key.0, "DisplayVersion").as_deref() == Some(version) {
            return false;
        }
        write_reg_sz(key.0, "DisplayVersion", version)
    }

    #[cfg(test)]
    pub(super) fn read_hkcu_string(subkey: &str, name: &str) -> Option<String> {
        let key = open_hkcu_rw(subkey)?;
        read_reg_string(key.0, name)
    }
}

#[cfg(test)]
mod tests {
    use std::path::PathBuf;

    use super::*;

    #[test]
    fn paths_match_normalizes_case_slashes_quotes_and_prefixes() {
        let exe_dir = PathBuf::from(r"C:\Users\Alice\AppData\Local\Programs\NTV");
        assert!(paths_match(
            r"C:\Users\Alice\AppData\Local\Programs\NTV\",
            &exe_dir
        ));
        assert!(paths_match(
            r"c:/users/alice/appdata/local/programs/ntv/",
            &exe_dir
        ));
        assert!(paths_match(
            r#""C:\Users\Alice\AppData\Local\Programs\NTV\""#,
            &exe_dir
        ));
        assert!(paths_match(
            r"\\?\C:\Users\Alice\AppData\Local\Programs\NTV\",
            &exe_dir
        ));
        assert!(paths_match(
            r"C:\Users\Alice\AppData\Local\Programs\NTV",
            &PathBuf::from(r"\\?\C:\Users\Alice\AppData\Local\Programs\NTV")
        ));
        assert!(paths_match(
            r"\\?\UNC\server\share\NTV\",
            &PathBuf::from(r"\\SERVER\Share\ntv")
        ));
        // Multibyte UTF-8 paths (byte index 8 mid-character) must never panic when checking prefixes.
        assert!(paths_match(
            r"中文路径\NTV\",
            &PathBuf::from(r"中文路径/ntv")
        ));
        assert!(paths_match(
            r"C:\Users\测试用户\AppData\Local\Programs\NTV\",
            &PathBuf::from(r"c:\users\测试用户\appdata\local\programs\ntv")
        ));
    }

    #[test]
    fn paths_match_rejects_mismatched_and_empty_paths() {
        let exe_dir = PathBuf::from(r"D:\Portable\NTV");
        assert!(!paths_match(
            r"C:\Users\Alice\AppData\Local\Programs\NTV\",
            &exe_dir
        ));
        assert!(!paths_match("", &exe_dir));
        assert!(!paths_match("   ", &exe_dir));
        assert!(!paths_match(r"C:\NTV", &PathBuf::from("")));
    }

    #[test]
    fn validates_app_id_and_version() {
        assert_eq!(validate_app_id("com.ntv.app"), Some("com.ntv.app"));
        assert_eq!(validate_app_id(" com.ntv.app "), Some("com.ntv.app"));
        assert_eq!(validate_app_id(""), None);
        assert_eq!(validate_app_id(r"com.ntv\evil"), None);
        assert_eq!(validate_app_id("com.ntv/evil"), None);
        assert_eq!(validate_app_id("com.ntv\0app"), None);

        assert_eq!(validate_version("1.2.3"), Some("1.2.3"));
        assert_eq!(validate_version(" 1.2.3-rc.1 "), Some("1.2.3-rc.1"));
        assert_eq!(validate_version(""), None);
        assert_eq!(validate_version("1.2.3\n"), None);
    }

    #[test]
    fn desktop_install_module_is_registered() {
        let reg = crate::registry();
        let module = reg
            .module_specs()
            .into_iter()
            .find(|m| m.name == "DesktopInstall")
            .expect("DesktopInstall must be registered");
        assert!(
            module
                .functions
                .iter()
                .any(|f| f.name == "syncDisplayVersion" && !f.promises()),
            "syncDisplayVersion must be exported synchronously"
        );
    }

    #[cfg(windows)]
    mod win_tests {
        use std::path::PathBuf;
        use std::ptr::null_mut;
        use std::sync::atomic::{AtomicU64, Ordering};

        use windows_sys::Win32::Foundation::ERROR_SUCCESS;
        use windows_sys::Win32::System::Registry::{
            HKEY, HKEY_CURRENT_USER, KEY_WRITE, REG_OPTION_NON_VOLATILE, RegCloseKey,
            RegCreateKeyExW, RegDeleteTreeW,
        };

        use super::super::win_registry::{
            encode_wide_nul, read_hkcu_string, sync_display_version_at, write_reg_sz,
        };

        static SEQ: AtomicU64 = AtomicU64::new(0);

        struct ScratchRegKey {
            subkey: String,
        }

        impl ScratchRegKey {
            fn create(install_location: Option<&str>, display_version: Option<&str>) -> Self {
                let id = SEQ.fetch_add(1, Ordering::Relaxed);
                let subkey = format!(r"Software\NTV-Test-ARP-{}-{id}", std::process::id());
                let subkey_w = encode_wide_nul(&subkey);
                let mut hkey: HKEY = null_mut();
                // SAFETY: Creating an isolated scratch key under HKCU\Software for this test.
                let status = unsafe {
                    RegCreateKeyExW(
                        HKEY_CURRENT_USER,
                        subkey_w.as_ptr(),
                        0,
                        null_mut(),
                        REG_OPTION_NON_VOLATILE,
                        KEY_WRITE,
                        null_mut(),
                        &mut hkey,
                        null_mut(),
                    )
                };
                assert_eq!(status, ERROR_SUCCESS);
                if let Some(loc) = install_location {
                    assert!(write_reg_sz(hkey, "InstallLocation", loc));
                }
                if let Some(ver) = display_version {
                    assert!(write_reg_sz(hkey, "DisplayVersion", ver));
                }
                // SAFETY: `hkey` was returned by `RegCreateKeyExW`.
                unsafe {
                    RegCloseKey(hkey);
                }
                Self { subkey }
            }
        }

        impl Drop for ScratchRegKey {
            fn drop(&mut self) {
                let subkey_w = encode_wide_nul(&self.subkey);
                // SAFETY: Cleaning up the test's own scratch key under HKCU\Software.
                unsafe {
                    RegDeleteTreeW(HKEY_CURRENT_USER, subkey_w.as_ptr());
                }
            }
        }

        #[test]
        fn updates_display_version_when_install_location_matches() {
            let key = ScratchRegKey::create(
                Some(r"C:\Users\Test\AppData\Local\Programs\NTV\"),
                Some("1.1.0"),
            );
            let exe_dir = PathBuf::from(r"c:\users\test\appdata\local\programs\ntv");

            assert!(sync_display_version_at(&key.subkey, &exe_dir, "1.2.0"));
            assert_eq!(
                read_hkcu_string(&key.subkey, "DisplayVersion").as_deref(),
                Some("1.2.0")
            );
            // Calling again with the same version is a no-op returning false.
            assert!(!sync_display_version_at(&key.subkey, &exe_dir, "1.2.0"));
        }

        #[test]
        fn skips_when_install_location_differs_or_key_missing() {
            let key = ScratchRegKey::create(
                Some(r"C:\Users\Test\AppData\Local\Programs\NTV\"),
                Some("1.1.0"),
            );
            let portable_dir = PathBuf::from(r"D:\Portable\NTV");

            assert!(!sync_display_version_at(
                &key.subkey,
                &portable_dir,
                "1.2.0"
            ));
            assert_eq!(
                read_hkcu_string(&key.subkey, "DisplayVersion").as_deref(),
                Some("1.1.0")
            );

            let missing = format!(r"Software\NTV-Test-ARP-Missing-{}", std::process::id());
            assert!(!sync_display_version_at(&missing, &portable_dir, "1.2.0"));
        }
    }
}
