// A fake TV (a DLNA media renderer) for verifying casting on a real device (see docs_zh/testing.md):
// - it answers SSDP M-SEARCH (multicast 239.255.255.250:1900) and serves the description document and the SOAP control on an HTTP port (8092 by default);
// - on SetAVTransportURI it fetches the URL like a TV, the playlist (following sub-playlists level by level) and the first segment, printing what it got;
// - when the URL belongs to the casting proxy on the phone (an internal address such as 10.0.2.15 in the emulator, which the PC cannot reach) it runs `adb forward` for the same port and connects to 127.0.0.1 instead;
// - every 10 seconds it prints how many status queries arrived (whether the phone still polls the TV with the screen off and in the background);
// - the duration comes from the playlist and FAKE_DLNA_DURATION (seconds) shortens it, stopping at the end like a TV finishing an episode (to test casting the next one automatically).
// Usage: node tools/fake-dlna.mjs [HTTP port]; the device comes from NTV_ADB_SERIAL (127.0.0.1:16448 by default).
import { execFileSync } from "node:child_process";
import dgram from "node:dgram";
import http from "node:http";
import os from "node:os";

const PORT = Number(process.argv[2] ?? 8092);
const SERIAL = process.env.NTV_ADB_SERIAL ?? "127.0.0.1:16448";
const ADB = `${process.env.ANDROID_HOME}/platform-tools/adb`;
const UDN = "uuid:ntv-fake-dlna-0001";
const DURATION = Number(process.env.FAKE_DLNA_DURATION ?? 0);
const state = { transport: "NO_MEDIA_PRESENT", position: 0, duration: 0, volume: 30, uri: "" };
/** The status queries received in the last 10 seconds (GetTransportInfo / GetPositionInfo). */
let polls = 0;
const log = (...a) => console.log(new Date().toISOString().slice(11, 19), ...a);

// ---------------------------------------------------------------- SSDP
const ssdp = dgram.createSocket({ type: "udp4", reuseAddr: true });
ssdp.on("message", (msg, from) => {
  const text = msg.toString();
  if (!text.startsWith("M-SEARCH")) return;
  const st = /^ST:\s*(.+)$/im.exec(text)?.[1]?.trim() ?? "";
  log(`M-SEARCH 来自 ${from.address}:${from.port} ST=${st}`);
  // The address in the answer: 10.0.2.2 when the caller is the emulator (10.0.2.x), that being the host as the emulator sees it
  const host = from.address.startsWith("10.0.2.") ? "10.0.2.2" : localAddressFor(from.address);
  const reply = [
    "HTTP/1.1 200 OK",
    "CACHE-CONTROL: max-age=1800",
    `LOCATION: http://${host}:${PORT}/description.xml`,
    `ST: ${st}`,
    `USN: ${UDN}::${st}`,
    "EXT:",
    "",
    "",
  ].join("\r\n");
  ssdp.send(reply, from.port, from.address);
});
ssdp.bind(1900, () => {
  for (const addr of Object.values(os.networkInterfaces()).flat()) {
    if (addr?.family === "IPv4" && !addr.internal) {
      try {
        ssdp.addMembership("239.255.255.250", addr.address);
      } catch {}
    }
  }
  log("SSDP 已在 1900 上监听");
});

function localAddressFor(remote) {
  const prefix = remote.split(".").slice(0, 3).join(".");
  const addr = Object.values(os.networkInterfaces()).flat().find((a) => a?.family === "IPv4" && a.address.startsWith(prefix));
  return addr?.address ?? "127.0.0.1";
}

// ---------------------------------------------------------------- HTTP: the description document and SOAP
const DESCRIPTION = `<?xml version="1.0"?>
<root xmlns="urn:schemas-upnp-org:device-1-0"><specVersion><major>1</major><minor>0</minor></specVersion>
<device><deviceType>urn:schemas-upnp-org:device:MediaRenderer:1</deviceType><friendlyName>假电视（PC）</friendlyName><UDN>${UDN}</UDN>
<serviceList>
<service><serviceType>urn:schemas-upnp-org:service:AVTransport:1</serviceType><serviceId>urn:upnp-org:serviceId:AVTransport</serviceId><controlURL>/av</controlURL><eventSubURL>/av/e</eventSubURL><SCPDURL>/av.xml</SCPDURL></service>
<service><serviceType>urn:schemas-upnp-org:service:RenderingControl:1</serviceType><serviceId>urn:upnp-org:serviceId:RenderingControl</serviceId><controlURL>/rc</controlURL><eventSubURL>/rc/e</eventSubURL><SCPDURL>/rc.xml</SCPDURL></service>
</serviceList></device></root>`;

const clock = (s) => `${Math.floor(s / 3600)}:${String(Math.floor(s / 60) % 60).padStart(2, "0")}:${String(Math.floor(s % 60)).padStart(2, "0")}`;
const unclock = (t) => t.split(":").reduce((a, b) => a * 60 + Number(b), 0);
const arg = (body, tag) => new RegExp(`<${tag}>([\\s\\S]*?)</${tag}>`).exec(body)?.[1] ?? "";
const unescape = (s) => s.replace(/&lt;/g, "<").replace(/&gt;/g, ">").replace(/&quot;/g, '"').replace(/&amp;/g, "&");

