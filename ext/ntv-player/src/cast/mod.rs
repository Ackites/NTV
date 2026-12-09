//! Casting (DLNA / UPnP): the `Cast` module exported to TSX.
//!
//! - **Discovery** ([`ssdp`] + [`device`]): SSDP searches the LAN for media renderers, fetches their description documents and keeps those with an AVTransport;
//! - **Control** ([`soap`]): set the URL (with DIDL-Lite metadata), play, pause, seek, volume and stop, polling the progress and state every second ([`session`]);
//! - **High performance**: what HLS hands the TV is the URL of the casting proxy on the phone (Java `CastProxy`). The proxy only rewrites the playlist (stripping ads and turning URLs into absolute ones,
//!   [`rewrite`]) and by default the TV fetches segments straight from the CDN so the phone uses almost no traffic; only when headers are needed or the episode is downloaded locally do segments go through the proxy.
//!   A single file goes through the proxy when it needs headers, is local, or needs concurrent ranges or renewal (a cloud drive), and the proxy pulls it with the same transfer engine as local playback;
//!   other MP4s and the like are handed to the TV by their original URL.
//!
//! Every network call happens on a background thread; the module functions only send commands and read snapshots while TSX polls `status` every second.

mod device;
pub(crate) mod http;
#[cfg_attr(not(target_os = "android"), allow(dead_code))]
pub(crate) mod rewrite;
mod session;
pub(crate) mod soap;
mod ssdp;

use std::{
    net::UdpSocket,
    sync::{
        Arc, Mutex,
        mpsc::{self, Sender},
    },
    thread,
    time::Duration,
};

use nsh_core::prelude::*;
use serde::{Deserialize, Serialize};

use device::Renderer;
use session::{Command, Media, Status};

use crate::PlayMedia;
use crate::i18n::tr;

/// How long one search lasts.
const SEARCH_TIME: Duration = Duration::from_secs(4);

/// A device that can be cast to.
#[derive(Debug, Clone, Default, PartialEq, JsObject, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CastDevice {
    pub id: String,
    pub name: String,
}

/// The devices found and whether the search is still running.
#[derive(Debug, Clone, Default, PartialEq, JsObject, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CastDevices {
    pub searching: bool,
    pub devices: Vec<CastDevice>,
    /// Why the search failed (no Wi-Fi, for one); null when it did not.
    pub error: Option<String>,
}

/// The episode cast to the TV.
#[derive(Debug, Clone, Default, PartialEq, JsObject, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CastRequest {
    /// The device id (one from `devices`).
    pub device: String,
    /// This episode: the media URL (already resolved, either by the playback source itself or by a web resolver), the headers and the transfer settings.
    pub media: PlayMedia,
    pub title: String,
    /// Where playback starts (seconds).
    pub start: f64,
    /// This episode is downloaded locally: segments are read from the download cache through the proxy.
    pub local: bool,
}

/// How far casting has got.
#[derive(Debug, Clone, Copy, Default, PartialEq, Eq, PropEnum, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum CastState {
    /// Not casting.
    #[default]
    Idle,
    /// Connecting to the TV and setting the URL.
    Connecting,
    /// The TV is loading.
    Loading,
    Playing,
    Paused,
    /// The TV stopped (it finished, or another remote stopped it).
    Stopped,
    /// Failed (the reason is in `CastStatus.error`).
    Error,
}

/// The current casting state.
#[derive(Debug, Clone, Default, PartialEq, JsObject, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CastStatus {
    pub state: CastState,
    pub device: String,
    pub device_name: String,
    pub position: f64,
    pub duration: f64,
    /// 0 to 100; -1 when unsupported.
    pub volume: f64,
    pub error: Option<String>,
}

struct Discovery {
    searching: bool,
    renderers: Vec<Renderer>,
    error: Option<String>,
}

struct Active {
    renderer: Renderer,
    commands: Sender<Command>,
    status: Arc<Mutex<Status>>,
}

static DISCOVERY: Mutex<Discovery> = Mutex::new(Discovery {
    searching: false,
    renderers: Vec::new(),
    error: None,
});
static ACTIVE: Mutex<Option<Active>> = Mutex::new(None);

/// Casting: searching devices, casting, controlling and ending.
#[module]
pub struct Cast;

#[module]
impl Cast {
    /// Starts a search (about 4 seconds); nothing happens when one is running. The devices found come from `devices`.
    pub fn discover() {
        {
            let Ok(mut d) = DISCOVERY.lock() else { return };
            if d.searching {
                return;
            }
            d.searching = true;
            d.error = None;
        }
        thread::spawn(discover);
    }

    /// The devices found.
    pub fn devices() -> CastDevices {
        let d = DISCOVERY.lock().ok();
        CastDevices {
            searching: d.as_ref().is_some_and(|d| d.searching),
            devices: d
                .as_ref()
                .map(|d| {
                    d.renderers
                        .iter()
                        .map(|r| CastDevice {
                            id: r.id.clone(),
                            name: r.name.clone(),
                        })
                        .collect()
                })
                .unwrap_or_default(),
            error: d.and_then(|d| d.error.clone()),
        }
    }

