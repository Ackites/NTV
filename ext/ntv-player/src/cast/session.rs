//! One casting session: sets the URL (with optional proxied UTF-8 `.srt` subtitle metadata and automatic
//! strict-TV fallback), starts playback at the chosen speed, seeks to the start position once playing, and
//! polls the TV for progress, state, and speed every second; play, pause, seek, volume, speed, subtitle
//! switching, and stop arrive from TSX over a channel. Network calls to the TV block, so they never run
//! on the engine thread.

use std::{
    sync::{
        Arc, Mutex,
        mpsc::{Receiver, RecvTimeoutError},
    },
    time::{Duration, Instant},
};

use super::{
    CastState,
    device::Renderer,
    set_proxy_subtitle,
    soap::{self, Transport},
};
use crate::i18n::tr;

/// The interval between progress polls.
const POLL: Duration = Duration::from_secs(1);
/// The limit on waiting for the TV to start playing after the URL is set.
const START_TIMEOUT: Duration = Duration::from_secs(20);
/// A start position under this many seconds is not seeked to.
const MIN_START: f64 = 5.0;
/// This many failed state polls in a row mean the TV has dropped off.
const MAX_FAILURES: u32 = 5;
const SPEED_EPSILON: f64 = 1e-3;

/// The session's state (the snapshot TSX sees).
#[derive(Debug, Clone, PartialEq)]
pub(crate) struct Status {
    pub(crate) state: CastState,
    pub(crate) position: f64,
    pub(crate) duration: f64,
    /// 0 to 100; -1 when the TV does not support volume.
    pub(crate) volume: i32,
    /// Current playback speed multiplier (`1.0` by default).
    pub(crate) speed: f64,
    /// Supported playback speeds advertised by the TV (always includes `1.0`).
    pub(crate) supported_speeds: Vec<f64>,
    /// Active external subtitle index into `media.subtitles`, or `-1` when off.
    pub(crate) subtitle: i32,
    pub(crate) error: Option<String>,
}

impl Default for Status {
    fn default() -> Self {
        Self {
            state: CastState::Connecting,
            position: 0.0,
            duration: 0.0,
            volume: -1,
            speed: 1.0,
            supported_speeds: vec![1.0],
            subtitle: -1,
            error: None,
        }
    }
}

impl Status {
    pub(crate) fn initial(speed: f64, supported_speeds: Vec<f64>, subtitle: i32) -> Self {
        Self {
            speed,
            supported_speeds,
            subtitle,
            ..Self::default()
        }
    }
}

#[derive(Debug, Clone, Copy, PartialEq)]
pub(crate) enum Command {
    Play,
    Pause,
    Seek(f64),
    Volume(u32),
    Speed(f64),
    /// Switches the active external subtitle index (`-1` disables external subtitles).
    SetSubtitle(i32),
    /// Ends casting: the TV stops and the session exits.
    Stop,
    /// The same TV casting the next episode: the session exits without touching the TV.
    Leave,
}

/// The media handed to the TV.
#[derive(Debug, Clone)]
pub(crate) struct Media {
    /// The URL the TV fetches (usually the proxy's on the phone).
    pub(crate) url: String,
    pub(crate) mime: &'static str,
    pub(crate) title: String,
    /// Where playback starts (seconds).
    pub(crate) start: f64,
    /// Proxied UTF-8 `.srt` URL per external subtitle index (`None` for bitmap/uncastable entries).
    pub(crate) subtitles: Vec<Option<String>>,
    /// Initial active external subtitle index (`-1` when off).
    pub(crate) subtitle: i32,
    /// Initial playback speed multiplier (`1.0` by default).
    pub(crate) speed: f64,
}

impl Media {
    pub(crate) fn subtitle_url(&self, index: i32) -> Option<&str> {
        if index < 0 {
            return None;
        }
        self.subtitles
            .get(index as usize)
            .and_then(Option::as_deref)
    }
}

fn update(status: &Mutex<Status>, f: impl FnOnce(&mut Status)) {
    if let Ok(mut s) = status.lock() {
        f(&mut s);
    }
}

