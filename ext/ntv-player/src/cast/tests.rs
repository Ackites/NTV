//! Tests for the casting session: a fake TV (HTTP + SOAP) runs on the machine and the real session thread talks to it.

use std::{
    io::{BufRead, BufReader, Read, Write},
    net::TcpListener,
    sync::{Arc, Mutex, mpsc},
    thread,
    time::{Duration, Instant},
};

use super::{
    CastState,
    device::{self, Renderer},
    http,
    session::{self, Command, Media, Status},
};

/// The fake TV: it records the actions and arguments received; the state becomes PLAYING after `SetAVTransportURI`, PAUSED after `Pause` and STOPPED after `Stop`.
/// Its answers deliberately leave the `u:` prefix undeclared (as quite a few TVs do), which tests the lenient parsing too.
struct FakeTv {
    base: String,
    actions: Arc<Mutex<Vec<String>>>,
}

fn fake_tv() -> FakeTv {
    let listener = TcpListener::bind("127.0.0.1:0").unwrap();
    let base = format!("http://{}", listener.local_addr().unwrap());
    let actions = Arc::new(Mutex::new(Vec::new()));
    let state = Arc::new(Mutex::new("NO_MEDIA_PRESENT"));
    let (log, desc_base) = (actions.clone(), base.clone());
    thread::spawn(move || {
        for stream in listener.incoming() {
            let Ok(mut stream) = stream else { continue };
            let mut reader = BufReader::new(stream.try_clone().unwrap());
            let mut first = String::new();
            reader.read_line(&mut first).unwrap();
            let (mut length, mut action) = (0, String::new());
            loop {
                let mut line = String::new();
                reader.read_line(&mut line).unwrap();
                if line.trim().is_empty() {
                    break;
                }
                let (name, value) = line.split_once(':').unwrap();
                if name.eq_ignore_ascii_case("content-length") {
                    length = value.trim().parse().unwrap();
                }
                if name.eq_ignore_ascii_case("soapaction") {
                    action = value
                        .trim()
                        .trim_matches('"')
                        .rsplit('#')
                        .next()
                        .unwrap()
                        .to_owned();
                }
            }
            let mut body = vec![0; length];
            reader.read_exact(&mut body).unwrap();
            let body = String::from_utf8(body).unwrap();
            let reply = if first.starts_with("GET /description.xml") {
                format!(
                    "<root><device><friendlyName>假电视</friendlyName><UDN>uuid:fake</UDN><serviceList>\
                     <service><serviceType>urn:schemas-upnp-org:service:AVTransport:1</serviceType><controlURL>/av</controlURL></service>\
                     <service><serviceType>urn:schemas-upnp-org:service:RenderingControl:1</serviceType><controlURL>{desc_base}/rc</controlURL></service>\
                     </serviceList></device></root>"
                )
            } else {
                let mut s = state.lock().unwrap();
                match action.as_str() {
                    "SetAVTransportURI" | "Play" => *s = "PLAYING",
                    "Pause" => *s = "PAUSED_PLAYBACK",
                    "Stop" => *s = "STOPPED",
                    _ => {}
                }
                let arg = |tag: &str| {
                    body.split(&format!("<{tag}>"))
                        .nth(1)
                        .and_then(|r| r.split('<').next())
                        .unwrap_or("")
                        .to_owned()
                };
                if !action.starts_with("Get") {
                    let detail = match action.as_str() {
                        "Seek" => arg("Target"),
                        "SetVolume" => arg("DesiredVolume"),
                        "SetAVTransportURI" => arg("CurrentURI"),
                        _ => String::new(),
                    };
                    log.lock()
                        .unwrap()
                        .push(format!("{action} {detail}").trim().to_owned());
                }
                format!(
                    "<s:Envelope xmlns:s=\"http://schemas.xmlsoap.org/soap/envelope/\"><s:Body><u:{action}Response>\
                     <CurrentTransportState>{s}</CurrentTransportState><RelTime>0:01:40</RelTime><TrackDuration>0:46:06</TrackDuration>\
                     <CurrentVolume>30</CurrentVolume></u:{action}Response></s:Body></s:Envelope>"
                )
            };
            let _ = write!(
                stream,
                "HTTP/1.1 200 OK\r\nContent-Length: {}\r\n\r\n{reply}",
                reply.len()
            );
        }
    });
    FakeTv { base, actions }
}

fn wait_until(mut f: impl FnMut() -> bool) {
    let deadline = Instant::now() + Duration::from_secs(10);
    while !f() {
        assert!(Instant::now() < deadline, "等太久了");
        thread::sleep(Duration::from_millis(50));
    }
}

#[test]
fn describe_cast_seek_to_start_control_and_stop() {
    let tv = fake_tv();
    let location = format!("{}/description.xml", tv.base);
    let renderer: Renderer = device::parse(&location, &http::get(&location).unwrap().body).unwrap();
    assert_eq!(renderer.name, "假电视");
    let (sender, receiver) = mpsc::channel();
    let status = Arc::new(Mutex::new(Status::default()));
    let media = Media {
        url: "http://phone:1/t/m?u=x".to_owned(),
        mime: "application/vnd.apple.mpegurl",
        title: "片".to_owned(),
        start: 754.0,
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
    let location = format!("{}/description.xml", tv.base);
    let renderer: Renderer = device::parse(&location, &http::get(&location).unwrap().body).unwrap();
    let (sender, receiver) = mpsc::channel();
    let status = Arc::new(Mutex::new(Status::default()));
    let media = Media {
        url: "http://phone:1/t/1".to_owned(),
        mime: "video/mp4",
        title: "第1集".to_owned(),
        start: 0.0,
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
fn unreachable_tv_is_an_error() {
    let renderer = Renderer {
        id: "x".into(),
        name: "x".into(),
        av_transport: "http://127.0.0.1:9/av".into(),
        rendering: None,
    };
    let (_sender, receiver) = mpsc::channel();
    let status = Arc::new(Mutex::new(Status::default()));
    let media = Media {
        url: "http://a/".into(),
        mime: "video/mp4",
        title: "t".into(),
        start: 0.0,
    };
    session::run(renderer, media, receiver, status.clone());
    let s = status.lock().unwrap();
    assert_eq!(s.state, CastState::Error);
    assert!(s.error.is_some());
}
