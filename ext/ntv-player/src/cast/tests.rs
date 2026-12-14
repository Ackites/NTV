//! Tests for the casting session: a fake TV (HTTP + SOAP + SCPD) runs on the machine and the real session thread talks to it.

use std::{
    io::{BufRead, BufReader, Read, Write},
    net::TcpListener,
    sync::{Arc, Mutex, mpsc},
    thread,
    time::{Duration, Instant},
};

use super::{
    CastRequest, CastState, container_of,
    device::{self, Renderer},
    http, prepare, prepare_with,
    session::{self, Command, Media, Status},
};
use crate::{
    PlayMedia,
    media::{MediaSubtitle, MediaSubtitleFormat},
};

/// Configurable fake DLNA TV for exercising SOAP control, subtitle DIDL fallback, and UPnP 717 speed errors.
#[derive(Clone, Default)]
struct FakeTvConfig {
    scpd_speeds: Vec<&'static str>,
    reject_subtitle_didl: bool,
    reject_speeds: Vec<&'static str>,
}

struct FakeTv {
    base: String,
    actions: Arc<Mutex<Vec<String>>>,
    metadata_log: Arc<Mutex<Vec<String>>>,
}

fn fake_tv() -> FakeTv {
    fake_tv_with(FakeTvConfig::default())
}

