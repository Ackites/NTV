//! The device description document (a UPnP Device Description): taking out the name, the UDN,
//! the control URLs of AVTransport (playback control) and RenderingControl (volume), and the
//! AVTransport SCPD `TransportPlaySpeed` allowed playback speed list.

use std::time::Duration;

use roxmltree::{Document, Node};
use url::Url;

use super::http;
use crate::i18n::tr;

/// Short best-effort timeout when querying an AVTransport SCPD document on the LAN.
const SCPD_TIMEOUT: Duration = Duration::from_millis(1500);

/// Practical forward playback speed range exposed to the player UI.
const MIN_PLAY_SPEED: f64 = 0.25;
const MAX_PLAY_SPEED: f64 = 4.0;
const SPEED_EPSILON: f64 = 1e-3;

/// A TV that can be cast to.
#[derive(Debug, Clone, PartialEq)]
pub(super) struct Renderer {
    /// The UDN (`uuid:...`), the device's unique identity.
    pub(super) id: String,
    pub(super) name: String,
    /// The AVTransport control URL (absolute).
    pub(super) av_transport: String,
    /// The RenderingControl control URL; the volume cannot be set without it.
    pub(super) rendering: Option<String>,
    /// The AVTransport service description (`SCPDURL`) for probing `TransportPlaySpeed`.
    pub(super) av_scpd: Option<String>,
    /// Advertised `(numeric_rate, wire_token)` pairs for `AVTransport#Play(Speed=...)`, sorted ascending and always including `(1.0, "1")`.
    pub(super) speed_modes: Vec<(f64, String)>,
}

impl Renderer {
    /// Supported numeric playback speed multipliers sorted ascending (always includes `1.0`).
    pub(super) fn supported_speeds(&self) -> Vec<f64> {
        if self.speed_modes.is_empty() {
            return vec![1.0];
        }
        self.speed_modes.iter().map(|(rate, _)| *rate).collect()
    }

    /// Whether `rate` matches an advertised playback speed of this renderer.
    pub(super) fn supports_speed(&self, rate: f64) -> bool {
        self.speed_modes
            .iter()
            .any(|(r, _)| (*r - rate).abs() < SPEED_EPSILON)
    }

    /// Exact `Speed` wire string advertised by the renderer (e.g. `"1/2"` or `"1.5"`), or a formatted fallback.
    pub(super) fn speed_token(&self, rate: f64) -> String {
        self.speed_modes
            .iter()
            .find(|(r, _)| (*r - rate).abs() < SPEED_EPSILON)
            .map(|(_, token)| token.clone())
            .unwrap_or_else(|| format_speed(rate))
    }
}

const AV_TRANSPORT: &str = "urn:schemas-upnp-org:service:AVTransport:";
const RENDERING: &str = "urn:schemas-upnp-org:service:RenderingControl:";

/// Parses the description document `xml` from `location`; `None` without an AVTransport service (which cannot be cast to).
/// Services inside embedded devices (`deviceList`) are looked for too: some TVs put the renderer in a subdevice.
pub(super) fn parse(location: &str, xml: &str) -> Option<Renderer> {
    let doc = Document::parse(xml.trim_start_matches('\u{feff}')).ok()?;
    let root = doc.root_element();
    // Ensure a URLBase without a trailing slash still resolves relative controlURL paths beneath it.
    let base = child_text(root, "URLBase")
        .and_then(|mut b| {
            if !b.ends_with('/') {
                b.push('/');
            }
            Url::parse(&b).ok()
        })
        .or_else(|| Url::parse(location).ok())?;
    let device = child(root, "device")?;
    let mut av_transport = None;
    let mut av_scpd = None;
    let mut rendering = None;
    for service in device.descendants().filter(|n| n.has_tag_name("service")) {
        let kind = child_text(service, "serviceType").unwrap_or_default();
        let Some(url) = child_text(service, "controlURL").and_then(|u| base.join(&u).ok()) else {
            continue;
        };
        if kind.starts_with(AV_TRANSPORT) && av_transport.is_none() {
            av_transport = Some(url.into());
            av_scpd = child_text(service, "SCPDURL")
                .and_then(|u| base.join(&u).ok())
                .map(String::from);
        } else if kind.starts_with(RENDERING) && rendering.is_none() {
            rendering = Some(url.into());
        }
    }
    Some(Renderer {
        id: child_text(device, "UDN").unwrap_or_else(|| location.to_owned()),
        name: child_text(device, "friendlyName").unwrap_or_else(|| tr!("cast.device_default")),
        av_transport: av_transport?,
        rendering,
        av_scpd,
        speed_modes: default_speed_modes(),
    })
}

