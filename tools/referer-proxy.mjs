// The local proxy used for the step 0 verification: only a request with the right Referer is forwarded to the public HLS test stream and anything else gets a 403.
// Usage: node tools/referer-proxy.mjs and then adb reverse tcp:8899 tcp:8899.
// The playback URL: http://127.0.0.1:8899/x36xhzz/x36xhzz.m3u8 (mux's Big Buck Bunny test stream).
import http from "node:http";
import https from "node:https";

const PORT = 8899;
const REFERER = "https://ntv.test/";
const UPSTREAM = "https://test-streams.mux.dev";

http
  .createServer((req, res) => {
    const ok = req.headers.referer === REFERER;
    console.log(`${ok ? "PASS" : "DENY"} ${req.url} referer=${req.headers.referer ?? "-"} ua=${req.headers["user-agent"] ?? "-"}`);
    if (!ok) {
      res.writeHead(403, { "content-type": "text/plain" });
      res.end("forbidden: missing referer");
      return;
    }
    https
      .get(UPSTREAM + req.url, (up) => {
        res.writeHead(up.statusCode ?? 502, { "content-type": up.headers["content-type"] ?? "application/octet-stream" });
        up.pipe(res);
      })
      .on("error", (err) => {
        res.writeHead(502, { "content-type": "text/plain" });
        res.end(String(err));
      });
  })
  .listen(PORT, "127.0.0.1", () => console.log(`referer-proxy listening on http://127.0.0.1:${PORT}`));