fn fake_tv_with(cfg: FakeTvConfig) -> FakeTv {
    let listener = TcpListener::bind("127.0.0.1:0").unwrap();
    let base = format!("http://{}", listener.local_addr().unwrap());
    let actions = Arc::new(Mutex::new(Vec::new()));
    let metadata_log = Arc::new(Mutex::new(Vec::new()));
    let state = Arc::new(Mutex::new("NO_MEDIA_PRESENT".to_owned()));
    let current_speed = Arc::new(Mutex::new("1".to_owned()));
    let (log, meta_log, desc_base) = (actions.clone(), metadata_log.clone(), base.clone());
    thread::spawn(move || {
        for stream in listener.incoming() {
            let Ok(mut stream) = stream else { continue };
            let mut reader = BufReader::new(stream.try_clone().unwrap());
            let mut first = String::new();
            if reader.read_line(&mut first).is_err() || first.is_empty() {
                continue;
            }
            let (mut length, mut action) = (0, String::new());
            loop {
                let mut line = String::new();
                if reader.read_line(&mut line).is_err() || line.trim().is_empty() {
                    break;
                }
                if let Some((name, value)) = line.split_once(':') {
                    if name.eq_ignore_ascii_case("content-length") {
                        length = value.trim().parse().unwrap_or(0);
                    }
                    if name.eq_ignore_ascii_case("soapaction") {
                        action = value
                            .trim()
                            .trim_matches('"')
                            .rsplit('#')
                            .next()
                            .unwrap_or("")
                            .to_owned();
                    }
                }
            }
            let mut body = vec![0; length];
            if length > 0 && reader.read_exact(&mut body).is_err() {
                continue;
            }
            let body = String::from_utf8(body).unwrap_or_default();

            let (http_status, reply) = if first.starts_with("GET /description.xml") {
                (
                    "200 OK",
                    format!(
                        "<root><device><friendlyName>假电视</friendlyName><UDN>uuid:fake</UDN><serviceList>\
                         <service><serviceType>urn:schemas-upnp-org:service:AVTransport:1</serviceType>\
                         <SCPDURL>/scpd/av.xml</SCPDURL><controlURL>/av</controlURL></service>\
                         <service><serviceType>urn:schemas-upnp-org:service:RenderingControl:1</serviceType>\
                         <controlURL>{desc_base}/rc</controlURL></service>\
                         </serviceList></device></root>"
                    ),
                )
            } else if first.starts_with("GET /scpd/av.xml") {
                let speeds = if cfg.scpd_speeds.is_empty() {
                    vec!["1"]
                } else {
                    cfg.scpd_speeds.clone()
                };
                let values: String = speeds
                    .iter()
                    .map(|s| format!("<allowedValue>{s}</allowedValue>"))
                    .collect();
                (
                    "200 OK",
                    format!(
                        "<scpd xmlns=\"urn:schemas-upnp-org:service-1-0\"><serviceStateTable>\
                         <stateVariable><name>TransportPlaySpeed</name><dataType>string</dataType>\
                         <allowedValueList>{values}</allowedValueList></stateVariable>\
                         </serviceStateTable></scpd>"
                    ),
                )
            } else {
                let arg = |tag: &str| {
                    body.split(&format!("<{tag}>"))
                        .nth(1)
                        .and_then(|r| r.split(&format!("</{tag}>")).next())
                        .unwrap_or("")
                        .to_owned()
                };

                if action == "SetAVTransportURI" {
                    let meta = arg("CurrentURIMetaData");
                    meta_log.lock().unwrap().push(meta.clone());
                    if cfg.reject_subtitle_didl && meta.contains("CaptionInfo") {
                        log.lock()
                            .unwrap()
                            .push("SetAVTransportURI REJECTED_SUB".to_owned());
                        (
                            "500 Internal Server Error",
                            "<s:Envelope xmlns:s=\"http://schemas.xmlsoap.org/soap/envelope/\"><s:Body><s:Fault><detail>\
                             <UPnPError><errorCode>714</errorCode><errorDescription>Illegal MIME-Type</errorDescription></UPnPError>\
                             </detail></s:Fault></s:Body></s:Envelope>"
                                .to_owned(),
                        )
                    } else {
                        *state.lock().unwrap() = "PLAYING".to_owned();
                        let uri = arg("CurrentURI");
                        log.lock().unwrap().push(format!("SetAVTransportURI {uri}"));
                        (
                            "200 OK",
                            "<s:Envelope xmlns:s=\"http://schemas.xmlsoap.org/soap/envelope/\"><s:Body>\
                             <u:SetAVTransportURIResponse></u:SetAVTransportURIResponse></s:Body></s:Envelope>"
                                .to_owned(),
                        )
                    }
                } else if action == "Play" {
                    let spd = arg("Speed");
                    if cfg.reject_speeds.iter().any(|&r| r == spd) {
                        log.lock().unwrap().push(format!("Play REJECTED_717 {spd}"));
                        (
                            "500 Internal Server Error",
                            "<s:Envelope xmlns:s=\"http://schemas.xmlsoap.org/soap/envelope/\"><s:Body><s:Fault><detail>\
                             <UPnPError><errorCode>717</errorCode><errorDescription>Play speed not supported</errorDescription></UPnPError>\
                             </detail></s:Fault></s:Body></s:Envelope>"
                                .to_owned(),
                        )
                    } else {
                        *state.lock().unwrap() = "PLAYING".to_owned();
                        *current_speed.lock().unwrap() = if spd.is_empty() {
                            "1".to_owned()
                        } else {
                            spd.clone()
                        };
                        let entry = if spd.is_empty() || spd == "1" {
                            "Play".to_owned()
                        } else {
                            format!("Play {spd}")
                        };
                        log.lock().unwrap().push(entry);
                        (
                            "200 OK",
                            "<s:Envelope xmlns:s=\"http://schemas.xmlsoap.org/soap/envelope/\"><s:Body>\
                             <u:PlayResponse></u:PlayResponse></s:Body></s:Envelope>"
                                .to_owned(),
                        )
                    }
                } else {
                    let mut s = state.lock().unwrap();
                    match action.as_str() {
                        "Pause" => *s = "PAUSED_PLAYBACK".to_owned(),
                        "Stop" => *s = "STOPPED".to_owned(),
                        _ => {}
                    }
                    if !action.starts_with("Get") {
                        let detail = match action.as_str() {
                            "Seek" => arg("Target"),
                            "SetVolume" => arg("DesiredVolume"),
                            _ => String::new(),
                        };
                        log.lock()
                            .unwrap()
                            .push(format!("{action} {detail}").trim().to_owned());
                    }
                    let spd = current_speed.lock().unwrap().clone();
                    (
                        "200 OK",
                        format!(
                            "<s:Envelope xmlns:s=\"http://schemas.xmlsoap.org/soap/envelope/\"><s:Body><u:{action}Response>\
                             <CurrentTransportState>{s}</CurrentTransportState><CurrentSpeed>{spd}</CurrentSpeed>\
                             <RelTime>0:01:40</RelTime><TrackDuration>0:46:06</TrackDuration>\
                             <CurrentVolume>30</CurrentVolume></u:{action}Response></s:Body></s:Envelope>"
                        ),
                    )
                }
            };
            let _ = write!(
                stream,
                "HTTP/1.1 {http_status}\r\nContent-Length: {}\r\n\r\n{reply}",
                reply.len()
            );
        }
    });
    FakeTv {
        base,
        actions,
        metadata_log,
    }
}