    /// Casts one episode: ends the casting in progress (changing episodes does that too) and connects to the TV on a new thread. The result shows in `status`.
    /// When this episode cannot be cast (the device is gone, an ISO and so on) the previous one stops too, so the TV does not carry on with it.
    pub fn start(request: CastRequest) -> Result<(), String> {
        // Changing episodes keeps one proxy service for the new and the previous episode (only the proxy session changes). The proxy is only closed when casting really ends: when the previous episode's session thread
        // exits it is not closed if a new episode has taken over. Opening, taking over and closing the proxy all happen under `ACTIVE`'s lock, so the proxy a new episode just opened is never closed.
        let mut active = ACTIVE.lock().map_err(|_| tr!("cast.state_unavailable"))?;
        let old = active.take();
        let prepared = renderer_of(&request.device)
            .and_then(|renderer| Ok((prepare(&renderer, &request)?, renderer)));
        if let Some(old) = old {
            // The same TV casting the next episode: the previous session only exits without stopping the TV (the new session stops it before setting the URL;
            // when both sessions sent a Stop the previous one might arrive late and stop the episode that just started)
            let handover = matches!(&prepared, Ok((_, r)) if r.id == old.renderer.id);
            let _ = old.commands.send(if handover {
                Command::Leave
            } else {
                Command::Stop
            });
        }
        let (media, renderer) = prepared?;
        let (sender, receiver) = mpsc::channel();
        let status = Arc::new(Mutex::new(Status::default()));
        *active = Some(Active {
            renderer: renderer.clone(),
            commands: sender,
            status: status.clone(),
        });
        drop(active);
        thread::spawn(move || {
            let mine = status.clone();
            session::run(renderer, media, receiver, status);
            if let Ok(active) = ACTIVE.lock() {
                let replaced = active
                    .as_ref()
                    .is_some_and(|a| !Arc::ptr_eq(&a.status, &mine));
                if !replaced {
                    platform::close_proxy();
                }
            }
        });
        Ok(())
    }

    /// The current casting state; state is idle when not casting.
    pub fn status() -> CastStatus {
        let active = ACTIVE.lock().ok();
        let Some(a) = active.as_ref().and_then(|a| a.as_ref()) else {
            return CastStatus {
                state: CastState::Idle,
                volume: -1.0,
                ..CastStatus::default()
            };
        };
        let s = a.status.lock().map(|s| s.clone()).unwrap_or_default();
        CastStatus {
            state: s.state,
            device: a.renderer.id.clone(),
            device_name: a.renderer.name.clone(),
            position: s.position,
            duration: s.duration,
            volume: f64::from(s.volume),
            error: s.error,
        }
    }

    /// Resumes playback.
    pub fn play() {
        send(Command::Play);
    }

    /// Pauses.
    pub fn pause() {
        send(Command::Pause);
    }

    /// Seeks to second `seconds`.
    pub fn seek(seconds: f64) {
        if seconds.is_finite() {
            send(Command::Seek(seconds.max(0.0)));
        }
    }

    /// The volume, 0 to 100.
    pub fn volume(volume: f64) {
        if volume.is_finite() {
            send(Command::Volume(volume.clamp(0.0, 100.0).round() as u32));
        }
    }

    /// Ends casting (the TV stops playing).
    pub fn stop() {
        if let Ok(mut active) = ACTIVE.lock()
            && let Some(a) = active.take()
        {
            let _ = a.commands.send(Command::Stop);
        }
    }
}

/// The found device whose id is `id`.
fn renderer_of(id: &str) -> Result<Renderer, String> {
    DISCOVERY
        .lock()
        .ok()
        .and_then(|d| d.renderers.iter().find(|r| r.id == id).cloned())
        .ok_or_else(|| tr!("cast.device_gone"))
}

fn send(command: Command) {
    if let Ok(active) = ACTIVE.lock()
        && let Some(a) = active.as_ref()
    {
        let _ = a.commands.send(command);
    }
}

/// The search thread: fetches each device description immediately as SSDP responses arrive and publishes renderers live
/// so fast LAN TVs appear in ~50–150 ms instead of waiting the full 4-second discovery window.
fn discover() {
    platform::multicast(true);
    let mut handles = Vec::new();
    let result = ssdp::search_streaming(SEARCH_TIME, |location| {
        handles.push(thread::spawn(move || {
            let response = http::get(&location).ok()?;
            let renderer = (response.status == 200)
                .then(|| device::parse(&location, &response.body))
                .flatten()?;
            if let Ok(mut d) = DISCOVERY.lock()
                && !d.renderers.iter().any(|x| x.id == renderer.id)
            {
                d.renderers.push(renderer.clone());
            }
            Some(renderer)
        }));
    });
    platform::multicast(false);
    if let Err(e) = result {
        if let Ok(mut d) = DISCOVERY.lock() {
            d.searching = false;
            d.error = Some(tr!("cast.search_failed", reason = e));
        }
        return;
    }
    let found: Vec<Renderer> = handles
        .into_iter()
        .filter_map(|h| h.join().ok().flatten())
        .collect();
    if let Ok(mut d) = DISCOVERY.lock() {
        d.searching = false;
        let mut renderers: Vec<Renderer> = Vec::with_capacity(found.len());
        for r in found {
            if !renderers.iter().any(|x| x.id == r.id) {
                renderers.push(r);
            }
        }
        d.renderers = renderers;
    }
}