fn prune_speed(status: &Mutex<Status>, rejected: f64) {
    if (rejected - 1.0).abs() < SPEED_EPSILON {
        return;
    }
    update(status, |s| {
        s.supported_speeds
            .retain(|&r| (r - rejected).abs() >= SPEED_EPSILON);
        if !s
            .supported_speeds
            .iter()
            .any(|&r| (r - 1.0).abs() < SPEED_EPSILON)
        {
            s.supported_speeds.push(1.0);
        }
    });
}

/// Issues `SetAVTransportURI` with subtitle DIDL-Lite tags; if a strict TV rejects the extended DIDL,
/// retries once without subtitle DIDL tags while keeping `CastProxy`'s `CaptionInfo.sec` HTTP header active.
fn set_uri_with_fallback(
    av: &str,
    media: &Media,
    subtitle_url: Option<&str>,
) -> Result<(), String> {
    match soap::set_uri(av, &media.url, &media.title, media.mime, subtitle_url) {
        Ok(()) => Ok(()),
        Err(first_err) if subtitle_url.is_some() => {
            log::warn!(
                "ntv.cast: SetAVTransportURI with subtitle DIDL metadata failed ({first_err}); retrying without subtitle DIDL tags"
            );
            soap::set_uri(av, &media.url, &media.title, media.mime, None)
        }
        Err(err) => Err(err),
    }
}

/// Calls `Play(Speed=...)`, falling back cleanly to `Speed="1"` if the TV returns UPnP error `717`.
fn play_with_speed_fallback(
    av: &str,
    renderer: &Renderer,
    current_speed: &mut f64,
    status: &Mutex<Status>,
) -> Result<(), String> {
    let token = renderer.speed_token(*current_speed);
    match soap::play(av, &token) {
        Ok(()) => Ok(()),
        Err(err) if err.is_unsupported_speed() && (*current_speed - 1.0).abs() >= SPEED_EPSILON => {
            log::warn!(
                "ntv.cast: TV rejected speed {} (UPnP 717); falling back to 1x",
                *current_speed
            );
            prune_speed(status, *current_speed);
            *current_speed = 1.0;
            update(status, |s| s.speed = 1.0);
            soap::play(av, "1").map_err(|e| e.message)
        }
        Err(err) => Err(err.message),
    }
}

