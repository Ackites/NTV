// The fake resource site used for testing on a real device (for scenarios needing a controllable server, such as retrying after a playback error):
// - 8090: the Apple CMS API (every query returning the same film) and the test HLS under /hls/;
// - 8091: the control port, where /down makes HLS requests return 503 and drops the existing connections, /up restores them and /state reports.
import { createServer } from "node:http";
import { createReadStream } from "node:fs";
import { stat } from "node:fs/promises";
import { extname, join, normalize } from "node:path";
import { fileURLToPath } from "node:url";

/** The test HLS directory (generated as docs_zh/testing.md describes), under .nsh and not committed. */
const ROOT = join(fileURLToPath(new URL("..", import.meta.url)), ".nsh", "hls");
const BASE = "http://127.0.0.1:8090";
/** This film's playback URL, the local test HLS by default, and any URL may be passed (a real m3u8 carrying ads, say): node tools/fake-cms.mjs <url>. */
const PLAY_URL = process.argv[2] ?? `${BASE}/hls/index.m3u8`;
let down = false;
const sockets = new Set();

const vod = {
  vod_id: 1,
  type_id: 1,
  type_name: "测试",
  vod_name: "重试测试片",
  vod_pic: "",
  vod_remarks: "HD",
  vod_year: "2026",
  vod_area: "本地",
  vod_director: "",
  vod_actor: "",
  vod_content: "用于真机测试播放出错重试。",
  vod_time: "2026-11-25 09:00:00",
  vod_play_from: "testm3u8",
  vod_play_url: `第1集$${PLAY_URL}`,
};
const api = {
  code: 1,
  msg: "数据列表",
  page: 1,
  pagecount: 1,
  limit: "20",
  total: 1,
  list: [vod],
  class: [{ type_id: 1, type_pid: 0, type_name: "测试" }],
};

const TYPES = { ".m3u8": "application/vnd.apple.mpegurl", ".ts": "video/mp2t" };

const main = createServer(async (req, res) => {
  const url = new URL(req.url, BASE);
  console.log(new Date().toISOString(), down ? "DOWN" : "up", req.method, url.pathname + url.search);
  if (url.pathname.startsWith("/api.php")) {
    res.writeHead(200, { "content-type": "application/json; charset=utf-8" });
    res.end(JSON.stringify(api));
    return;
  }
  if (url.pathname.startsWith("/hls/")) {
    if (down) {
      res.writeHead(503, { connection: "close" });
      res.end();
      return;
    }
    const file = normalize(join(ROOT, url.pathname.slice(5)));
    if (!file.startsWith(ROOT)) {
      res.writeHead(403);
      res.end();
      return;
    }
    // Range is supported (reading a Blu-ray ISO by range, seeking) for a single range only, bytes=a-b / bytes=a-, and read as a stream so a large file never lands in memory whole
    let size;
    try {
      size = (await stat(file)).size;
    } catch {
      res.writeHead(404);
      res.end();
      return;
    }
    const type = TYPES[extname(file)] ?? "application/octet-stream";
    const range = /^bytes=(\d+)-(\d*)$/.exec(req.headers.range ?? "");
    if (range) {
      const start = Number(range[1]);
      const end = range[2] ? Math.min(Number(range[2]), size - 1) : size - 1;
      if (start >= size || start > end) {
        res.writeHead(416, { "content-range": `bytes */${size}` });
        res.end();
        return;
      }
      res.writeHead(206, { "content-type": type, "content-length": end - start + 1, "content-range": `bytes ${start}-${end}/${size}`, "accept-ranges": "bytes" });
      createReadStream(file, { start, end }).pipe(res);
      return;
    }
    res.writeHead(200, { "content-type": type, "content-length": size, "accept-ranges": "bytes" });
    createReadStream(file).pipe(res);
    return;
  }
  res.writeHead(404);
  res.end();
});
main.on("connection", (s) => {
  sockets.add(s);
  s.on("close", () => sockets.delete(s));
});
main.listen(8090, "127.0.0.1");

createServer((req, res) => {
  if (req.url === "/down") {
    down = true;
    // The existing connections are dropped so the player cannot reuse a long connection and bypass the 503
    for (const s of sockets) s.destroy();
  } else if (req.url === "/up") {
    down = false;
  }
  res.end(down ? "down" : "up");
}).listen(8091, "127.0.0.1");

console.log("fake cms on 8090, control on 8091, hls root", ROOT);
