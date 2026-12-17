//! Pure playback configuration and property calculation helpers for the `libmpv` backend.
//!
//! Keeps option mapping (`decoderMode`, `resizeMode`, `subtitleStyle`, `subtitleInset`, `quality`,
//! `trackPrefs`, `audioNightMode`, `rate`, audio/subtitle delays) deterministic and testable on the
//! host without an Android runtime.

use std::collections::{BTreeMap, HashSet};

use serde::Deserialize;

use crate::media::{MediaSubtitle, MediaSubtitleFormat};

/// Default Android `hwdec` chain: zero-copy `mediacodec` via Android NDK `AImageReader` +
/// `AHardwareBuffer` EGL interop first, frame-copy `mediacodec-copy` fallback, and automatic
/// FFmpeg/`dav1d` CPU software decode via `vd-lavc-software-fallback=yes`.
#[cfg_attr(not(target_os = "android"), allow(dead_code))]
pub(crate) const ANDROID_AUTO_HWDEC: &str = "mediacodec,mediacodec-copy";

/// Default Windows `hwdec` chain: safe hardware acceleration (`d3d11va` zero-copy, `d3d11va-copy` /
/// `dxva2` fallback) with automatic FFmpeg/`dav1d` CPU software fallback.
#[cfg_attr(not(target_os = "windows"), allow(dead_code))]
pub(crate) const WINDOWS_AUTO_HWDEC: &str = "auto-safe";

/// Video decoding mode matching `store/player-prefs.ts`.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Default)]
pub(crate) enum DecoderMode {
    /// Platform hardware decoding with automatic fallback to FFmpeg/`dav1d` CPU software decode.
    #[default]
    Auto,
    /// Pure CPU FFmpeg/`dav1d` software decode (`hwdec=no`).
    Software,
}

impl DecoderMode {
    pub(crate) fn parse(raw: &str) -> Self {
        if raw.trim().eq_ignore_ascii_case("software") {
            Self::Software
        } else {
            Self::Auto
        }
    }

    /// Resolves the `libmpv` `hwdec` property value for this mode given the host's auto chain.
    pub(crate) fn mpv_hwdec_for(self, auto_hwdec: &'static str) -> &'static str {
        match self {
            Self::Auto => auto_hwdec,
            Self::Software => "no",
        }
    }
}

/// Aspect / scaling mode matching `store/player-prefs.ts`.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Default)]
pub(crate) enum ResizeMode {
    #[default]
    Fit,
    Fill,
    Aspect16x9,
    Aspect4x3,
}

impl ResizeMode {
    pub(crate) fn parse(raw: &str) -> Self {
        match raw.trim() {
            "fill" => Self::Fill,
            "16:9" => Self::Aspect16x9,
            "4:3" => Self::Aspect4x3,
            _ => Self::Fit,
        }
    }

    /// Returns `(panscan, video-aspect-override)` for `libmpv`.
    pub(crate) fn mpv_properties(self) -> (f64, &'static str) {
        match self {
            Self::Fit => (0.0, "-1"),
            Self::Fill => (1.0, "-1"),
            Self::Aspect16x9 => (0.0, "16:9"),
            Self::Aspect4x3 => (0.0, "4:3"),
        }
    }
}

/// Quality preference matching `store/player-prefs.ts` (`"auto"`, `"highest"`, or a target height in pixels).
#[derive(Debug, Clone, Copy, PartialEq, Eq, Default)]
pub(crate) enum QualityPref {
    #[default]
    Auto,
    Highest,
    MaxHeight(i64),
}

impl QualityPref {
    pub(crate) fn parse(raw: &str) -> Self {
        let trimmed = raw.trim();
        if trimmed.eq_ignore_ascii_case("highest") {
            return Self::Highest;
        }
        if let Ok(h) = trimmed.parse::<i64>()
            && h > 0
        {
            return Self::MaxHeight(h);
        }
        Self::Auto
    }
}

/// FFmpeg `dynaudnorm` audio filter string applied to `libmpv`'s `af` property in night mode.
///
/// Uses a 150ms frame (`f=150`), 15-frame Gaussian smoothing window (`g=15`), -0.9 dBFS peak ceiling
/// (`p=0.90`, avoiding clipping on Android `audiotrack`/`opensles`), and max +20 dB gain (`m=10`).
pub(crate) const NIGHT_MODE_AUDIO_FILTER: &str = "lavfi=[dynaudnorm=f=150:g=15:p=0.90:m=10]";

/// Returns the `libmpv` `af` property value for the given audio night mode state.
pub(crate) fn audio_night_mode_af(enabled: bool) -> &'static str {
    if enabled { NIGHT_MODE_AUDIO_FILTER } else { "" }
}