fn wait_until(mut f: impl FnMut() -> bool) {
    let deadline = Instant::now() + Duration::from_secs(10);
    while !f() {
        assert!(Instant::now() < deadline, "timed out waiting for condition");
        thread::sleep(Duration::from_millis(50));
    }
}

fn describe_fake_tv(tv: &FakeTv) -> Renderer {
    let location = format!("{}/description.xml", tv.base);
    let mut renderer = device::parse(&location, &http::get(&location).unwrap().body).unwrap();
    if let Some(scpd) = renderer.av_scpd.as_deref() {
        renderer.speed_modes = device::fetch_speed_modes(scpd);
    }
    renderer
}

#[test]
fn describe_cast_seek_to_start_control_and_stop() {
    let tv = fake_tv();
    let renderer = describe_fake_tv(&tv);
    assert_eq!(renderer.name, "假电视");
    let (sender, receiver) = mpsc::channel();
    let status = Arc::new(Mutex::new(Status::default()));
    let media = Media {
        url: "http://phone:1/t/m?u=x".to_owned(),
        mime: "application/vnd.apple.mpegurl",
        title: "片".to_owned(),
        start: 754.0,
        subtitles: Vec::new(),
        subtitle: -1,
        speed: 1.0,
    };
    let (s2, r2) = (status.clone(), renderer.clone());
    let handle = thread::spawn(move || session::run(r2, media, receiver, s2));

    wait_until(|| status.lock().unwrap().state == CastState::Playing);
    {
        let s = status.lock().unwrap();
        assert_eq!((s.position, s.duration, s.volume), (100.0, 2766.0, 30));
    }
    sender.send(Command::Pause).unwrap();
    wait_until(|| status.lock().unwrap().state == CastState::Paused);
    sender.send(Command::Seek(90.0)).unwrap();
    sender.send(Command::Volume(55)).unwrap();
    sender.send(Command::Stop).unwrap();
    handle.join().unwrap();
    assert_eq!(status.lock().unwrap().state, CastState::Stopped);
    let actions = tv.actions.lock().unwrap().clone();
    assert_eq!(
        actions,
        [
            "Stop",
            "SetAVTransportURI http://phone:1/t/m?u=x",
            "Play",
            "Seek 0:12:34",
            "Pause",
            "Seek 0:01:30",
            "SetVolume 55",
            "Stop",
        ]
    );
}

#[test]
fn next_episode_retires_previous_session_without_stopping_tv() {
    let tv = fake_tv();
    let renderer = describe_fake_tv(&tv);
    let (sender, receiver) = mpsc::channel();
    let status = Arc::new(Mutex::new(Status::default()));
    let media = Media {
        url: "http://phone:1/t/1".to_owned(),
        mime: "video/mp4",
        title: "第1集".to_owned(),
        start: 0.0,
        subtitles: Vec::new(),
        subtitle: -1,
        speed: 1.0,
    };
    let s2 = status.clone();
    let handle = thread::spawn(move || session::run(renderer, media, receiver, s2));
    wait_until(|| status.lock().unwrap().state == CastState::Playing);
    sender.send(Command::Leave).unwrap();
    handle.join().unwrap();
    // Only the Stop before playback starts: none is sent on exit
    assert_eq!(
        *tv.actions.lock().unwrap(),
        ["Stop", "SetAVTransportURI http://phone:1/t/1", "Play"]
    );
}