setInterval(() => {
  if (state.transport !== "PLAYING") return;
  state.position = Math.min(state.position + 1, state.duration || Infinity);
  if (state.duration > 0 && state.position >= state.duration) {
    state.transport = "STOPPED";
    log("播完了");
  }
}, 1000);

setInterval(() => {
  if (polls > 0) log(`10 秒内状态查询 ${polls} 次（${state.transport} ${clock(state.position)}）`);
  polls = 0;
}, 10_000);

http
  .createServer((req, res) => {
    let body = "";
    req.on("data", (c) => (body += c));
    req.on("end", () => {
      if (req.method === "GET" && req.url === "/description.xml") {
        log("取描述文档");
        res.writeHead(200, { "Content-Type": "text/xml" }).end(DESCRIPTION);
        return;
      }
      const action = (req.headers.soapaction ?? "").replace(/"/g, "").split("#")[1] ?? "";
      let out = "";
      switch (action) {
        case "SetAVTransportURI":
          state.uri = unescape(arg(body, "CurrentURI"));
          state.transport = "TRANSITIONING";
          state.position = 0;
          log(`投放：${state.uri}`);
          void fetchLikeTv(state.uri);
          break;
        case "Play":
          state.transport = "PLAYING";
          log("播放");
          break;
        case "Pause":
          state.transport = "PAUSED_PLAYBACK";
          log("暂停");
          break;
        case "Stop":
          state.transport = "STOPPED";
          log("停止");
          break;
        case "Seek":
          state.position = unclock(arg(body, "Target"));
          log(`跳到 ${arg(body, "Target")}`);
          break;
        case "SetVolume":
          state.volume = Number(arg(body, "DesiredVolume"));
          log(`音量 ${state.volume}`);
          break;
        case "GetTransportInfo":
          polls += 1;
          out = `<CurrentTransportState>${state.transport}</CurrentTransportState><CurrentTransportStatus>OK</CurrentTransportStatus>`;
          break;
        case "GetPositionInfo":
          out = `<Track>1</Track><TrackDuration>${clock(state.duration)}</TrackDuration><RelTime>${clock(state.position)}</RelTime>`;
          break;
        case "GetVolume":
          out = `<CurrentVolume>${state.volume}</CurrentVolume>`;
          break;
        default:
          log(`没处理的请求 ${req.method} ${req.url} ${action}`);
      }
      const svc = req.url === "/rc" ? "RenderingControl" : "AVTransport";
      res
        .writeHead(200, { "Content-Type": 'text/xml; charset="utf-8"' })
        .end(
          `<?xml version="1.0"?><s:Envelope xmlns:s="http://schemas.xmlsoap.org/soap/envelope/"><s:Body><u:${action}Response xmlns:u="urn:schemas-upnp-org:service:${svc}:1">${out}</u:${action}Response></s:Body></s:Envelope>`,
        );
    });
  })
  .listen(PORT, () => log(`描述文档与控制在 http://0.0.0.0:${PORT}`));

// ---------------------------------------------------------------- Fetching like a TV
/** The internal address of the phone's proxy is unreachable from the PC, so adb forwards the same port and it connects locally. */
function reachable(url) {
  const u = new URL(url);
  if (!/^(10\.|192\.168\.|172\.)/.test(u.hostname) || u.hostname === localAddressFor(u.hostname)) return url;
  try {
    execFileSync(ADB, ["-s", SERIAL, "forward", `tcp:${u.port}`, `tcp:${u.port}`]);
  } catch (e) {
    log(`adb forward 失败：${e.message}`);
  }
  u.hostname = "127.0.0.1";
  return u.toString();
}

async function fetchLikeTv(url, depth = 0) {
  try {
    const target = reachable(url);
    const r = await fetch(target, { signal: AbortSignal.timeout(20000) });
    const text = await r.text();
    if (!text.startsWith("#EXTM3U")) {
      log(`  取到 ${r.status} ${r.headers.get("content-type")} ${text.length} 字节（不是播放列表）`);
      return;
    }
    const lines = text.split("\n").filter((l) => l && !l.startsWith("#"));
    const extinf = text.split("\n").filter((l) => l.startsWith("#EXTINF")).length;
    const seconds = text.split("\n").filter((l) => l.startsWith("#EXTINF")).reduce((a, l) => a + parseFloat(l.slice(8)), 0);
    log(`  ${"  ".repeat(depth)}列表 ${r.status}：${extinf} 个分片、${Math.round(seconds)} 秒、分隔 ${(text.match(/#EXT-X-DISCONTINUITY/g) ?? []).length}`);
    if (text.includes("#EXT-X-STREAM-INF")) {
      log(`  ${"  ".repeat(depth)}子列表：${lines[0]}`);
      return fetchLikeTv(new URL(lines[0], target).toString(), depth + 1);
    }
    if (seconds > 0) {
      state.duration = DURATION || Math.round(seconds);
      state.transport = "PLAYING";
    }
    const first = new URL(lines[0], target).toString();
    const direct = !first.includes("/s?u=");
    const seg = await fetch(reachable(first), { signal: AbortSignal.timeout(20000) });
    const bytes = (await seg.arrayBuffer()).byteLength;
    log(`  ${"  ".repeat(depth)}第一个分片（${direct ? "直连 CDN" : "经手机中转"}）${seg.status}：${bytes} 字节 ${first.slice(0, 100)}`);
  } catch (e) {
    log(`  取 ${url} 失败：${e.message}`);
  }
}