/// Returns the effective `libmpv` `af` property value, bypassing software `dynaudnorm` whenever
/// IEC 61937 bitstream passthrough (`audio-spdif`) is active so software audio filters never break passthrough.
pub(crate) fn effective_audio_night_mode_af(night_mode: bool, spdif: &str) -> &'static str {
    if !spdif.trim().is_empty() {
        ""
    } else {
        audio_night_mode_af(night_mode)
    }
}

/// Audio passthrough (IEC 61937 / HDMI bitstream) mode matching `store/player-prefs.ts`.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Default)]
pub(crate) enum AudioPassthroughMode {
    /// Always decode audio to PCM.
    #[default]
    Off,
    /// Pass through formats supported by the connected output sink (Android probed / Windows WASAPI negotiated).
    Auto,
    /// Pass through only the user-selected codec list.
    Custom,
}

impl AudioPassthroughMode {
    pub(crate) fn parse(raw: &str) -> Self {
        match raw.trim().to_ascii_lowercase().as_str() {
            "auto" => Self::Auto,
            "custom" => Self::Custom,
            _ => Self::Off,
        }
    }
}

/// Bitstream passthrough audio codec matching `store/player-prefs.ts` and libmpv `audio-spdif` tokens.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash)]
pub(crate) enum AudioPassthroughCodec {
    Ac3,
    Eac3,
    Dts,
    DtsHd,
    TrueHd,
}

/// Canonical order for deduplicating, serializing, and displaying passthrough codecs.
pub(crate) const ALL_PASSTHROUGH_CODECS: [AudioPassthroughCodec; 5] = [
    AudioPassthroughCodec::Ac3,
    AudioPassthroughCodec::Eac3,
    AudioPassthroughCodec::Dts,
    AudioPassthroughCodec::DtsHd,
    AudioPassthroughCodec::TrueHd,
];

impl AudioPassthroughCodec {
    pub(crate) fn parse(raw: &str) -> Option<Self> {
        match raw.trim().to_ascii_lowercase().as_str() {
            "ac3" | "ac-3" => Some(Self::Ac3),
            "eac3" | "e-ac3" | "e-ac-3" => Some(Self::Eac3),
            "dts" => Some(Self::Dts),
            "dts-hd" | "dtshd" => Some(Self::DtsHd),
            "truehd" => Some(Self::TrueHd),
            _ => None,
        }
    }

    /// Returns the exact libmpv `audio-spdif` token for this codec.
    pub(crate) fn mpv_token(self) -> &'static str {
        match self {
            Self::Ac3 => "ac3",
            Self::Eac3 => "eac3",
            Self::Dts => "dts",
            Self::DtsHd => "dts-hd",
            Self::TrueHd => "truehd",
        }
    }

    /// Returns the conventional human-readable codec name for `StreamInfo.audioPassthroughCapabilities`.
    pub(crate) fn display_name(self) -> &'static str {
        match self {
            Self::Ac3 => "AC-3",
            Self::Eac3 => "E-AC-3",
            Self::Dts => "DTS",
            Self::DtsHd => "DTS-HD",
            Self::TrueHd => "TrueHD",
        }
    }
}

/// Deduplicates and orders codecs according to [`ALL_PASSTHROUGH_CODECS`].
pub(crate) fn normalize_passthrough_codecs(
    codecs: impl IntoIterator<Item = AudioPassthroughCodec>,
) -> Vec<AudioPassthroughCodec> {
    let set: HashSet<AudioPassthroughCodec> = codecs.into_iter().collect();
    ALL_PASSTHROUGH_CODECS
        .iter()
        .copied()
        .filter(|codec| set.contains(codec))
        .collect()
}

/// Parses a JSON array of passthrough codec tokens pushed by the Android HDMI capability probe.
#[cfg_attr(not(target_os = "android"), allow(dead_code))]
pub(crate) fn parse_passthrough_codec_list_json(json: &str) -> Vec<AudioPassthroughCodec> {
    let raw: Vec<String> = serde_json::from_str(json).unwrap_or_default();
    normalize_passthrough_codecs(raw.iter().filter_map(|s| AudioPassthroughCodec::parse(s)))
}

/// User audio passthrough preference matching `VideoPlayerProps["audioPassthrough"]`.
#[derive(Debug, Clone, PartialEq, Eq)]
pub(crate) struct AudioPassthroughPref {
    pub(crate) mode: AudioPassthroughMode,
    pub(crate) codecs: Vec<AudioPassthroughCodec>,
}

impl Default for AudioPassthroughPref {
    fn default() -> Self {
        Self {
            mode: AudioPassthroughMode::Off,
            codecs: ALL_PASSTHROUGH_CODECS.to_vec(),
        }
    }
}

