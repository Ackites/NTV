//! Pure unit tests for gateway domain logic (byte ranges, DASH routing/rewriting, HTTP helpers,
//! error classification, and offline validation).

use std::collections::BTreeMap;

use ntv_smb::{Kind, SmbError};
use url::Url;

use crate::{
    gateway::{
        GatewayError,
        dash::{
            authority_of, canonical_dash_upstream_url, dash_proxy_url, parse_dash_route,
            rewrite_dash_base_urls,
        },
        error::UpstreamError,
        http_proto::{
            append_response_header_overrides, content_type_for_name, extract_query_param,
            override_content_type, percent_decode_utf8, sanitize_header_value,
            sanitize_url_filename,
        },
        needs_gateway, open,
        range::{ByteRange, ResolvedRange, parse_content_range, parse_content_range_total},
        relay::{PlannedHttpResponse, ResponsePlan, plan_http_response},
        upstream::{UpstreamResponse, build_request_headers},
    },
    media::{PlayMedia, StreamHint},
    mpv::errors::{MPV_ERROR_LOADING_FAILED, build_error_payload},
};

use super::slice_body;

#[test]
fn byte_range_parses_standard_and_rejects_malformed() {
    assert_eq!(
        ByteRange::parse("bytes=0-99"),
        Some(ByteRange::From {
            first: 0,
            last: Some(99),
        })
    );
    assert_eq!(
        ByteRange::parse("BYTES= 10 - "),
        Some(ByteRange::From {
            first: 10,
            last: None,
        })
    );
    assert_eq!(ByteRange::parse("bytes=-512"), Some(ByteRange::Suffix(512)));
    assert_eq!(
        ByteRange::From {
            first: 5,
            last: Some(15)
        }
        .to_header_value(),
        "bytes=5-15"
    );
    assert_eq!(
        ByteRange::From {
            first: 5,
            last: None
        }
        .to_header_value(),
        "bytes=5-"
    );
    assert_eq!(ByteRange::Suffix(64).to_header_value(), "bytes=-64");

    for unsupported in [
        "",
        "items=0-5",
        "bytes=",
        "bytes=-",
        "bytes=-0",
        "bytes=0-1,2-3",
        "bytes=20-10",
        "bytes=+1-5",
        "bytes=0-9999999999999999999",
        "bytes=abc-def",
    ] {
        assert_eq!(ByteRange::parse(unsupported), None, "{unsupported}");
    }
}

#[test]
fn byte_range_resolves_clamps_and_detects_unsatisfiable() {
    assert_eq!(
        ByteRange::From {
            first: 10,
            last: Some(500),
        }
        .resolve(100),
        Some(ResolvedRange { start: 10, end: 99 })
    );
    assert_eq!(
        ByteRange::From {
            first: 100,
            last: None,
        }
        .resolve(100),
        None
    );
    assert_eq!(
        ByteRange::Suffix(20).resolve(100),
        Some(ResolvedRange { start: 80, end: 99 })
    );
    assert_eq!(
        ByteRange::Suffix(500).resolve(100),
        Some(ResolvedRange { start: 0, end: 99 })
    );
    assert_eq!(ByteRange::Suffix(10).resolve(0), None);
    assert_eq!(
        ByteRange::From {
            first: 0,
            last: None
        }
        .resolve(0),
        None
    );
}

#[test]
fn content_range_parsing_handles_exact_wildcard_and_unsatisfied() {
    let exact = parse_content_range("bytes 10-29/100").unwrap();
    assert_eq!(exact.span, Some((10, 29)));
    assert_eq!(exact.total, Some(100));
    assert_eq!(parse_content_range_total("bytes 10-29/100"), Some(100));

    let wildcard = parse_content_range("bytes 10-29/*").unwrap();
    assert_eq!(wildcard.span, Some((10, 29)));
    assert_eq!(wildcard.total, None);
    assert_eq!(parse_content_range_total("bytes 10-29/*"), None);

    let unsat = parse_content_range("bytes */2048").unwrap();
    assert_eq!(unsat.span, None);
    assert_eq!(unsat.total, Some(2048));
    assert_eq!(parse_content_range_total("bytes */2048"), Some(2048));
    assert_eq!(parse_content_range_total("bytes */*"), None);
}