/// Fetches the AVTransport SCPD document (best-effort, short timeout) and parses `TransportPlaySpeed` values.
pub(super) fn fetch_speed_modes(scpd_url: &str) -> Vec<(f64, String)> {
    http::get_with_timeout(scpd_url, SCPD_TIMEOUT)
        .ok()
        .filter(|r| r.status == 200)
        .map(|r| parse_speed_modes(&r.body))
        .unwrap_or_else(default_speed_modes)
}

/// Parses `<stateVariable><name>TransportPlaySpeed</name><allowedValueList>...</allowedValueList>` from SCPD XML.
///
/// Always includes `(1.0, "1")` (or the device's own `1` token), keeps positive finite rates within `[0.25, 4.0]`,
/// deduplicates equivalent values (e.g. `"1/2"` and `"0.5"`), and sorts ascending.
pub(super) fn parse_speed_modes(scpd_xml: &str) -> Vec<(f64, String)> {
    let Ok(doc) = Document::parse(scpd_xml.trim_start_matches('\u{feff}')) else {
        return default_speed_modes();
    };
    let mut modes: Vec<(f64, String)> = Vec::new();
    for var in doc
        .descendants()
        .filter(|n| n.has_tag_name("stateVariable"))
    {
        if child_text(var, "name").as_deref() != Some("TransportPlaySpeed") {
            continue;
        }
        let Some(list) = child(var, "allowedValueList") else {
            continue;
        };
        for item in list.children().filter(|n| n.has_tag_name("allowedValue")) {
            let Some(raw) = item.text().map(str::trim).filter(|s| !s.is_empty()) else {
                continue;
            };
            let Some(rate) = parse_speed_value(raw) else {
                continue;
            };
            if !(MIN_PLAY_SPEED..=MAX_PLAY_SPEED).contains(&rate) {
                continue;
            }
            if !modes.iter().any(|(r, _)| (*r - rate).abs() < SPEED_EPSILON) {
                modes.push((normalize_speed(rate), raw.to_owned()));
            }
        }
    }
    if !modes.iter().any(|(r, _)| (*r - 1.0).abs() < SPEED_EPSILON) {
        modes.push((1.0, "1".to_owned()));
    }
    modes.sort_by(|a, b| a.0.total_cmp(&b.0));
    modes
}

/// Parses a UPnP `TransportPlaySpeed` string (decimal like `"1.5"` or rational fraction like `"1/2"`, `"3/2"`).
pub(super) fn parse_speed_value(raw: &str) -> Option<f64> {
    let trimmed = raw.trim();
    if trimmed.is_empty() {
        return None;
    }
    let val = if let Some((num, den)) = trimmed.split_once('/') {
        let n = num.trim().parse::<f64>().ok()?;
        let d = den.trim().parse::<f64>().ok()?;
        if !n.is_finite() || !d.is_finite() || d == 0.0 {
            return None;
        }
        n / d
    } else {
        trimmed.parse::<f64>().ok()?
    };
    (val.is_finite() && val > 0.0).then_some(normalize_speed(val))
}

/// Formats a positive speed multiplier cleanly without trailing zeroes (`1.0 -> "1"`, `1.5 -> "1.5"`, `1.25 -> "1.25"`).
pub(super) fn format_speed(rate: f64) -> String {
    if !rate.is_finite() || rate <= 0.0 {
        return "1".to_owned();
    }
    let rounded = (rate * 100.0).round() / 100.0;
    if (rounded.fract()).abs() < 1e-6 {
        format!("{}", rounded as u64)
    } else {
        let s = format!("{rounded:.2}");
        s.trim_end_matches('0').trim_end_matches('.').to_owned()
    }
}

pub(super) fn default_speed_modes() -> Vec<(f64, String)> {
    vec![(1.0, "1".to_owned())]
}

fn normalize_speed(rate: f64) -> f64 {
    (rate * 1000.0).round() / 1000.0
}

fn child<'a, 'i>(node: Node<'a, 'i>, tag: &str) -> Option<Node<'a, 'i>> {
    node.children().find(|n| n.has_tag_name(tag))
}

fn child_text(node: Node<'_, '_>, tag: &str) -> Option<String> {
    let text = child(node, tag)?.text()?.trim();
    (!text.is_empty()).then(|| text.to_owned())
}

#[cfg(test)]
mod tests {
    use super::*;