#[test]
fn subtitle_didl_strict_tv_fallback_and_runtime_subtitle_switching_with_seek() {
    // 1. Strict TV rejects SetAVTransportURI containing CaptionInfo tags -> retries automatically without them.
    let strict_tv = fake_tv_with(FakeTvConfig {
        reject_subtitle_didl: true,
        ..FakeTvConfig::default()
    });
    let strict_renderer = describe_fake_tv(&strict_tv);
    let (sender, receiver) = mpsc::channel();
    let status = Arc::new(Mutex::new(Status::default()));
    let media = Media {
        url: "http://phone:9000/sid/s.mkv?u=x".to_owned(),
        mime: "video/x-matroska",
        title: "StrictTV".to_owned(),
        start: 0.0,
        subtitles: vec![Some("http://phone:9000/sid/sub/0.srt".to_owned())],
        subtitle: 0,
        speed: 1.0,
    };
    let s2 = status.clone();
    let handle = thread::spawn(move || session::run(strict_renderer, media, receiver, s2));
    wait_until(|| status.lock().unwrap().state == CastState::Playing);
    sender.send(Command::Stop).unwrap();
    handle.join().unwrap();
    assert_eq!(
        *strict_tv.actions.lock().unwrap(),
        [
            "Stop",
            "SetAVTransportURI REJECTED_SUB",
            "SetAVTransportURI http://phone:9000/sid/s.mkv?u=x",
            "Play",
            "Stop",
        ]
    );
    let strict_meta = strict_tv.metadata_log.lock().unwrap().clone();
    assert_eq!(strict_meta.len(), 2);
    assert!(strict_meta[0].contains("CaptionInfoEx"));
    assert!(!strict_meta[1].contains("CaptionInfo"));

    // 2. Normal TV supports subtitle DIDL-Lite + switching subtitle re-issues SetAVTransportURI, Play, and Seek(current_pos).
    let tv = fake_tv();
    let renderer = describe_fake_tv(&tv);
    let (sender, receiver) = mpsc::channel();
    let status = Arc::new(Mutex::new(Status::default()));
    let media = Media {
        url: "http://phone:9000/sid/s.mkv?u=x".to_owned(),
        mime: "video/x-matroska",
        title: "QuarkMovie".to_owned(),
        start: 0.0,
        subtitles: vec![
            Some("http://phone:9000/sid/sub/0.srt".to_owned()),
            Some("http://phone:9000/sid/sub/1.srt".to_owned()),
        ],
        subtitle: 0,
        speed: 1.0,
    };
    let s2 = status.clone();
    let handle = thread::spawn(move || session::run(renderer, media, receiver, s2));
    wait_until(|| {
        let s = status.lock().unwrap();
        s.state == CastState::Playing && s.position == 100.0 && s.subtitle == 0
    });

    // Switch to subtitle 1 -> re-URI with /sub/1.srt + Play + Seek back to 0:01:40 (100s).
    sender.send(Command::SetSubtitle(1)).unwrap();
    wait_until(|| {
        status.lock().unwrap().subtitle == 1 && tv.metadata_log.lock().unwrap().len() >= 2
    });
    // Turn subtitles off (-1) -> re-URI without CaptionInfo + Play + Seek back to 0:01:40.
    sender.send(Command::SetSubtitle(-1)).unwrap();
    wait_until(|| {
        status.lock().unwrap().subtitle == -1 && tv.metadata_log.lock().unwrap().len() >= 3
    });
    sender.send(Command::Stop).unwrap();
    handle.join().unwrap();

    let metas = tv.metadata_log.lock().unwrap().clone();
    assert_eq!(metas.len(), 3);
    assert!(metas[0].contains("http://phone:9000/sid/sub/0.srt"));
    assert!(metas[1].contains("http://phone:9000/sid/sub/1.srt"));
    assert!(!metas[2].contains("CaptionInfo"));
    let actions = tv.actions.lock().unwrap().clone();
    assert_eq!(
        actions,
        [
            "Stop",
            "SetAVTransportURI http://phone:9000/sid/s.mkv?u=x",
            "Play",
            "SetAVTransportURI http://phone:9000/sid/s.mkv?u=x",
            "Play",
            "Seek 0:01:40",
            "SetAVTransportURI http://phone:9000/sid/s.mkv?u=x",
            "Play",
            "Seek 0:01:40",
            "Stop",
        ]
    );
}