impl AudioPassthroughPref {
    pub(crate) fn parse_json(json: &str) -> Self {
        #[derive(Deserialize)]
        struct Raw {
            #[serde(default)]
            mode: String,
            #[serde(default)]
            codecs: Option<Vec<String>>,
        }
        serde_json::from_str::<Raw>(json)
            .map(|r| Self {
                mode: AudioPassthroughMode::parse(&r.mode),
                codecs: match r.codecs {
                    Some(list) => normalize_passthrough_codecs(
                        list.iter().filter_map(|s| AudioPassthroughCodec::parse(s)),
                    ),
                    None => ALL_PASSTHROUGH_CODECS.to_vec(),
                },
            })
            .unwrap_or_default()
    }
}

/// Host-side HDMI/digital passthrough capability model.
#[derive(Debug, Clone, PartialEq, Eq)]
pub(crate) enum HostPassthroughSupport {
    /// Host explicitly probes connected HDMI/ARC/eARC/digital sink encodings (Android `AudioManager`).
    #[cfg_attr(not(target_os = "android"), allow(dead_code))]
    Probed(Vec<AudioPassthroughCodec>),
    /// Host delegates bitstream negotiation directly to libmpv's audio output driver (Windows WASAPI).
    #[cfg_attr(target_os = "android", allow(dead_code))]
    NegotiatedByAo,
}

impl HostPassthroughSupport {
    /// Display names of host-probed passthrough codecs for `StreamInfo.audioPassthroughCapabilities`.
    pub(crate) fn display_capabilities(&self) -> Vec<String> {
        match self {
            Self::Probed(codecs) => normalize_passthrough_codecs(codecs.iter().copied())
                .into_iter()
                .map(|c| c.display_name().to_owned())
                .collect(),
            Self::NegotiatedByAo => Vec::new(),
        }
    }
}

fn join_passthrough_codecs(codecs: &[AudioPassthroughCodec]) -> String {
    normalize_passthrough_codecs(codecs.iter().copied())
        .into_iter()
        .map(AudioPassthroughCodec::mpv_token)
        .collect::<Vec<_>>()
        .join(",")
}

/// Resolves the effective `libmpv` `audio-spdif` string from user preference, host capabilities, and playback rate.
///
/// Automatically falls back to PCM (`""`) whenever playback speed deviates from 1.0× so speed changes never go silent.
pub(crate) fn resolve_audio_spdif(
    pref: &AudioPassthroughPref,
    host_support: &HostPassthroughSupport,
    rate: f64,
) -> String {
    if !rate.is_finite() || (rate - 1.0).abs() > 0.001 {
        return String::new();
    }
    match pref.mode {
        AudioPassthroughMode::Off => String::new(),
        AudioPassthroughMode::Auto => match host_support {
            HostPassthroughSupport::Probed(codecs) => join_passthrough_codecs(codecs),
            HostPassthroughSupport::NegotiatedByAo => {
                join_passthrough_codecs(&ALL_PASSTHROUGH_CODECS)
            }
        },
        AudioPassthroughMode::Custom => join_passthrough_codecs(&pref.codecs),
    }
}

/// Preferred default audio track language matching `store/player-prefs.ts`.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Default)]
pub(crate) enum AudioLangPref {
    #[default]
    Auto,
    Zh,
    En,
    Ja,
    Ko,
    Original,
}

impl AudioLangPref {
    pub(crate) fn parse(raw: &str) -> Self {
        match raw.trim().to_ascii_lowercase().as_str() {
            "zh" => Self::Zh,
            "en" => Self::En,
            "ja" => Self::Ja,
            "ko" => Self::Ko,
            "original" => Self::Original,
            _ => Self::Auto,
        }
    }
}

/// Preferred default primary subtitle language matching `store/player-prefs.ts`.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Default)]
pub(crate) enum SubtitleLangPref {
    #[default]
    Auto,
    Off,
    ZhHans,
    ZhHant,
    Zh,
    En,
    Ja,
    Ko,
}

impl SubtitleLangPref {
    pub(crate) fn parse(raw: &str) -> Self {
        match raw.trim().to_ascii_lowercase().replace('_', "-").as_str() {
            "off" => Self::Off,
            "zh-hans" => Self::ZhHans,
            "zh-hant" => Self::ZhHant,
            "zh" => Self::Zh,
            "en" => Self::En,
            "ja" => Self::Ja,
            "ko" => Self::Ko,
            _ => Self::Auto,
        }
    }
}

/// Preferred default secondary subtitle language matching `store/player-prefs.ts`.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Default)]
pub(crate) enum SecondarySubtitleLangPref {
    #[default]
    Off,
    En,
    ZhHans,
    ZhHant,
    Zh,
    Ja,
    Ko,
}