/// Decides the URL handed to the TV: HLS always goes through the proxy (to strip ads); other formats go through the proxy when they need headers, are local, are in an SMB share (the TV does not understand smb://) or need concurrent ranges or renewal
/// ([`PlayMedia::transfers`]: the TV pulls with a single connection and cannot renew an expired signed direct link), otherwise the original URL is used.
/// Through the proxy this episode's URL is the first one the session allows and the rest are added as the proxy rewrites playlists ([`rewrite::Rewritten::targets`]).
/// DASH can only be pulled by the TV directly: the proxy only rewrites HLS playlists, so after relaying a DASH manifest the TV could not fetch its segments, and a DASH needing the proxy is reported unsupported.
fn prepare(renderer: &Renderer, request: &CastRequest) -> Result<Media, String> {
    let media = &request.media;
    let hls = media.is_hls();
    let relay = !media.headers.is_empty() || request.local || media.is_smb() || media.transfers();
    if media.is_disc_image() {
        return Err(tr!("cast.iso"));
    }
    if media.is_dash() {
        if relay {
            return Err(tr!("cast.dash"));
        }
        return Ok(Media {
            url: media.url.clone(),
            mime: "application/dash+xml",
            title: request.title.clone(),
            start: request.start,
        });
    }
    let url = if hls || relay {
        let ip =
            local_ip_towards(&renderer.av_transport).ok_or_else(|| tr!("cast.no_local_address"))?;
        let route = if hls {
            rewrite::Route::List
        } else {
            rewrite::Route::Relay
        };
        let base = platform::open_proxy(&ip, media, relay, route)?;
        rewrite::proxied(&base, route, &media.url)
    } else {
        media.url.clone()
    };
    Ok(Media {
        url,
        mime: if hls {
            "application/vnd.apple.mpegurl"
        } else {
            "video/mp4"
        },
        title: request.title.clone(),
        start: request.start,
    })
}

/// The local address the phone uses towards the TV (a UDP connect sends no packet and only makes the system pick the outgoing interface).
fn local_ip_towards(control_url: &str) -> Option<String> {
    let (host, port, _) = http::split_url(control_url)?;
    let socket = UdpSocket::bind("0.0.0.0:0").ok()?;
    socket.connect((host.as_str(), port)).ok()?;
    Some(socket.local_addr().ok()?.ip().to_string())
}

#[cfg(target_os = "android")]
mod platform {
    use super::rewrite::Route;
    use crate::i18n::tr;
    use crate::{
        PlayMedia,
        jvm::{Arg, call_static},
    };

    const PROXY: &str = "com.ntv.player.CastProxy";

    /// Receiving multicast answers needs the Wi-Fi multicast lock (some devices drop multicast packets without it).
    pub(super) fn multicast(on: bool) {
        if let Err(e) = call_static(PROXY, "multicast", "(Z)V", &[Arg::Bool(on)]) {
            log::warn!("ntv.cast: the multicast lock: {e}");
        }
    }

    /// Opens (or reuses) the proxy and registers this episode (its URL being the first handed to the TV, which the session's allow list starts from, plus the headers and transfer settings)
    /// and whether segments are relayed; it returns the session prefix `http://ip:port/session`.
    pub(super) fn open_proxy(
        ip: &str,
        media: &PlayMedia,
        relay: bool,
        route: Route,
    ) -> Result<String, String> {
        let json = serde_json::json!({
            "ip": ip, "media": media, "relay": relay, "route": route.path(),
        })
        .to_string();
        call_static(
            PROXY,
            "open",
            "(Ljava/lang/String;)Ljava/lang/String;",
            &[Arg::Str(&json)],
        )?
        .ok_or_else(|| tr!("cast.proxy_not_started"))
    }

    pub(super) fn close_proxy() {
        let _ = call_static(PROXY, "close", "()V", &[]);
    }
}

#[cfg(not(target_os = "android"))]
mod platform {
    use super::rewrite::Route;
    use crate::PlayMedia;
    use crate::i18n::tr;

    pub(super) fn multicast(_: bool) {}

    pub(super) fn open_proxy(_: &str, _: &PlayMedia, _: bool, _: Route) -> Result<String, String> {
        Err(tr!("cast.android_only"))
    }

    pub(super) fn close_proxy() {}
}

#[cfg(test)]
mod tests;