    const XML: &str = r#"<?xml version="1.0"?>
<root xmlns="urn:schemas-upnp-org:device-1-0">
  <specVersion><major>1</major><minor>0</minor></specVersion>
  <device>
    <deviceType>urn:schemas-upnp-org:device:MediaRenderer:1</deviceType>
    <friendlyName>客厅的电视</friendlyName>
    <UDN>uuid:1234-abcd</UDN>
    <serviceList>
      <service>
        <serviceType>urn:schemas-upnp-org:service:RenderingControl:1</serviceType>
        <controlURL>/upnp/control/RenderingControl1</controlURL>
      </service>
      <service>
        <serviceType>urn:schemas-upnp-org:service:AVTransport:1</serviceType>
        <SCPDURL>AVTransport/scpd.xml</SCPDURL>
        <controlURL>AVTransport/control</controlURL>
      </service>
    </serviceList>
  </device>
</root>"#;

    #[test]
    fn parses_device_description_and_scpd_url() {
        let r = parse("http://192.168.1.9:49152/dev/description.xml", XML).unwrap();
        assert_eq!(r.id, "uuid:1234-abcd");
        assert_eq!(r.name, "客厅的电视");
        assert_eq!(
            r.av_transport,
            "http://192.168.1.9:49152/dev/AVTransport/control"
        );
        assert_eq!(
            r.av_scpd.as_deref(),
            Some("http://192.168.1.9:49152/dev/AVTransport/scpd.xml")
        );
        assert_eq!(
            r.rendering.as_deref(),
            Some("http://192.168.1.9:49152/upnp/control/RenderingControl1")
        );
        assert_eq!(r.supported_speeds(), vec![1.0]);
    }

    #[test]
    fn service_in_sub_device_with_url_base() {
        let xml = r#"<root><URLBase>http://10.0.0.5:8080</URLBase><device><friendlyName>盒子</friendlyName>
            <deviceList><device><serviceList><service>
              <serviceType>urn:schemas-upnp-org:service:AVTransport:2</serviceType>
              <SCPDURL>/scpd/av.xml</SCPDURL>
              <controlURL>/av</controlURL></service></serviceList></device></deviceList></device></root>"#;
        let r = parse("http://10.0.0.5:8080/d.xml", xml).unwrap();
        assert_eq!(r.av_transport, "http://10.0.0.5:8080/av");
        assert_eq!(
            r.av_scpd.as_deref(),
            Some("http://10.0.0.5:8080/scpd/av.xml")
        );
        assert_eq!(r.rendering, None);
        assert_eq!(r.id, "http://10.0.0.5:8080/d.xml");
    }

    #[test]
    fn missing_av_transport_or_not_xml() {
        let xml = r#"<root><device><friendlyName>音箱</friendlyName><serviceList><service>
            <serviceType>urn:schemas-upnp-org:service:ContentDirectory:1</serviceType><controlURL>/cd</controlURL>
            </service></serviceList></device></root>"#;
        assert_eq!(parse("http://a/d.xml", xml), None);
        assert_eq!(parse("http://a/d.xml", "<html>"), None);
    }

    #[test]
    fn parses_scpd_transport_play_speed_decimals_and_fractions() {
        let scpd = r#"<?xml version="1.0"?>
<scpd xmlns="urn:schemas-upnp-org:service-1-0">
  <serviceStateTable>
    <stateVariable sendEvents="no">
      <name>TransportPlaySpeed</name>
      <dataType>string</dataType>
      <allowedValueList>
        <allowedValue>-2</allowedValue>
        <allowedValue>1/2</allowedValue>
        <allowedValue>0.5</allowedValue>
        <allowedValue>3/4</allowedValue>
        <allowedValue>1</allowedValue>
        <allowedValue>1.25</allowedValue>
        <allowedValue>1.5</allowedValue>
        <allowedValue>2</allowedValue>
        <allowedValue>16</allowedValue>
      </allowedValueList>
    </stateVariable>
  </serviceStateTable>
</scpd>"#;
        let modes = parse_speed_modes(scpd);
        assert_eq!(
            modes,
            vec![
                (0.5, "1/2".to_owned()),
                (0.75, "3/4".to_owned()),
                (1.0, "1".to_owned()),
                (1.25, "1.25".to_owned()),
                (1.5, "1.5".to_owned()),
                (2.0, "2".to_owned()),
            ]
        );
        // Invalid or missing SCPD falls back cleanly to 1x only.
        assert_eq!(parse_speed_modes("<not-xml"), vec![(1.0, "1".to_owned())]);
        assert_eq!(
            parse_speed_modes("<scpd><serviceStateTable/></scpd>"),
            vec![(1.0, "1".to_owned())]
        );
    }
}