impl SecondarySubtitleLangPref {
    pub(crate) fn parse(raw: &str) -> Self {
        match raw.trim().to_ascii_lowercase().replace('_', "-").as_str() {
            "en" => Self::En,
            "zh-hans" => Self::ZhHans,
            "zh-hant" => Self::ZhHant,
            "zh" => Self::Zh,
            "ja" => Self::Ja,
            "ko" => Self::Ko,
            _ => Self::Off,
        }
    }
}

/// Track language auto-selection preferences matching `VideoPlayerProps["trackPrefs"]`.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Default)]
pub(crate) struct TrackPrefs {
    pub(crate) audio_lang: AudioLangPref,
    pub(crate) subtitle_lang: SubtitleLangPref,
    pub(crate) secondary_subtitle_lang: SecondarySubtitleLangPref,
}

impl TrackPrefs {
    pub(crate) fn parse_json(json: &str) -> Self {
        #[derive(Deserialize, Default)]
        #[serde(rename_all = "camelCase")]
        struct Raw {
            #[serde(default)]
            audio_lang: String,
            #[serde(default)]
            subtitle_lang: String,
            #[serde(default)]
            secondary_subtitle_lang: String,
        }
        serde_json::from_str::<Raw>(json)
            .map(|r| Self {
                audio_lang: AudioLangPref::parse(&r.audio_lang),
                subtitle_lang: SubtitleLangPref::parse(&r.subtitle_lang),
                secondary_subtitle_lang: SecondarySubtitleLangPref::parse(
                    &r.secondary_subtitle_lang,
                ),
            })
            .unwrap_or_default()
    }
}

/// Text subtitle appearance matching `VideoPlayerProps["subtitleStyle"]`.
#[derive(Debug, Clone, Copy, PartialEq, Deserialize)]
pub(crate) struct SubtitleStyle {
    #[serde(default = "default_scale")]
    pub(crate) scale: f64,
    #[serde(default)]
    pub(crate) box_bg: bool,
}

fn default_scale() -> f64 {
    1.0
}

impl Default for SubtitleStyle {
    fn default() -> Self {
        Self {
            scale: 1.0,
            box_bg: false,
        }
    }
}

impl SubtitleStyle {
    pub(crate) fn parse_json(json: &str) -> Self {
        #[derive(Deserialize)]
        struct Raw {
            #[serde(default = "default_scale")]
            scale: f64,
            #[serde(default, rename = "box")]
            box_bg: bool,
        }
        serde_json::from_str::<Raw>(json)
            .map(|r| Self {
                scale: if r.scale.is_finite() {
                    r.scale.clamp(0.5, 2.0)
                } else {
                    1.0
                },
                box_bg: r.box_bg,
            })
            .unwrap_or_default()
    }
}

/// Clamps playback speed to `[0.25, 4.0]`.
pub(crate) fn clamp_rate(rate: f64) -> f64 {
    if rate.is_finite() {
        rate.clamp(0.25, 4.0)
    } else {
        1.0
    }
}

/// Clamps audio or subtitle delay (seconds) to `[-10.0, 10.0]`.
pub(crate) fn clamp_delay(seconds: f64) -> f64 {
    if seconds.is_finite() {
        seconds.clamp(-10.0, 10.0)
    } else {
        0.0
    }
}

/// Converts a bottom avoidance inset (px) relative to the player view height (px) into `libmpv`'s `sub-margin-y`
/// (which is expressed on a 720p virtual canvas, with a 22-unit floor when controls are hidden).
pub(crate) fn subtitle_margin_y(inset_px: f64, view_height_px: i32) -> i64 {
    const BASE_MARGIN: f64 = 22.0;
    const MAX_MARGIN: f64 = 320.0;
    if !inset_px.is_finite() || inset_px <= 0.0 || view_height_px <= 0 {
        return BASE_MARGIN as i64;
    }
    let extra = (inset_px / f64::from(view_height_px)) * 720.0;
    (BASE_MARGIN + extra).round().clamp(BASE_MARGIN, MAX_MARGIN) as i64
}

/// External subtitle sidecar registered for the current episode, loaded lazily on selection.
#[derive(Debug, Clone, PartialEq, Eq)]
pub(crate) struct ExternalSub {
    pub(crate) index: usize,
    pub(crate) url: String,
    pub(crate) name: Option<String>,
    pub(crate) language: Option<String>,
    pub(crate) format: MediaSubtitleFormat,
    /// Subtitle-specific HTTP headers; empty unless provided on the subtitle entry.
    pub(crate) headers: BTreeMap<String, String>,
    /// When true, never inherit the video's HTTP headers when fetching this subtitle.
    pub(crate) isolate_headers: bool,
    /// `libmpv` `sid` assigned once loaded via `sub-add`, or `None` while still lazy.
    pub(crate) mpv_sid: Option<i64>,
}