#[test]
fn scpd_speeds_play_speed_and_upnp_717_graceful_handling() {
    let tv = fake_tv_with(FakeTvConfig {
        scpd_speeds: vec!["1/2", "1", "1.5", "2"],
        reject_speeds: vec!["2"],
        ..FakeTvConfig::default()
    });
    let renderer = describe_fake_tv(&tv);
    assert_eq!(renderer.supported_speeds(), vec![0.5, 1.0, 1.5, 2.0]);
    assert_eq!(renderer.speed_token(0.5), "1/2");

    let (sender, receiver) = mpsc::channel();
    let status = Arc::new(Mutex::new(Status::default()));
    let media = Media {
        url: "http://phone:1/t/1.mp4".to_owned(),
        mime: "video/mp4",
        title: "SpeedTest".to_owned(),
        start: 0.0,
        subtitles: Vec::new(),
        subtitle: -1,
        speed: 1.0,
    };
    let s2 = status.clone();
    let handle = thread::spawn(move || session::run(renderer, media, receiver, s2));
    wait_until(|| status.lock().unwrap().state == CastState::Playing);

    // Send 0.5x -> TV receives its advertised SCPD token "1/2".
    sender.send(Command::Speed(0.5)).unwrap();
    wait_until(|| (status.lock().unwrap().speed - 0.5).abs() < 1e-3);

    // Send 1.5x -> TV receives "1.5" and reports CurrentSpeed=1.5.
    sender.send(Command::Speed(1.5)).unwrap();
    wait_until(|| (status.lock().unwrap().speed - 1.5).abs() < 1e-3);

    // Send 2.0x -> TV returns UPnP 717; session stays Playing at 1.5x and prunes 2.0 from supported_speeds.
    sender.send(Command::Speed(2.0)).unwrap();
    wait_until(|| !status.lock().unwrap().supported_speeds.contains(&2.0));
    {
        let s = status.lock().unwrap();
        assert_eq!(s.state, CastState::Playing);
        assert!((s.speed - 1.5).abs() < 1e-3);
        assert_eq!(s.supported_speeds, vec![0.5, 1.0, 1.5]);
    }

    sender.send(Command::Stop).unwrap();
    handle.join().unwrap();
    let actions = tv.actions.lock().unwrap().clone();
    assert!(actions.contains(&"Play 1/2".to_owned()), "{actions:?}");
    assert!(actions.contains(&"Play 1.5".to_owned()), "{actions:?}");
    assert!(
        actions.contains(&"Play REJECTED_717 2".to_owned()),
        "{actions:?}"
    );
}

#[test]
fn unreachable_tv_is_an_error() {
    let renderer = Renderer {
        id: "x".into(),
        name: "x".into(),
        av_transport: "http://127.0.0.1:9/av".into(),
        rendering: None,
        av_scpd: None,
        speed_modes: device::default_speed_modes(),
    };
    let (_sender, receiver) = mpsc::channel();
    let status = Arc::new(Mutex::new(Status::default()));
    let media = Media {
        url: "http://a/".into(),
        mime: "video/mp4",
        title: "t".into(),
        start: 0.0,
        subtitles: Vec::new(),
        subtitle: -1,
        speed: 1.0,
    };
    session::run(renderer, media, receiver, status.clone());
    let s = status.lock().unwrap();
    assert_eq!(s.state, CastState::Error);
    assert!(s.error.is_some());
}