#[test]
fn dash_url_canonicalization_route_parsing_and_base_url_rewrite() {
    let base = "http://127.0.0.1:41234/tok1";
    let ipv6 = Url::parse("http://[::1]:8080/live/stream.mpd?k=1").unwrap();
    assert_eq!(authority_of(&ipv6).as_deref(), Some("[::1]:8080"));
    assert_eq!(
        canonical_dash_upstream_url(&ipv6).as_deref(),
        Some("http://[::1]:8080/live/stream.mpd?k=1")
    );
    assert_eq!(
        dash_proxy_url(base, &ipv6).as_deref(),
        Some("http://127.0.0.1:41234/tok1/d/http/[::1]:8080/live/stream.mpd?k=1")
    );

    let route = parse_dash_route("/tok1/d/https/CDN.Example:8443/v/init.m4s?a=1", "tok1").unwrap();
    assert_eq!(route.authority, "cdn.example:8443");
    assert_eq!(
        route.upstream_url,
        "https://CDN.Example:8443/v/init.m4s?a=1"
    );
    assert!(!route.is_mpd_ext);

    // Reject non-HTTP schemes and credential/backslash authority smuggling.
    assert_eq!(
        parse_dash_route("/tok1/d/file/etc/passwd", "tok1"),
        Err(403)
    );
    assert_eq!(
        parse_dash_route("/tok1/d/https/good.com@evil.com/a.mpd", "tok1"),
        Err(403)
    );
    assert_eq!(
        parse_dash_route("/tok1/d/https/good.com\\evil.com/a.mpd", "tok1"),
        Err(403)
    );

    let xml = concat!(
        r#"<?xml version="1.0"?>"#,
        r#"<MPD><!-- <BaseURL>https://ignored.example/</BaseURL> -->"#,
        r#"<BaseURL>https://cdn1.example/a/b/?x=1&amp;y=2</BaseURL>"#,
        r#"<Period><BaseURL>relative/path/</BaseURL>"#,
        r#"<BaseURL serviceLocation="alt">http://cdn2.example:8080/c/</BaseURL>"#,
        r#"<BaseURL/></Period></MPD>"#,
    );
    let (rewritten, hosts) = rewrite_dash_base_urls(xml, base);
    assert_eq!(hosts, vec!["cdn1.example", "cdn2.example:8080"]);
    assert!(rewritten.contains("<!-- <BaseURL>https://ignored.example/</BaseURL> -->"));
    assert!(rewritten.contains("<BaseURL>relative/path/</BaseURL>"));
    assert!(rewritten.contains(
        "<BaseURL>http://127.0.0.1:41234/tok1/d/https/cdn1.example/a/b/?x=1&amp;y=2</BaseURL>"
    ));
    assert!(rewritten.contains(
        r#"<BaseURL serviceLocation="alt">http://127.0.0.1:41234/tok1/d/http/cdn2.example:8080/c/</BaseURL>"#
    ));
}