impl ExternalSub {
    pub(crate) fn from_media(subtitles: &[MediaSubtitle]) -> Vec<Self> {
        let mut out = Vec::with_capacity(subtitles.len());
        append_external_subtitles(&mut out, subtitles);
        out
    }

    /// Whether this external subtitle is text-capable (eligible for mpv's `secondary-sid`).
    ///
    /// Bitmap sidecars (`.sup`, `.idx`, `.sub`) are rejected both by explicit `format` and by
    /// URL path extension when `format == Auto`.
    pub(crate) fn supports_secondary_by_metadata(&self) -> bool {
        if matches!(
            self.format,
            MediaSubtitleFormat::Sup | MediaSubtitleFormat::Idx | MediaSubtitleFormat::Sub
        ) {
            return false;
        }
        if self.format == MediaSubtitleFormat::Auto && has_bitmap_subtitle_extension(&self.url) {
            return false;
        }
        true
    }
}

fn has_bitmap_subtitle_extension(url: &str) -> bool {
    let path = url.split(['?', '#']).next().unwrap_or("");
    let file = path.rsplit('/').next().unwrap_or("");
    let stripped = if file.len() > 3
        && file
            .get(file.len() - 3..)
            .is_some_and(|tail| tail.eq_ignore_ascii_case(".gz"))
    {
        &file[..file.len() - 3]
    } else {
        file
    };
    let Some((stem, ext)) = stripped.rsplit_once('.') else {
        return false;
    };
    if stem.is_empty() {
        return false;
    }
    ext.eq_ignore_ascii_case("sup")
        || ext.eq_ignore_ascii_case("idx")
        || ext.eq_ignore_ascii_case("sub")
}

/// Appends new external subtitles to `existing`, deduplicating by trimmed URL (existing entries win).
///
/// Returns the number of newly added subtitles.
pub(crate) fn append_external_subtitles(
    existing: &mut Vec<ExternalSub>,
    incoming: &[MediaSubtitle],
) -> usize {
    let mut seen: HashSet<String> = existing.iter().map(|s| s.url.clone()).collect();
    let mut added = 0;
    for sub in incoming {
        let url = sub.url.trim();
        if url.is_empty() || !seen.insert(url.to_owned()) {
            continue;
        }
        let headers = sub.headers.clone().unwrap_or_default();
        let isolate_headers = sub.isolate_headers.unwrap_or(false) || !headers.is_empty();
        let index = existing.len();
        existing.push(ExternalSub {
            index,
            url: url.to_owned(),
            name: sub
                .name
                .as_deref()
                .map(str::trim)
                .filter(|s| !s.is_empty())
                .map(str::to_owned),
            language: sub
                .language
                .as_deref()
                .map(str::trim)
                .filter(|s| !s.is_empty())
                .map(str::to_owned),
            format: sub.format,
            headers,
            isolate_headers,
            mpv_sid: None,
        });
        added += 1;
    }
    added
}

/// Sanitized header fields applied to `libmpv` for direct-protocol streams (`rtmp://`, `rtsp://`, `ftp://`, `direct`).
#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub(crate) struct DirectHeaders {
    pub(crate) user_agent: String,
    pub(crate) referrer: String,
    pub(crate) http_fields: Vec<String>,
}

/// Splits a JSON map of HTTP request headers into `user-agent`, `referrer`, and `http-header-fields` entries,
/// stripping CR/LF characters to prevent header injection.
pub(crate) fn parse_direct_headers(headers_json: &str) -> DirectHeaders {
    let map: BTreeMap<String, String> = serde_json::from_str(headers_json).unwrap_or_default();
    let mut out = DirectHeaders::default();
    for (raw_k, raw_v) in map {
        let key = sanitize_header_part(&raw_k);
        let val = sanitize_header_part(&raw_v);
        if key.is_empty() || val.is_empty() {
            continue;
        }
        if key.eq_ignore_ascii_case("user-agent") {
            out.user_agent = val;
        } else if key.eq_ignore_ascii_case("referer") || key.eq_ignore_ascii_case("referrer") {
            out.referrer = val;
        } else {
            out.http_fields.push(format!("{key}: {val}"));
        }
    }
    out
}

