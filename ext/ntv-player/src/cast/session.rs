//! One casting session: it sets the URL and starts playback on its own thread, seeks to the start position once playing and then polls the TV for progress and state every second;
//! play, pause, seek, volume and stop come from TSX over a channel. Network calls to the TV block, so they cannot run on the engine thread.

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

/// The session's state (the snapshot TSX sees).
#[derive(Debug, Clone, PartialEq)]
pub(crate) struct Status {
    pub(crate) state: CastState,
    pub(crate) position: f64,
    pub(crate) duration: f64,
    /// 0 to 100; -1 when the TV does not support volume.
    pub(crate) volume: i32,
    pub(crate) error: Option<String>,
}

impl Default for Status {
    fn default() -> Self {
        Self {
            state: CastState::Connecting,
            position: 0.0,
            duration: 0.0,
            volume: -1,
            error: None,
        }
    }
}

#[derive(Debug, Clone, Copy, PartialEq)]
pub(crate) enum Command {
    Play,
    Pause,
    Seek(f64),
    Volume(u32),
    /// Ends casting: the TV stops and the session exits.
    Stop,
    /// The same TV casting the next episode: the session exits without touching the TV (the new session carries on with it).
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
}

/// Runs one session until `Stop` / `Leave` arrives, the channel closes or the TV drops off.
pub(crate) fn run(
    renderer: Renderer,
    media: Media,
    commands: Receiver<Command>,
    status: Arc<Mutex<Status>>,
) {
    let set = |f: &dyn Fn(&mut Status)| {
        if let Ok(mut s) = status.lock() {
            f(&mut s);
        }
    };
    let fail = |message: String| {
        set(&|s| {
            s.state = CastState::Error;
            s.error = Some(message.clone());
        })
    };
    let av = renderer.av_transport.as_str();
    // Some TVs refuse a new URL while playing something else: stop first (a failure does not matter)
    let _ = soap::stop(av);
    if let Err(e) =
        soap::set_uri(av, &media.url, &media.title, media.mime).and_then(|()| soap::play(av))
    {
        fail(e);
        return;
    }
    set(&|s| s.state = CastState::Loading);
    let volume_of = || {
        renderer
            .rendering
            .as_deref()
            .and_then(|rc| soap::volume(rc).ok())
            .map_or(-1, |v| v as i32)
    };
    let volume = volume_of();
    set(&|s| s.volume = volume);

    let started = Instant::now();
    let mut seeked = media.start < MIN_START;
    let mut failures = 0;
    loop {
        match commands.recv_timeout(POLL) {
            Ok(Command::Stop) | Err(RecvTimeoutError::Disconnected) => {
                let _ = soap::stop(av);
                set(&|s| s.state = CastState::Stopped);
                return;
            }
            Ok(Command::Leave) => return,
            Ok(command) => {
                if let Err(e) = apply(&renderer, command) {
                    log::warn!("ntv.cast: {e}");
                }
                if let Command::Volume(v) = command {
                    set(&|s| s.volume = v as i32);
                }
            }
            Err(RecvTimeoutError::Timeout) => {}
        }
        match soap::transport(av).and_then(|t| Ok((t, soap::position(av)?))) {
            Ok((transport, (position, duration))) => {
                failures = 0;
                // Only once playing can the start position be seeked to (many TVs refuse a Seek while loading)
                if !seeked && transport == Transport::Playing {
                    seeked = true;
                    let _ = soap::seek(av, media.start);
                }
                if !seeked && started.elapsed() > START_TIMEOUT {
                    seeked = true;
                }
                set(&|s| {
                    s.state = match transport {
                        Transport::Playing => CastState::Playing,
                        Transport::Paused => CastState::Paused,
                        Transport::Loading => CastState::Loading,
                        Transport::Stopped | Transport::NoMedia => CastState::Stopped,
                    };
                    s.position = position;
                    if duration > 0.0 {
                        s.duration = duration;
                    }
                    s.error = None;
                });
            }
            Err(e) => {
                failures += 1;
                if failures >= MAX_FAILURES {
                    fail(tr!("cast.no_response", reason = e));
                    return;
                }
            }
        }
    }
}

fn apply(renderer: &Renderer, command: Command) -> Result<(), String> {
    let av = renderer.av_transport.as_str();
    match command {
        Command::Play => soap::play(av),
        Command::Pause => soap::pause(av),
        Command::Seek(seconds) => soap::seek(av, seconds),
        Command::Volume(v) => match &renderer.rendering {
            Some(rc) => soap::set_volume(rc, v),
            None => Err(tr!("cast.no_volume")),
        },
        Command::Stop => soap::stop(av),
        // Handled inside run, so this is never reached
        Command::Leave => Ok(()),
    }
}