#[test]
fn http_proto_query_decoding_sanitization_and_overrides() {
    // Literal '+' is preserved and '%20' decodes to space (matching cast::rewrite::proxied).
    assert_eq!(
        percent_decode_utf8("http%3A%2F%2Fa%2Fb%20c%2Bd+e.ts"),
        Some("http://a/b c+d+e.ts".to_owned())
    );
    assert_eq!(
        extract_query_param(
            "/tok/s.ts?foo=1&u=https%3A%2F%2Fcdn.a%2F%E7%89%87%201%2B2.ts#frag",
            "u"
        ),
        Some("https://cdn.a/片 1+2.ts".to_owned())
    );
    // Flag parameters lacking '=' before the target key must be skipped, not abort parsing.
    assert_eq!(
        extract_query_param("/tok/s.ts?flag&empty&&u=https%3A%2F%2Fcdn.a%2Fv.ts", "u"),
        Some("https://cdn.a/v.ts".to_owned())
    );
    assert_eq!(
        sanitize_url_filename("smb://nas/share/dir/电影 01.mkv?x=1"),
        "%E7%94%B5%E5%BD%B1%2001.mkv"
    );
    assert_eq!(sanitize_url_filename("https://a.com/.."), "stream.bin");
    assert_eq!(content_type_for_name("movie.MKV?sig=1"), "video/x-matroska");
    assert_eq!(content_type_for_name("seg.m4s"), "video/mp4");
    assert_eq!(sanitize_header_value("ok\r\nX-Evil: 1\0"), "okX-Evil: 1");

    let mut overrides = BTreeMap::new();
    overrides.insert(
        "Content-Type".to_owned(),
        "application/vnd.custom+m3u8\r\n".to_owned(),
    );
    overrides.insert("Content-Length".to_owned(), "999999".to_owned());
    overrides.insert("Connection".to_owned(), "close".to_owned());
    overrides.insert("X-Custom".to_owned(), "val\n1".to_owned());
    assert_eq!(
        override_content_type(Some(&overrides), "application/vnd.apple.mpegurl"),
        "application/vnd.custom+m3u8"
    );
    let mut header_buf = String::new();
    append_response_header_overrides(&mut header_buf, Some(&overrides));
    assert_eq!(header_buf, "X-Custom: val1\r\n");

    // Request headers strip hop-by-hop/Range and supply default UA + identity Accept-Encoding.
    let mut req_headers = BTreeMap::new();
    req_headers.insert("Referer".to_owned(), "https://site.example/play".to_owned());
    req_headers.insert("Range".to_owned(), "bytes=0-1".to_owned());
    req_headers.insert("Host".to_owned(), "spoofed.example".to_owned());
    let built = build_request_headers(
        &req_headers,
        Some(ByteRange::From {
            first: 10,
            last: Some(20),
        }),
    );
    assert_eq!(built.get("referer").unwrap(), "https://site.example/play");
    assert_eq!(built.get("range").unwrap(), "bytes=10-20");
    assert!(built.get("host").is_none());
    assert!(
        built
            .get("user-agent")
            .unwrap()
            .to_str()
            .unwrap()
            .contains("NTV/")
    );
    assert_eq!(built.get("accept-encoding").unwrap(), "identity");
}

#[test]
fn error_classification_matches_mpv_error_contract() {
    let http_json = UpstreamError::HttpStatus(403).to_error_json().unwrap();
    let payload = build_error_payload(
        Some(&http_json),
        MPV_ERROR_LOADING_FAILED,
        "loading failed",
        None,
    );
    assert_eq!(payload["code"], "ERROR_CODE_IO_BAD_HTTP_STATUS");
    assert_eq!(payload["status"], 403);

    let smb_err = UpstreamError::Smb(SmbError::Login);
    assert!(!smb_err.is_transient());
    assert_eq!(smb_err.loopback_http_status().0, 403);
    let smb_json = smb_err.to_error_json().unwrap();
    let smb_payload = build_error_payload(
        Some(&smb_json),
        MPV_ERROR_LOADING_FAILED,
        "loading failed",
        None,
    );
    assert_eq!(smb_payload["code"], "ERROR_CODE_IO_UNSPECIFIED");
    assert!(!smb_payload["reason"].as_str().unwrap().is_empty());

    assert!(UpstreamError::HttpStatus(503).is_transient());
    assert!(!UpstreamError::HttpStatus(404).is_transient());
    assert!(UpstreamError::Timeout("t".into()).is_transient());
    assert!(UpstreamError::Smb(SmbError::Network("drop".into())).is_transient());
    assert!(!UpstreamError::Smb(SmbError::WrongKind(Kind::Directory)).is_transient());
    assert_eq!(UpstreamError::Cancelled.to_error_json(), None);
}