#[test]
fn container_detection_covers_url_query_disposition_and_key_extensions() {
    let cases = [
        (
            "https://a.example/v/index.m3u8?t=1",
            "",
            true,
            ("m3u8", "application/vnd.apple.mpegurl"),
        ),
        (
            "https://a.example/movie.mp4?sig=1",
            "",
            false,
            ("mp4", "video/mp4"),
        ),
        (
            "https://a.example/movie.m4v",
            "",
            false,
            ("mp4", "video/mp4"),
        ),
        ("https://a.example/seg.m4s", "", false, ("mp4", "video/mp4")),
        (
            "https://a.example/movie.MKV?sig=1",
            "",
            false,
            ("mkv", "video/x-matroska"),
        ),
        (
            "https://a.example/movie.webm",
            "",
            false,
            ("webm", "video/webm"),
        ),
        (
            "https://a.example/disc.m2ts",
            "",
            false,
            ("ts", "video/mp2t"),
        ),
        (
            "https://a.example/clip.mts",
            "",
            false,
            ("ts", "video/mp2t"),
        ),
        (
            "https://a.example/clip.mov",
            "",
            false,
            ("mov", "video/quicktime"),
        ),
        (
            "https://a.example/clip.flv",
            "",
            false,
            ("flv", "video/x-flv"),
        ),
        (
            "https://a.example/clip.avi",
            "",
            false,
            ("avi", "video/x-msvideo"),
        ),
        (
            "https://a.example/clip.wmv",
            "",
            false,
            ("wmv", "video/x-ms-wmv"),
        ),
        (
            "https://a.example/clip.asf",
            "",
            false,
            ("asf", "video/x-ms-asf"),
        ),
        (
            "https://a.example/clip.mpg",
            "",
            false,
            ("mpeg", "video/mpeg"),
        ),
        (
            "https://a.example/clip.vob",
            "",
            false,
            ("mpeg", "video/mpeg"),
        ),
        (
            "https://a.example/clip.3gp",
            "",
            false,
            ("3gp", "video/3gpp"),
        ),
        (
            "https://a.example/enc.key",
            "",
            false,
            ("key", "application/octet-stream"),
        ),
        // Quark Drive signed URL with MKV filename inside response-content-disposition query param.
        (
            "https://dl-pc-zb-cf.pds.quark.cn/download/stfile/abc?auth_key=1&response-content-disposition=attachment%3Bfilename%3D%22Inception.2010.2160p.mkv%22",
            "fid:99999",
            false,
            ("mkv", "video/x-matroska"),
        ),
        // RFC 5987 UTF-8 filename* inside response-content-disposition.
        (
            "https://dl.quark.cn/file?response-content-disposition=attachment%3B%20filename*%3DUTF-8''%E7%94%B5%E5%BD%B1.MKV",
            "fid:10000",
            false,
            ("mkv", "video/x-matroska"),
        ),
        // Plain `filename=` query param.
        (
            "https://cdn.example/dl?token=abc&filename=episode01.webm",
            "fid:10001",
            false,
            ("webm", "video/webm"),
        ),
        // Extensionless signed URL falls back to media.key extension.
        (
            "https://dl.drive.example/file?sign=abc",
            "smb://nas/Movies/Film.mkv",
            false,
            ("mkv", "video/x-matroska"),
        ),
        // Both extensionless default to mp4 for DLNA compatibility.
        (
            "https://dl.drive.example/file?sign=abc",
            "fid:12345",
            false,
            ("mp4", "video/mp4"),
        ),
    ];
    for (url, key, hls, expected) in cases {
        assert_eq!(container_of(url, key, hls), expected, "url={url} key={key}");
    }
}

