//! The device description document (a UPnP Device Description): taking out the name, the UDN and the control URLs of AVTransport (playback control) and RenderingControl (volume).

use crate::i18n::tr;
use roxmltree::{Document, Node};

/// A TV that can be cast to.
#[derive(Debug, Clone, PartialEq, Eq)]
pub(super) struct Renderer {
    /// The UDN (`uuid:...`), the device's unique identity.
    pub(super) id: String,
    pub(super) name: String,
    /// The AVTransport control URL (absolute).
    pub(super) av_transport: String,
    /// The RenderingControl control URL; the volume cannot be set without it.
    pub(super) rendering: Option<String>,
}

const AV_TRANSPORT: &str = "urn:schemas-upnp-org:service:AVTransport:";
const RENDERING: &str = "urn:schemas-upnp-org:service:RenderingControl:";

/// Parses the description document `xml` from `location`; `None` without an AVTransport service (which cannot be cast to).
/// Services inside embedded devices (`deviceList`) are looked for too: some TVs put the renderer in a subdevice.
pub(super) fn parse(location: &str, xml: &str) -> Option<Renderer> {
    let doc = Document::parse(xml.trim_start_matches('\u{feff}')).ok()?;
    let root = doc.root_element();
    let base = child_text(root, "URLBase").unwrap_or_else(|| origin(location).to_owned());
    let device = child(root, "device")?;
    let mut av_transport = None;
    let mut rendering = None;
    for service in device.descendants().filter(|n| n.has_tag_name("service")) {
        let kind = child_text(service, "serviceType").unwrap_or_default();
        let Some(url) = child_text(service, "controlURL") else {
            continue;
        };
        let url = absolute(&base, location, &url);
        if kind.starts_with(AV_TRANSPORT) && av_transport.is_none() {
            av_transport = Some(url);
        } else if kind.starts_with(RENDERING) && rendering.is_none() {
            rendering = Some(url);
        }
    }
    Some(Renderer {
        id: child_text(device, "UDN").unwrap_or_else(|| location.to_owned()),
        name: child_text(device, "friendlyName").unwrap_or_else(|| tr!("cast.device_default")),
        av_transport: av_transport?,
        rendering,
    })
}

fn child<'a, 'i>(node: Node<'a, 'i>, tag: &str) -> Option<Node<'a, 'i>> {
    node.children().find(|n| n.has_tag_name(tag))
}

fn child_text(node: Node<'_, '_>, tag: &str) -> Option<String> {
    let text = child(node, tag)?.text()?.trim();
    (!text.is_empty()).then(|| text.to_owned())
}

/// `http://host:port`.
fn origin(url: &str) -> &str {
    let after = url.find("://").map_or(0, |i| i + 3);
    url[after..].find('/').map_or(url, |i| &url[..after + i])
}

/// A control URL may be absolute, a path starting with `/`, or a path relative to the URLBase or to the description document.
fn absolute(base: &str, location: &str, url: &str) -> String {
    if url.starts_with("http://") {
        url.to_owned()
    } else if url.starts_with('/') {
        format!("{}{url}", origin(base))
    } else if base.ends_with('/') {
        format!("{base}{url}")
    } else if base != origin(location) {
        format!("{base}/{url}")
    } else {
        // Relative to the directory of the description document
        let dir = location.rfind('/').map_or(location, |i| &location[..=i]);
        format!("{dir}{url}")
    }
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
        <controlURL>AVTransport/control</controlURL>
      </service>
    </serviceList>
  </device>
</root>"#;

    #[test]
    fn parses_device_description() {
        let r = parse("http://192.168.1.9:49152/dev/description.xml", XML).unwrap();
        assert_eq!(r.id, "uuid:1234-abcd");
        assert_eq!(r.name, "客厅的电视");
        assert_eq!(
            r.av_transport,
            "http://192.168.1.9:49152/dev/AVTransport/control"
        );
        assert_eq!(
            r.rendering.as_deref(),
            Some("http://192.168.1.9:49152/upnp/control/RenderingControl1")
        );
    }

    #[test]
    fn service_in_sub_device_with_url_base() {
        let xml = r#"<root><URLBase>http://10.0.0.5:8080</URLBase><device><friendlyName>盒子</friendlyName>
            <deviceList><device><serviceList><service>
              <serviceType>urn:schemas-upnp-org:service:AVTransport:2</serviceType>
              <controlURL>/av</controlURL></service></serviceList></device></deviceList></device></root>"#;
        let r = parse("http://10.0.0.5:8080/d.xml", xml).unwrap();
        assert_eq!(r.av_transport, "http://10.0.0.5:8080/av");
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
}