#[test]
fn needs_gateway_and_offline_validation() {
    let hls = PlayMedia {
        url: "https://cdn.example/v/index.m3u8".into(),
        ..Default::default()
    };
    assert!(needs_gateway(&hls));

    let dash = PlayMedia {
        url: "https://cdn.example/v/manifest.mpd".into(),
        ..Default::default()
    };
    assert!(needs_gateway(&dash));

    let smb = PlayMedia {
        url: "smb://nas/movies/a.mkv".into(),
        ..Default::default()
    };
    assert!(needs_gateway(&smb));

    let plain = PlayMedia {
        url: "https://cdn.example/movie.mkv".into(),
        ..Default::default()
    };
    assert!(!needs_gateway(&plain));

    let mut with_resp_hdr = plain.clone();
    with_resp_hdr.response_headers = Some(BTreeMap::from([(
        "Content-Type".to_owned(),
        "video/mp4".to_owned(),
    )]));
    assert!(needs_gateway(&with_resp_hdr));

    // Invalid inputs fail synchronously offline without booting the gateway runtime.
    assert!(matches!(
        open(&PlayMedia {
            url: String::new(),
            ..Default::default()
        }),
        Err(GatewayError::InvalidMedia(_))
    ));
    assert!(matches!(
        open(&PlayMedia {
            url: "smb://user:pass@nas/share/a.mkv".into(),
            ..Default::default()
        }),
        Err(GatewayError::InvalidMedia(_))
    ));
    assert!(matches!(
        open(&PlayMedia {
            url: "rtsp://cam.example/live".into(),
            stream_hint: Some(StreamHint::Hls),
            ..Default::default()
        }),
        Err(GatewayError::InvalidMedia(_))
    ));
}

#[test]
fn plan_http_response_guards_underflow_and_invalid_206_without_length() {
    let mock_resp =
        |status: u16, content_length: Option<u64>, content_range: Option<&str>| UpstreamResponse {
            status,
            effective_url: "https://cdn.example/seg.ts".to_owned(),
            content_length,
            content_range: content_range.map(str::to_owned),
            content_type: None,
            content_encoding: None,
            body: slice_body(Vec::new(), 1),
        };

    // Disagreed Content-Range (0-99/100) for an out-of-bounds request (bytes=200-300) must return
    // 416 Unsatisfiable instead of underflowing `eff_last - first + 1`.
    let resp_oob = mock_resp(206, Some(100), Some("bytes 0-99/100"));
    assert_eq!(
        plan_http_response(
            Some(ByteRange::From {
                first: 200,
                last: Some(300),
            }),
            &resp_oob,
        ),
        ResponsePlan::Unsatisfiable(Some(100))
    );

    // Upstream 206 returning a different valid starting offset (50-99/100) stays consistent without
    // underflowing when `last < up_start`.
    let resp_shifted = mock_resp(206, Some(50), Some("bytes 50-99/100"));
    assert_eq!(
        plan_http_response(
            Some(ByteRange::From {
                first: 10,
                last: Some(40),
            }),
            &resp_shifted,
        ),
        ResponsePlan::Send(PlannedHttpResponse {
            partial: true,
            range_start: 50,
            size: Some(50),
            total: Some(100),
            skip_bytes: 0,
        })
    );

    // Upstream 206 missing both Content-Range and Content-Length at range_start == 0 downgrades to
    // 200 OK (never 206 without Content-Range).
    let resp_no_len = mock_resp(206, None, None);
    assert_eq!(
        plan_http_response(
            Some(ByteRange::From {
                first: 0,
                last: None,
            }),
            &resp_no_len,
        ),
        ResponsePlan::Send(PlannedHttpResponse {
            partial: false,
            range_start: 0,
            size: None,
            total: None,
            skip_bytes: 0,
        })
    );

    // Upstream 206 missing both Content-Range and Content-Length at range_start > 0 is rejected as
    // InvalidUpstream (502) rather than emitting a malformed 206 or lying 200 OK from offset > 0.
    assert!(matches!(
        plan_http_response(
            Some(ByteRange::From {
                first: 10,
                last: None,
            }),
            &resp_no_len,
        ),
        ResponsePlan::InvalidUpstream(_)
    ));
}