#[test]
fn prepare_trims_url_opens_proxy_for_subtitles_and_rejects_invalid() {
    let renderer = Renderer {
        id: "uuid:tv".into(),
        name: "TV".into(),
        av_transport: "http://127.0.0.1:49152/av".into(),
        rendering: None,
        av_scpd: None,
        speed_modes: vec![(1.0, "1".into()), (1.5, "1.5".into())],
    };

    // Direct MKV without subtitles trims whitespace and advertises video/x-matroska directly.
    let direct_mkv = prepare(
        &renderer,
        &CastRequest {
            device: "uuid:tv".into(),
            media: PlayMedia {
                url: "  https://cdn.example/movie.mkv?sig=1  ".into(),
                ..PlayMedia::default()
            },
            title: "Movie".into(),
            start: 10.0,
            local: false,
            subtitle: None,
            speed: Some(1.5),
        },
    )
    .unwrap();
    assert_eq!(direct_mkv.url, "https://cdn.example/movie.mkv?sig=1");
    assert_eq!(direct_mkv.mime, "video/x-matroska");
    assert_eq!(direct_mkv.speed, 1.5);
    assert_eq!(direct_mkv.subtitle, -1);

    // Direct MP4 WITH external text subtitles opens CastProxy and constructs /{sid}/sub/{i}.srt (skipping bitmap SUP).
    let mut proxy_args = None;
    let with_subs = prepare_with(
        &renderer,
        &CastRequest {
            device: "uuid:tv".into(),
            media: PlayMedia {
                url: "https://cdn.example/movie.mp4".into(),
                subtitles: vec![
                    MediaSubtitle {
                        url: "https://subs.example/zh.ass".into(),
                        name: Some("简体中文".into()),
                        language: Some("zh-Hans".into()),
                        format: MediaSubtitleFormat::Ass,
                        headers: None,
                        isolate_headers: None,
                    },
                    MediaSubtitle {
                        url: "https://subs.example/pgs.sup".into(),
                        name: Some("PGS".into()),
                        language: Some("eng".into()),
                        format: MediaSubtitleFormat::Sup,
                        headers: None,
                        isolate_headers: None,
                    },
                ],
                ..PlayMedia::default()
            },
            title: "Movie".into(),
            start: 0.0,
            local: false,
            subtitle: Some(0),
            speed: Some(2.0), // Unsupported on renderer -> falls back to 1.0
        },
        |_ip, _media, relay, route, active_sub| {
            proxy_args = Some((relay, route, active_sub));
            Ok("http://192.168.1.5:39000/sid123".to_owned())
        },
    )
    .unwrap();
    assert_eq!(proxy_args, Some((false, super::rewrite::Route::Relay, 0)));
    assert!(
        with_subs
            .url
            .starts_with("http://192.168.1.5:39000/sid123/s.mp4?u=")
    );
    assert_eq!(
        with_subs.subtitles,
        vec![
            Some("http://192.168.1.5:39000/sid123/sub/0.srt".to_owned()),
            None
        ]
    );
    assert_eq!(with_subs.subtitle, 0);
    assert_eq!(with_subs.speed, 1.0);

    // Selecting a bitmap subtitle index falls back to -1 (off).
    let bitmap_pick = prepare_with(
        &renderer,
        &CastRequest {
            device: "uuid:tv".into(),
            media: PlayMedia {
                url: "https://cdn.example/movie.mp4".into(),
                subtitles: vec![MediaSubtitle {
                    url: "https://subs.example/pgs.sup".into(),
                    name: None,
                    language: None,
                    format: MediaSubtitleFormat::Sup,
                    headers: None,
                    isolate_headers: None,
                }],
                ..PlayMedia::default()
            },
            subtitle: Some(0),
            ..CastRequest::default()
        },
        |_, _, _, _, _| panic!("bitmap-only direct media must not open proxy"),
    )
    .unwrap();
    assert_eq!(bitmap_pick.subtitle, -1);

    // Empty / whitespace-only URL fails cleanly.
    assert!(
        prepare(
            &renderer,
            &CastRequest {
                device: "uuid:tv".into(),
                media: PlayMedia {
                    url: "   ".into(),
                    ..PlayMedia::default()
                },
                ..CastRequest::default()
            },
        )
        .is_err()
    );

    // Downloaded DASH and Blu-ray ISO remain rejected.
    assert!(
        prepare(
            &renderer,
            &CastRequest {
                device: "uuid:tv".into(),
                media: PlayMedia {
                    url: "https://cdn.example/manifest.mpd".into(),
                    ..PlayMedia::default()
                },
                local: true,
                ..CastRequest::default()
            },
        )
        .is_err()
    );
    assert!(
        prepare(
            &renderer,
            &CastRequest {
                device: "uuid:tv".into(),
                media: PlayMedia {
                    url: "https://cdn.example/disc.iso".into(),
                    ..PlayMedia::default()
                },
                ..CastRequest::default()
            },
        )
        .is_err()
    );
}

#[test]
fn available_matches_android_target() {
    assert_eq!(super::Cast::available(), cfg!(target_os = "android"));
}