fn sanitize_header_part(raw: &str) -> String {
    raw.chars()
        .filter(|&c| c != '\r' && c != '\n' && c != '\0')
        .collect::<String>()
        .trim()
        .to_owned()
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn decoder_mode_mapping() {
        assert_eq!(DecoderMode::parse("auto"), DecoderMode::Auto);
        assert_eq!(DecoderMode::parse(""), DecoderMode::Auto);
        assert_eq!(DecoderMode::parse("software"), DecoderMode::Software);
        assert_eq!(DecoderMode::parse("SOFTWARE"), DecoderMode::Software);
        assert_eq!(
            DecoderMode::Auto.mpv_hwdec_for(ANDROID_AUTO_HWDEC),
            "mediacodec,mediacodec-copy"
        );
        assert_eq!(
            DecoderMode::Auto.mpv_hwdec_for(WINDOWS_AUTO_HWDEC),
            "auto-safe"
        );
        assert_eq!(
            DecoderMode::Software.mpv_hwdec_for(ANDROID_AUTO_HWDEC),
            "no"
        );
        assert_eq!(
            DecoderMode::Software.mpv_hwdec_for(WINDOWS_AUTO_HWDEC),
            "no"
        );
    }

    #[test]
    fn resize_mode_mapping() {
        assert_eq!(ResizeMode::parse("fit").mpv_properties(), (0.0, "-1"));
        assert_eq!(ResizeMode::parse("fill").mpv_properties(), (1.0, "-1"));
        assert_eq!(ResizeMode::parse("16:9").mpv_properties(), (0.0, "16:9"));
        assert_eq!(ResizeMode::parse("4:3").mpv_properties(), (0.0, "4:3"));
    }

    #[test]
    fn quality_pref_parsing() {
        assert_eq!(QualityPref::parse("auto"), QualityPref::Auto);
        assert_eq!(QualityPref::parse("highest"), QualityPref::Highest);
        assert_eq!(QualityPref::parse("720"), QualityPref::MaxHeight(720));
        assert_eq!(QualityPref::parse("-10"), QualityPref::Auto);
        assert_eq!(QualityPref::parse("bogus"), QualityPref::Auto);
    }

    #[test]
    fn subtitle_style_and_margin() {
        let style = SubtitleStyle::parse_json(r#"{"scale":1.5,"box":true}"#);
        assert_eq!(style.scale, 1.5);
        assert!(style.box_bg);
        let clamped = SubtitleStyle::parse_json(r#"{"scale":9.0,"box":false}"#);
        assert_eq!(clamped.scale, 2.0);
        assert!(!clamped.box_bg);
        assert_eq!(subtitle_margin_y(0.0, 1080), 22);
        assert_eq!(subtitle_margin_y(168.0, 1080), 134);
    }

    #[test]
    fn append_external_subtitles_deduplicates_by_url_and_tracks_isolation() {
        let initial = vec![MediaSubtitle {
            url: "https://video.example/sub1.srt".to_owned(),
            name: Some("Original".to_owned()),
            language: Some("eng".to_owned()),
            format: MediaSubtitleFormat::Srt,
            headers: None,
            isolate_headers: None,
        }];
        let mut list = ExternalSub::from_media(&initial);
        assert_eq!(list.len(), 1);
        assert!(!list[0].isolate_headers);

        let mut custom = BTreeMap::new();
        custom.insert("X-Sub-Key".to_owned(), "secret".to_owned());
        let incoming = vec![
            // Duplicate of existing URL (with whitespace) must be skipped.
            MediaSubtitle {
                url: "  https://video.example/sub1.srt  ".to_owned(),
                name: Some("Duplicate".to_owned()),
                language: Some("eng".to_owned()),
                format: MediaSubtitleFormat::Auto,
                headers: None,
                isolate_headers: Some(true),
            },
            // New Stremio subtitle with explicit isolation.
            MediaSubtitle {
                url: "https://opensubtitles.example/sub2".to_owned(),
                name: Some("OpenSubtitles EN".to_owned()),
                language: Some("eng".to_owned()),
                format: MediaSubtitleFormat::Auto,
                headers: None,
                isolate_headers: Some(true),
            },
            // Duplicate within the same incoming batch must also be skipped.
            MediaSubtitle {
                url: "https://opensubtitles.example/sub2".to_owned(),
                name: Some("Duplicate Batch".to_owned()),
                language: Some("eng".to_owned()),
                format: MediaSubtitleFormat::Auto,
                headers: None,
                isolate_headers: Some(true),
            },
            // Subtitle supplying its own headers implies header isolation even without explicit flag.
            MediaSubtitle {
                url: "https://subdl.example/sub3.vtt".to_owned(),
                name: None,
                language: Some("pob".to_owned()),
                format: MediaSubtitleFormat::Vtt,
                headers: Some(custom),
                isolate_headers: None,
            },
            // Blank URL is ignored.
            MediaSubtitle {
                url: "   ".to_owned(),
                name: None,
                language: None,
                format: MediaSubtitleFormat::Auto,
                headers: None,
                isolate_headers: None,
            },
        ];

        let added = append_external_subtitles(&mut list, &incoming);
        assert_eq!(added, 2);
        assert_eq!(list.len(), 3);
        assert_eq!(list[0].index, 0);
        assert_eq!(list[0].name.as_deref(), Some("Original"));
        assert!(!list[0].isolate_headers);
        assert_eq!(list[1].index, 1);
        assert_eq!(list[1].url, "https://opensubtitles.example/sub2");
        assert!(list[1].isolate_headers);
        assert_eq!(list[2].index, 2);
        assert_eq!(list[2].url, "https://subdl.example/sub3.vtt");
        assert!(list[2].isolate_headers);
        assert_eq!(
            list[2].headers.get("X-Sub-Key").map(String::as_str),
            Some("secret")
        );

        // Re-appending the same batch adds zero new tracks.
        assert_eq!(append_external_subtitles(&mut list, &incoming), 0);
    }

    #[test]
    fn parse_direct_headers_splits_ua_referer_and_strips_crlf() {
        let parsed = parse_direct_headers(
            r#"{"User-Agent":"NTV/1.0\r\nEvil: 1","Referer":"https://origin.example/","Authorization":"Bearer tok","X-Custom":"a, b"}"#,
        );
        assert_eq!(parsed.user_agent, "NTV/1.0Evil: 1");
        assert_eq!(parsed.referrer, "https://origin.example/");
        assert_eq!(
            parsed.http_fields,
            vec!["Authorization: Bearer tok", "X-Custom: a, b"]
        );
    }

    #[test]
    fn audio_night_mode_af_returns_expected_filter_string() {
        assert_eq!(audio_night_mode_af(false), "");
        assert_eq!(
            audio_night_mode_af(true),
            "lavfi=[dynaudnorm=f=150:g=15:p=0.90:m=10]"
        );
        assert_eq!(
            effective_audio_night_mode_af(true, ""),
            NIGHT_MODE_AUDIO_FILTER
        );
        assert_eq!(effective_audio_night_mode_af(true, "ac3,eac3"), "");
        assert_eq!(effective_audio_night_mode_af(false, ""), "");
        assert_eq!(effective_audio_night_mode_af(false, "ac3"), "");
    }

    #[test]
    fn audio_passthrough_parsing_and_spdif_resolution() {
        // Default and malformed JSON fall back to Off with all canonical codecs.
        assert_eq!(
            AudioPassthroughPref::parse_json(""),
            AudioPassthroughPref::default()
        );
        assert_eq!(
            AudioPassthroughPref::parse_json("not-json"),
            AudioPassthroughPref::default()
        );

        // Shuffled/duplicate codecs normalize to canonical order; unknown tokens are dropped.
        let custom = AudioPassthroughPref::parse_json(
            r#"{"mode":"custom","codecs":["truehd","AC-3","dts","ac3","bogus","dts-hd"]}"#,
        );
        assert_eq!(custom.mode, AudioPassthroughMode::Custom);
        assert_eq!(
            custom.codecs,
            vec![
                AudioPassthroughCodec::Ac3,
                AudioPassthroughCodec::Dts,
                AudioPassthroughCodec::DtsHd,
                AudioPassthroughCodec::TrueHd,
            ]
        );

        // Explicit empty codec array stays empty (user unchecked all codecs in custom mode).
        let custom_empty = AudioPassthroughPref::parse_json(r#"{"mode":"custom","codecs":[]}"#);
        assert!(custom_empty.codecs.is_empty());

        let auto_pref = AudioPassthroughPref::parse_json(r#"{"mode":"auto"}"#);
        assert_eq!(auto_pref.mode, AudioPassthroughMode::Auto);
        assert_eq!(auto_pref.codecs, ALL_PASSTHROUGH_CODECS.to_vec());

        // Off mode always produces empty audio-spdif.
        assert_eq!(
            resolve_audio_spdif(
                &AudioPassthroughPref::default(),
                &HostPassthroughSupport::NegotiatedByAo,
                1.0
            ),
            ""
        );

        // Auto + Android probed empty (speaker/Bluetooth) produces empty audio-spdif.
        let probed_empty = HostPassthroughSupport::Probed(Vec::new());
        assert_eq!(resolve_audio_spdif(&auto_pref, &probed_empty, 1.0), "");

        // Auto + Android probed HDMI codecs joins them in canonical order.
        let probed_hdmi = HostPassthroughSupport::Probed(parse_passthrough_codec_list_json(
            r#"["dts","ac3","eac3","ac3","unknown"]"#,
        ));
        assert_eq!(
            resolve_audio_spdif(&auto_pref, &probed_hdmi, 1.0),
            "ac3,eac3,dts"
        );
        assert_eq!(
            probed_hdmi.display_capabilities(),
            vec!["AC-3", "E-AC-3", "DTS"]
        );

        // Auto + Windows WASAPI negotiated enables full canonical codec list.
        assert_eq!(
            resolve_audio_spdif(&auto_pref, &HostPassthroughSupport::NegotiatedByAo, 1.0),
            "ac3,eac3,dts,dts-hd,truehd"
        );
        assert!(
            HostPassthroughSupport::NegotiatedByAo
                .display_capabilities()
                .is_empty()
        );

        // Custom mode honors selected codecs regardless of probed list, and empty produces "".
        assert_eq!(
            resolve_audio_spdif(&custom, &probed_empty, 1.0),
            "ac3,dts,dts-hd,truehd"
        );
        assert_eq!(
            resolve_audio_spdif(&custom_empty, &HostPassthroughSupport::NegotiatedByAo, 1.0),
            ""
        );

        // Non-1.0x speed ALWAYS forces PCM fallback ("") so playback never goes silent.
        assert_eq!(resolve_audio_spdif(&auto_pref, &probed_hdmi, 1.25), "");
        assert_eq!(resolve_audio_spdif(&auto_pref, &probed_hdmi, 0.75), "");
        assert_eq!(
            resolve_audio_spdif(&custom, &HostPassthroughSupport::NegotiatedByAo, 2.0),
            ""
        );
        assert_eq!(resolve_audio_spdif(&auto_pref, &probed_hdmi, f64::NAN), "");
        // Within floating-point tolerance (<= 0.001) still allows passthrough.
        assert_eq!(
            resolve_audio_spdif(&auto_pref, &probed_hdmi, 1.0005),
            "ac3,eac3,dts"
        );
    }

    #[test]
    fn track_prefs_parsing_handles_valid_and_invalid_values() {
        let parsed = TrackPrefs::parse_json(
            r#"{"audioLang":"original","subtitleLang":"zh-Hans","secondarySubtitleLang":"en"}"#,
        );
        assert_eq!(parsed.audio_lang, AudioLangPref::Original);
        assert_eq!(parsed.subtitle_lang, SubtitleLangPref::ZhHans);
        assert_eq!(
            parsed.secondary_subtitle_lang,
            SecondarySubtitleLangPref::En
        );

        let hant = TrackPrefs::parse_json(
            r#"{"audioLang":"JA","subtitleLang":"zh_HANT","secondarySubtitleLang":"zh-Hans"}"#,
        );
        assert_eq!(hant.audio_lang, AudioLangPref::Ja);
        assert_eq!(hant.subtitle_lang, SubtitleLangPref::ZhHant);
        assert_eq!(
            hant.secondary_subtitle_lang,
            SecondarySubtitleLangPref::ZhHans
        );

        let fallback = TrackPrefs::parse_json(
            r#"{"audioLang":"klingon","subtitleLang":"bogus","secondarySubtitleLang":"auto"}"#,
        );
        assert_eq!(fallback, TrackPrefs::default());
        assert_eq!(TrackPrefs::parse_json(""), TrackPrefs::default());
        assert_eq!(TrackPrefs::parse_json("not-json"), TrackPrefs::default());
    }

    #[test]
    fn external_sub_secondary_support_rejects_bitmap_formats_and_extensions() {
        let subs = ExternalSub::from_media(&[
            MediaSubtitle {
                url: "https://a.example/movie.srt".to_owned(),
                name: None,
                language: Some("en".to_owned()),
                format: MediaSubtitleFormat::Srt,
                headers: None,
                isolate_headers: None,
            },
            MediaSubtitle {
                url: "https://a.example/movie.sup".to_owned(),
                name: None,
                language: Some("en".to_owned()),
                format: MediaSubtitleFormat::Sup,
                headers: None,
                isolate_headers: None,
            },
            MediaSubtitle {
                url: "https://a.example/movie.idx?token=1".to_owned(),
                name: None,
                language: Some("en".to_owned()),
                format: MediaSubtitleFormat::Auto,
                headers: None,
                isolate_headers: None,
            },
            MediaSubtitle {
                url: "https://a.example/movie.SUB.gz#part".to_owned(),
                name: None,
                language: Some("en".to_owned()),
                format: MediaSubtitleFormat::Auto,
                headers: None,
                isolate_headers: None,
            },
            MediaSubtitle {
                url: "https://a.example/download/123".to_owned(),
                name: None,
                language: Some("zh".to_owned()),
                format: MediaSubtitleFormat::Auto,
                headers: None,
                isolate_headers: None,
            },
        ]);
        assert!(subs[0].supports_secondary_by_metadata());
        assert!(!subs[1].supports_secondary_by_metadata());
        assert!(!subs[2].supports_secondary_by_metadata());
        assert!(!subs[3].supports_secondary_by_metadata());
        assert!(subs[4].supports_secondary_by_metadata());
    }
}