/// Runs one session until `Stop` / `Leave` arrives, the channel closes or the TV drops off.
pub(crate) fn run(
    renderer: Renderer,
    media: Media,
    commands: Receiver<Command>,
    status: Arc<Mutex<Status>>,
) {
    let av = renderer.av_transport.as_str();
    let mut current_subtitle = if media.subtitle_url(media.subtitle).is_some() {
        media.subtitle
    } else {
        -1
    };
    let mut current_speed = if media.speed.is_finite() && media.speed > 0.0 {
        media.speed
    } else {
        1.0
    };
    let supported_speeds = renderer.supported_speeds();
    update(&status, |s| {
        s.speed = current_speed;
        s.supported_speeds = supported_speeds;
        s.subtitle = current_subtitle;
    });

    // Some TVs refuse a new URL while playing something else: stop first (a failure does not matter).
    let _ = soap::stop(av);
    if let Err(e) = set_uri_with_fallback(av, &media, media.subtitle_url(current_subtitle))
        .and_then(|()| play_with_speed_fallback(av, &renderer, &mut current_speed, &status))
    {
        update(&status, |s| {
            s.state = CastState::Error;
            s.error = Some(e);
        });
        return;
    }
    let volume = renderer
        .rendering
        .as_deref()
        .and_then(|rc| soap::volume(rc).ok())
        .map_or(-1, |v| v as i32);
    update(&status, |s| {
        s.state = CastState::Loading;
        s.volume = volume;
        s.speed = current_speed;
        s.subtitle = current_subtitle;
    });

    let mut seek_started = Instant::now();
    let mut pending_seek = (media.start >= MIN_START).then_some(media.start);
    let mut last_position = media.start.max(0.0);
    let mut failures = 0;
    loop {
        match commands.recv_timeout(POLL) {
            Ok(Command::Stop) | Err(RecvTimeoutError::Disconnected) => {
                let _ = soap::stop(av);
                update(&status, |s| s.state = CastState::Stopped);
                return;
            }
            Ok(Command::Leave) => return,
            Ok(cmd) => match cmd {
                Command::Play => {
                    if let Err(e) =
                        play_with_speed_fallback(av, &renderer, &mut current_speed, &status)
                    {
                        log::warn!("ntv.cast: {e}");
                    }
                }
                Command::Pause => {
                    if let Err(e) = soap::pause(av) {
                        log::warn!("ntv.cast: {e}");
                    }
                }
                Command::Seek(seconds) => {
                    last_position = seconds;
                    pending_seek = None;
                    if let Err(e) = soap::seek(av, seconds) {
                        log::warn!("ntv.cast: {e}");
                    }
                }
                Command::Volume(v) => {
                    let res = match &renderer.rendering {
                        Some(rc) => soap::set_volume(rc, v),
                        None => Err(tr!("cast.no_volume")),
                    };
                    if let Err(e) = res {
                        log::warn!("ntv.cast: {e}");
                    }
                    update(&status, |s| s.volume = v as i32);
                }
                Command::Speed(rate) => {
                    let token = renderer.speed_token(rate);
                    match soap::play(av, &token) {
                        Ok(()) => {
                            current_speed = rate;
                            update(&status, |s| s.speed = rate);
                        }
                        Err(err) => {
                            log::warn!("ntv.cast: speed {rate} failed: {}", err.message);
                            if err.is_unsupported_speed() {
                                prune_speed(&status, rate);
                            }
                            update(&status, |s| s.speed = current_speed);
                        }
                    }
                }
                Command::SetSubtitle(index) => {
                    let next_sub = if index >= 0 && media.subtitle_url(index).is_some() {
                        index
                    } else {
                        -1
                    };
                    if next_sub != current_subtitle {
                        current_subtitle = next_sub;
                        set_proxy_subtitle(next_sub);
                        update(&status, |s| s.subtitle = next_sub);
                        let resume_pos = last_position;
                        if let Err(e) =
                            set_uri_with_fallback(av, &media, media.subtitle_url(next_sub))
                                .and_then(|()| {
                                    play_with_speed_fallback(
                                        av,
                                        &renderer,
                                        &mut current_speed,
                                        &status,
                                    )
                                })
                        {
                            log::warn!("ntv.cast: switching subtitle failed: {e}");
                        } else {
                            pending_seek = (resume_pos >= MIN_START).then_some(resume_pos);
                            seek_started = Instant::now();
                        }
                    }
                }
                Command::Stop | Command::Leave => unreachable!(),
            },
            Err(RecvTimeoutError::Timeout) => {}
        }
        match soap::transport(av).and_then(|t| Ok((t, soap::position(av)?))) {
            Ok((info, (position, duration))) => {
                failures = 0;
                // Only once playing can the start/resume position be seeked to (many TVs refuse a Seek while loading).
                if let Some(target) = pending_seek {
                    if info.state == Transport::Playing {
                        pending_seek = None;
                        if duration <= 0.0 || target < duration - MIN_START {
                            let _ = soap::seek(av, target);
                        }
                    } else if seek_started.elapsed() > START_TIMEOUT {
                        pending_seek = None;
                    }
                }
                if pending_seek.is_none()
                    && matches!(info.state, Transport::Playing | Transport::Paused)
                {
                    last_position = position;
                }
                if info.state == Transport::Playing
                    && let Some(reported_speed) = info.speed
                {
                    current_speed = reported_speed;
                }
                let display_pos = if let Some(target) = pending_seek
                    && position < 1.0
                {
                    target
                } else {
                    position
                };
                update(&status, |s| {
                    s.state = match info.state {
                        Transport::Playing => CastState::Playing,
                        Transport::Paused => CastState::Paused,
                        Transport::Loading => CastState::Loading,
                        Transport::Stopped | Transport::NoMedia => CastState::Stopped,
                    };
                    s.position = display_pos;
                    if duration > 0.0 {
                        s.duration = duration;
                    }
                    s.speed = current_speed;
                    s.subtitle = current_subtitle;
                    s.error = None;
                });
            }
            Err(e) => {
                failures += 1;
                if failures >= MAX_FAILURES {
                    let msg = tr!("cast.no_response", reason = e);
                    update(&status, |s| {
                        s.state = CastState::Error;
                        s.error = Some(msg);
                    });
                    return;
                }
            }
        }
    }
}
