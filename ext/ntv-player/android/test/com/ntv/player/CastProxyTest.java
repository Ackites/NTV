package com.ntv.player;

import static com.ntv.player.TestRunner.check;

import android.net.Uri;
import androidx.media3.common.C;
import androidx.media3.datasource.DataSource;
import androidx.media3.datasource.DataSpec;
import androidx.media3.datasource.TransferListener;
import java.io.BufferedInputStream;
import java.io.ByteArrayOutputStream;
import java.io.IOException;
import java.io.InputStream;
import java.io.OutputStream;
import java.net.Socket;
import java.nio.charset.StandardCharsets;
import java.util.Arrays;
import java.util.Collections;
import java.util.HashMap;
import java.util.LinkedHashMap;
import java.util.List;
import java.util.Locale;
import java.util.Map;
import java.util.concurrent.ConcurrentHashMap;
import java.util.concurrent.atomic.AtomicInteger;
import java.util.concurrent.atomic.AtomicReference;

/**
 * End-to-end loopback HTTP/1.1 JVM tests for {@link CastProxy}:
 * <ul>
 *   <li>{@code /sub/{index}.srt}: {@code GET}, {@code HEAD}, RFC 9110 {@code Range} ({@code 206}/{@code 416}),
 *       {@code Content-Type: text/srt; charset=utf-8}, {@code transferMode.dlna.org: Background}, CORS, and session caching;
 *   <li>{@code CaptionInfo.sec} header emission and dynamic runtime toggling via {@link CastProxy#setActiveSubtitle(int)}
 *       on both single-file {@code relay()} and HLS {@code playlist()} responses;
 *   <li>Strict subtitle header isolation (Quark subtitle inherits video {@code Cookie}/{@code Referer}/{@code User-Agent};
 *       Stremio {@code isolateHeaders: true} NEVER leaks video credentials; custom-header subtitle sends only its own headers);
 *   <li>{@code Content-Disposition} and query-param MKV MIME detection (fixing Quark {@code application/octet-stream} mislabeling)
 *       and clean {@code 404} handling for bitmap/unsupported subtitles.
 * </ul>
 */
public final class CastProxyTest {
    public static void main(String[] args) throws Exception {
        TestRunner.run(CastProxyTest.class, false);
    }

    /** {@code /sub/{index}.srt} serves UTF-8 SRT for GET/HEAD/Range/suffix/416 and caches across requests. */
    public void testSubtitleRouteSupportsGetHeadRangeCachingAndBitmap404() throws Exception {
        String rawAss = "[Script Info]\nDialogue: 0,0:00:01.00,0:00:03.00,Default,,0,0,0,,你好电视";
        byte[] convertedSrt = "1\n00:00:01,000 --> 00:00:03,000\n你好电视\n".getBytes(StandardCharsets.UTF_8);

        String videoUrl = "https://pan.quark.cn/download/video?auth=1";
        String subAssUrl = "https://pan.quark.cn/download/sub0?auth=1";
        String subSupUrl = "https://pan.quark.cn/download/sub1.sup";

        Map<String, String> videoHeaders = new LinkedHashMap<>();
        videoHeaders.put("Cookie", "quark=secret");
        videoHeaders.put("Referer", "https://pan.quark.cn/");

        List<Media.Subtitle> subs = Arrays.asList(
                new Media.Subtitle(subAssUrl, "中文", "zh-Hans", "ass", Collections.emptyMap(), false),
                new Media.Subtitle(subSupUrl, "PGS", "eng", "sup", Collections.emptyMap(), false));
        Media media = new Media(videoUrl, videoHeaders, "fid:100", 4, true, 0, subs, "auto", false, Collections.emptyMap());

        AtomicInteger subOpens = new AtomicInteger();
        MockCastBackend backend = new MockCastBackend();
        backend.putMedia(videoUrl, new byte[] {1, 2, 3, 4}, Collections.emptyMap());
        backend.putSub(subAssUrl, rawAss.getBytes(StandardCharsets.UTF_8), "text/plain", subOpens);
        backend.putSub(subSupUrl, new byte[] {'P', 'G', 0, 1, 2}, "application/pgs", new AtomicInteger());
        backend.setPreparedSubtitle(subAssUrl, convertedSrt);
        backend.setPreparedSubtitle(subSupUrl, null); // Bitmap returns null from Rust JNI

        String base = CastProxy.openForTest(media, true, "s", 0, backend);
        try {
            Uri baseUri = Uri.parse(base);
            String sid = baseUri.getPathSegments().get(0);
            try (Socket sock = new Socket("127.0.0.1", baseUri.getPort())) {
                sock.setSoTimeout(5_000);
                OutputStream out = sock.getOutputStream();
                BufferedInputStream in = new BufferedInputStream(sock.getInputStream());

                // 1. GET /sid/sub/0.srt -> 200 OK with DLNA Background header & UTF-8 SRT body.
                HttpResp get = request(out, in, "GET", "/" + sid + "/sub/0.srt", "127.0.0.1:" + baseUri.getPort(), null, true);
                check(get.status == 200, "GET sub status: " + get.status);
                check("text/srt; charset=utf-8".equals(get.header("content-type")), "CT: " + get.header("content-type"));
                check("Background".equals(get.header("transfermode.dlna.org")), "transferMode: " + get.header("transfermode.dlna.org"));
                check("*".equals(get.header("access-control-allow-origin")), "CORS missing");
                check("bytes".equals(get.header("accept-ranges")), "Accept-Ranges missing");
                check(Arrays.equals(convertedSrt, get.body), "SRT body mismatch");
                check(subOpens.get() == 1, "expected 1 upstream fetch, got " + subOpens.get());

                // 2. HEAD /sid/sub/0.srt -> hits cache (0 extra opens!), empty body, exact Content-Length.
                HttpResp head = request(out, in, "HEAD", "/" + sid + "/sub/0.srt", null, true);
                check(head.status == 200, "HEAD sub status: " + head.status);
                check(String.valueOf(convertedSrt.length).equals(head.header("content-length")),
                        "HEAD Content-Length: " + head.header("content-length"));
                check(head.body.length == 0, "HEAD must not send body");
                check(subOpens.get() == 1, "HEAD must hit session cache, opens=" + subOpens.get());

                // 3. Range: bytes=0-9 -> 206 Partial Content with exact Content-Range.
                HttpResp partial = request(out, in, "GET", "/" + sid + "/sub/0.srt", "bytes=0-9", true);
                check(partial.status == 206, "Range status: " + partial.status);
                check(("bytes 0-9/" + convertedSrt.length).equals(partial.header("content-range")),
                        "Range Content-Range: " + partial.header("content-range"));
                check(Arrays.equals(Arrays.copyOfRange(convertedSrt, 0, 10), partial.body), "Range body mismatch");
                check(subOpens.get() == 1, "Range must hit session cache, opens=" + subOpens.get());

                // 4. Suffix range: bytes=-5 -> last 5 bytes.
                HttpResp suffix = request(out, in, "GET", "/" + sid + "/sub/0.srt", "bytes=-5", true);
                check(suffix.status == 206, "Suffix status: " + suffix.status);
                check(Arrays.equals(Arrays.copyOfRange(convertedSrt, convertedSrt.length - 5, convertedSrt.length), suffix.body),
                        "Suffix body mismatch");
            }

            // 5. Out-of-bounds Range -> 416 Range Not Satisfiable.
            try (Socket sock = new Socket("127.0.0.1", baseUri.getPort())) {
                sock.setSoTimeout(5_000);
                HttpResp oob = request(sock.getOutputStream(), new BufferedInputStream(sock.getInputStream()),
                        "GET", "/" + sid + "/sub/0.srt", "bytes=9999-", false);
                check(oob.status == 416, "Expected 416, got " + oob.status);
                check(("bytes */" + convertedSrt.length).equals(oob.header("content-range")),
                        "416 Content-Range: " + oob.header("content-range"));
            }

            // 6. Bitmap subtitle (prepareSubtitle -> null) returns 404 cleanly.
            try (Socket sock = new Socket("127.0.0.1", baseUri.getPort())) {
                sock.setSoTimeout(5_000);
                HttpResp bmp = request(sock.getOutputStream(), new BufferedInputStream(sock.getInputStream()),
                        "GET", "/" + sid + "/sub/1.srt", null, false);
                check(bmp.status == 404, "Expected 404 for bitmap sub, got " + bmp.status);
            }

            // 7. Invalid / out-of-range subtitle path returns 404.
            try (Socket sock = new Socket("127.0.0.1", baseUri.getPort())) {
                sock.setSoTimeout(5_000);
                HttpResp missing = request(sock.getOutputStream(), new BufferedInputStream(sock.getInputStream()),
                        "GET", "/" + sid + "/sub/9.srt", null, false);
                check(missing.status == 404, "Expected 404 for out-of-range sub, got " + missing.status);
            }
        } finally {
            CastProxy.close();
        }
    }

    /** Verifies Quark vs Stremio subtitle header isolation (never leaking video credentials to isolated subtitles). */
    public void testSubtitleHeaderIsolationQuarkVsStremio() throws Exception {
        String videoUrl = "https://pan.quark.cn/download/movie.mkv";
        String quarkSubUrl = "https://pan.quark.cn/download/sub_quark";
        String stremioSubUrl = "https://opensubtitles-v3.strem.io/sub/12345.srt";
        String customSubUrl = "https://subs.example/custom.srt";

        Map<String, String> videoHeaders = new LinkedHashMap<>();
        videoHeaders.put("Cookie", "__puus=supersecret");
        videoHeaders.put("Referer", "https://pan.quark.cn/");
        videoHeaders.put("User-Agent", "QuarkPC/3.0");

        Map<String, String> customHeaders = Collections.singletonMap("X-Sub-Token", "sub-only");

        List<Media.Subtitle> subs = Arrays.asList(
                new Media.Subtitle(quarkSubUrl, "Quark", "zh", "srt", Collections.emptyMap(), false),
                new Media.Subtitle(stremioSubUrl, "Stremio", "en", "auto", Collections.emptyMap(), true),
                new Media.Subtitle(customSubUrl, "Custom", "ja", "srt", customHeaders, false));
        Media media = new Media(videoUrl, videoHeaders, "fid:200", 4, true, 0, subs, "auto", false, Collections.emptyMap());

        byte[] srt = "1\n00:00:01,000 --> 00:00:02,000\nOK\n".getBytes(StandardCharsets.UTF_8);
        MockCastBackend backend = new MockCastBackend();
        backend.putSub(quarkSubUrl, srt, "text/srt", new AtomicInteger());
        backend.putSub(stremioSubUrl, srt, "text/srt", new AtomicInteger());
        backend.putSub(customSubUrl, srt, "text/srt", new AtomicInteger());
        backend.setPreparedSubtitle(quarkSubUrl, srt);
        backend.setPreparedSubtitle(stremioSubUrl, srt);
        backend.setPreparedSubtitle(customSubUrl, srt);

        String base = CastProxy.openForTest(media, true, "s", 0, backend);
        try {
            Uri baseUri = Uri.parse(base);
            String sid = baseUri.getPathSegments().get(0);
            try (Socket sock = new Socket("127.0.0.1", baseUri.getPort())) {
                sock.setSoTimeout(5_000);
                OutputStream out = sock.getOutputStream();
                BufferedInputStream in = new BufferedInputStream(sock.getInputStream());

                // 1. Quark subtitle (isolateHeaders=false, no own headers) inherits video Cookie/Referer/UA.
                HttpResp r0 = request(out, in, "GET", "/" + sid + "/sub/0.srt", null, true);
                check(r0.status == 200, "quark sub status: " + r0.status);
                Map<String, String> seen0 = backend.lastSubtitleHeaders.get();
                check("__puus=supersecret".equals(seen0.get("Cookie")), "Quark sub missing Cookie: " + seen0);
                check("https://pan.quark.cn/".equals(seen0.get("Referer")), "Quark sub missing Referer: " + seen0);
                check("QuarkPC/3.0".equals(seen0.get("User-Agent")), "Quark sub missing UA: " + seen0);

                // 2. Stremio subtitle (isolateHeaders=true) receives ZERO video headers.
                HttpResp r1 = request(out, in, "GET", "/" + sid + "/sub/1.srt", null, true);
                check(r1.status == 200, "stremio sub status: " + r1.status);
                Map<String, String> seen1 = backend.lastSubtitleHeaders.get();
                check(seen1.isEmpty(), "Stremio isolated subtitle leaked headers: " + seen1);

                // 3. Custom-header subtitle receives ONLY its own headers (no video Cookie/Referer).
                HttpResp r2 = request(out, in, "GET", "/" + sid + "/sub/2.srt", null, true);
                check(r2.status == 200, "custom sub status: " + r2.status);
                Map<String, String> seen2 = backend.lastSubtitleHeaders.get();
                check("sub-only".equals(seen2.get("X-Sub-Token")), "Custom sub missing token: " + seen2);
                check(!seen2.containsKey("Cookie") && !seen2.containsKey("Referer"),
                        "Custom sub leaked video headers: " + seen2);
            }
        } finally {
            CastProxy.close();
        }
    }

    /** {@code CaptionInfo.sec} toggles live via {@link CastProxy#setActiveSubtitle(int)} on both relay and playlist responses. */
    public void testCaptionInfoSecHeaderTogglingOnRelayAndPlaylist() throws Exception {
        String videoUrl = "https://cdn.example/stream?auth=1";
        List<Media.Subtitle> subs = Arrays.asList(
                new Media.Subtitle("https://cdn.example/s0.srt", "中文", "zh", "srt", Collections.emptyMap(), false),
                new Media.Subtitle("https://cdn.example/s1.srt", "English", "en", "srt", Collections.emptyMap(), false));
        Map<String, List<String>> mkvHeaders = new LinkedHashMap<>();
        mkvHeaders.put("Content-Type", Collections.singletonList("application/octet-stream"));
        mkvHeaders.put("Content-Disposition", Collections.singletonList("attachment; filename=\"Movie.2024.2160p.mkv\""));

        // 1. Single-file relay + Content-Disposition MKV MIME detection + CaptionInfo.sec toggle.
        Media single = new Media(videoUrl, Collections.emptyMap(), "fid:300", 1, false, 0, subs, "progressive", false, Collections.emptyMap());
        MockCastBackend backend = new MockCastBackend();
        backend.putMedia(videoUrl, new byte[] {0x1A, 0x45, (byte) 0xDF, (byte) 0xA3}, mkvHeaders);

        String base = CastProxy.openForTest(single, true, "s", 0, backend);
        try {
            Uri baseUri = Uri.parse(base);
            String sid = baseUri.getPathSegments().get(0);
            String videoPath = "/" + sid + "/s.mkv?u=" + Uri.encode(videoUrl);
            try (Socket sock = new Socket("127.0.0.1", baseUri.getPort())) {
                sock.setSoTimeout(5_000);
                OutputStream out = sock.getOutputStream();
                BufferedInputStream in = new BufferedInputStream(sock.getInputStream());

                HttpResp r0 = request(out, in, "HEAD", videoPath, null, true);
                check(r0.status == 200, "relay HEAD status: " + r0.status);
                check("video/x-matroska".equals(r0.header("content-type")),
                        "Content-Disposition MKV MIME failed, got: " + r0.header("content-type"));
                check((base + "/sub/0.srt").equals(r0.header("captioninfo.sec")),
                        "Expected CaptionInfo.sec for sub 0, got: " + r0.header("captioninfo.sec"));

                // Switch active subtitle to 1 without restarting proxy.
                CastProxy.setActiveSubtitle(1);
                HttpResp r1 = request(out, in, "HEAD", videoPath, null, true);
                check((base + "/sub/1.srt").equals(r1.header("captioninfo.sec")),
                        "Expected CaptionInfo.sec for sub 1, got: " + r1.header("captioninfo.sec"));

                // Turn subtitles off (-1) -> CaptionInfo.sec omitted.
                CastProxy.setActiveSubtitle(-1);
                HttpResp rOff = request(out, in, "HEAD", videoPath, null, true);
                check(rOff.header("captioninfo.sec") == null,
                        "CaptionInfo.sec must be omitted when off, got: " + rOff.header("captioninfo.sec"));
            }
        } finally {
            CastProxy.close();
        }

        // 2. HLS playlist response also emits & toggles CaptionInfo.sec.
        String hlsUrl = "https://cdn.example/transcoded/index.m3u8";
        Media hls = new Media(hlsUrl, Collections.emptyMap(), "fid:301", 1, false, 0, subs, "hls", false, Collections.emptyMap());
        MockCastBackend hlsBackend = new MockCastBackend();
        hlsBackend.putMedia(hlsUrl, "#EXTM3U\n#EXTINF:4,\nseg0.ts\n#EXT-X-ENDLIST\n".getBytes(StandardCharsets.UTF_8), Collections.emptyMap());

        String hlsBase = CastProxy.openForTest(hls, false, "m", 1, hlsBackend);
        try {
            Uri baseUri = Uri.parse(hlsBase);
            String sid = baseUri.getPathSegments().get(0);
            String plPath = "/" + sid + "/m.m3u8?u=" + Uri.encode(hlsUrl);
            try (Socket sock = new Socket("127.0.0.1", baseUri.getPort())) {
                sock.setSoTimeout(5_000);
                OutputStream out = sock.getOutputStream();
                BufferedInputStream in = new BufferedInputStream(sock.getInputStream());

                HttpResp pl1 = request(out, in, "GET", plPath, null, true);
                check(pl1.status == 200, "HLS status: " + pl1.status);
                check((hlsBase + "/sub/1.srt").equals(pl1.header("captioninfo.sec")),
                        "HLS CaptionInfo.sec for sub 1: " + pl1.header("captioninfo.sec"));

                CastProxy.setActiveSubtitle(-1);
                HttpResp plOff = request(out, in, "GET", plPath, null, true);
                check(plOff.header("captioninfo.sec") == null,
                        "HLS CaptionInfo.sec should be cleared, got: " + plOff.header("captioninfo.sec"));
            }
        } finally {
            CastProxy.close();
        }
    }

    /** Verifies Content-Disposition (including RFC 5987 UTF-8 filename*), query params, and subtitle MIME helpers. */
    public void testContentTypeDetectsQuarkDispositionAndSubtitleExtensions() {
        Map<String, List<String>> octetRfc5987 = new LinkedHashMap<>();
        octetRfc5987.put("Content-Type", Collections.singletonList("application/octet-stream"));
        octetRfc5987.put("Content-Disposition", Collections.singletonList("attachment; filename*=UTF-8''%E7%94%B5%E5%BD%B1.MKV"));
        check("video/x-matroska".equals(
                CastProxy.contentType("https://dl.quark.cn/file?auth=1", "fid:1", false, "s.mkv", octetRfc5987)),
                "RFC 5987 Content-Disposition MKV detection failed");

        // Offline cache hit (empty upstream headers) falls back to response-content-disposition query parameter.
        String quarkSignedUrl =
                "https://dl.quark.cn/file?auth=1&response-content-disposition=attachment%3Bfilename%3D%22Film.2025.mkv%22";
        check("video/x-matroska".equals(
                CastProxy.contentType(quarkSignedUrl, "fid:2", false, "s.mkv", Collections.emptyMap())),
                "Query response-content-disposition MKV detection failed");

        check("text/srt".equals(CastProxy.mimeFromPath("https://a.example/sub.srt")), ".srt MIME");
        check("text/x-ssa".equals(CastProxy.mimeFromPath("https://a.example/sub.ass")), ".ass MIME");
        check("text/x-ssa".equals(CastProxy.mimeFromPath("https://a.example/sub.ssa")), ".ssa MIME");
        check("application/x-sami".equals(CastProxy.mimeFromPath("https://a.example/sub.smi")), ".smi MIME");
        check("application/ttml+xml".equals(CastProxy.mimeFromPath("https://a.example/sub.ttml")), ".ttml MIME");
        check("text/x-lrc".equals(CastProxy.mimeFromPath("https://a.example/song.lrc")), ".lrc MIME");
    }

    // ---------------------------------------------------------------- Mock Backend & HTTP helpers

    private static final class MockCastBackend implements CastProxy.Backend {
        private final Map<String, byte[]> mediaBodies = new ConcurrentHashMap<>();
        private final Map<String, Map<String, List<String>>> mediaHeaders = new ConcurrentHashMap<>();
        private final Map<String, byte[]> subBodies = new ConcurrentHashMap<>();
        private final Map<String, String> subContentTypes = new ConcurrentHashMap<>();
        private final Map<String, AtomicInteger> subOpens = new ConcurrentHashMap<>();
        private final Map<String, byte[]> preparedSubtitles = new HashMap<>();
        final AtomicReference<Map<String, String>> lastSubtitleHeaders = new AtomicReference<>(Collections.emptyMap());

        void putMedia(String url, byte[] body, Map<String, List<String>> headers) {
            mediaBodies.put(url, body);
            mediaHeaders.put(url, headers);
        }

        void putSub(String url, byte[] body, String contentType, AtomicInteger counter) {
            subBodies.put(url, body);
            subContentTypes.put(url, contentType);
            subOpens.put(url, counter);
        }

        void setPreparedSubtitle(String url, byte[] srt) {
            preparedSubtitles.put(url, srt);
        }

        @Override
        public DataSource openMedia(CastProxy.Session session, String url) {
            byte[] body = mediaBodies.get(url);
            Map<String, List<String>> headers = mediaHeaders.getOrDefault(url, Collections.emptyMap());
            return new MemorySource(body, headers, null);
        }

        @Override
        public long cachedContentLength(CastProxy.Session session, String key) {
            return C.LENGTH_UNSET;
        }

        @Override
        public DataSource openSubtitle(Map<String, String> headers) {
            lastSubtitleHeaders.set(headers == null ? Collections.emptyMap() : new LinkedHashMap<>(headers));
            return new DataSource() {
                private MemorySource delegate;

                @Override
                public void addTransferListener(TransferListener listener) {}

                @Override
                public long open(DataSpec spec) throws IOException {
                    String url = spec.uri.toString();
                    AtomicInteger counter = subOpens.get(url);
                    if (counter != null) counter.incrementAndGet();
                    byte[] data = subBodies.get(url);
                    if (data == null) throw new IOException("missing mock subtitle: " + url);
                    String ct = subContentTypes.get(url);
                    Map<String, List<String>> hdrs = ct == null
                            ? Collections.emptyMap()
                            : Collections.singletonMap("Content-Type", Collections.singletonList(ct));
                    delegate = new MemorySource(data, hdrs, spec.uri);
                    return delegate.open(spec);
                }

                @Override
                public int read(byte[] buffer, int offset, int length) throws IOException {
                    return delegate.read(buffer, offset, length);
                }

                @Override
                public Uri getUri() {
                    return delegate == null ? null : delegate.getUri();
                }

                @Override
                public Map<String, List<String>> getResponseHeaders() {
                    return delegate == null ? Collections.emptyMap() : delegate.getResponseHeaders();
                }

                @Override
                public void close() throws IOException {
                    if (delegate != null) delegate.close();
                }
            };
        }

        @Override
        public byte[] rewritePlaylist(String effectiveUrl, byte[] original, String base, boolean relay) {
            return null; // Keep original playlist bytes in tests
        }

        @Override
        public byte[] prepareSubtitle(String format, String url, String contentType, byte[] raw) {
            return preparedSubtitles.get(url);
        }
    }

    private static final class MemorySource implements DataSource {
        private final byte[] data;
        private final Map<String, List<String>> headers;
        private Uri uri;
        private int pos;
        private int end;

        MemorySource(byte[] data, Map<String, List<String>> headers, Uri uri) {
            this.data = data == null ? new byte[0] : data;
            this.headers = headers;
            this.uri = uri;
        }

        @Override
        public void addTransferListener(TransferListener listener) {}

        @Override
        public long open(DataSpec spec) {
            this.uri = spec.uri;
            this.pos = (int) Math.min(spec.position, data.length);
            long len = spec.length == C.LENGTH_UNSET ? data.length - pos : Math.min(spec.length, data.length - pos);
            this.end = pos + (int) len;
            return len;
        }

        @Override
        public int read(byte[] buffer, int offset, int length) {
            if (pos >= end) return C.RESULT_END_OF_INPUT;
            int n = Math.min(length, end - pos);
            System.arraycopy(data, pos, buffer, offset, n);
            pos += n;
            return n;
        }

        @Override
        public Uri getUri() {
            return uri;
        }

        @Override
        public Map<String, List<String>> getResponseHeaders() {
            return headers;
        }

        @Override
        public void close() {}
    }

    private static final class HttpResp {
        final int status;
        final Map<String, String> headers;
        final byte[] body;

        HttpResp(int status, Map<String, String> headers, byte[] body) {
            this.status = status;
            this.headers = headers;
            this.body = body;
        }

        String header(String name) {
            return headers.get(name.toLowerCase(Locale.ROOT));
        }
    }

    private static HttpResp request(
            OutputStream out, BufferedInputStream in, String method, String path, String range, boolean keepAlive)
            throws IOException {
        return request(out, in, method, path, "127.0.0.1", range, keepAlive);
    }

    private static HttpResp request(
            OutputStream out, BufferedInputStream in, String method, String path, String host, String range, boolean keepAlive)
            throws IOException {
        StringBuilder req = new StringBuilder();
        req.append(method).append(' ').append(path).append(" HTTP/1.1\r\n");
        req.append("Host: ").append(host).append("\r\n");
        if (range != null) req.append("Range: ").append(range).append("\r\n");
        req.append("Connection: ").append(keepAlive ? "keep-alive" : "close").append("\r\n\r\n");
        out.write(req.toString().getBytes(StandardCharsets.ISO_8859_1));
        out.flush();

        String statusLine = readHeaderLine(in);
        if (statusLine == null) throw new IOException("EOF reading status line");
        int status = Integer.parseInt(statusLine.split(" ")[1]);
        Map<String, String> headers = new LinkedHashMap<>();
        for (String line; (line = readHeaderLine(in)) != null && !line.isEmpty(); ) {
            int colon = line.indexOf(':');
            if (colon > 0) {
                headers.put(line.substring(0, colon).trim().toLowerCase(Locale.ROOT), line.substring(colon + 1).trim());
            }
        }
        ByteArrayOutputStream body = new ByteArrayOutputStream();
        if (!"HEAD".equals(method)) {
            String cl = headers.get("content-length");
            if (cl != null) {
                int len = Integer.parseInt(cl);
                byte[] buf = new byte[4096];
                int left = len;
                while (left > 0) {
                    int n = in.read(buf, 0, Math.min(buf.length, left));
                    if (n < 0) break;
                    body.write(buf, 0, n);
                    left -= n;
                }
            }
        }
        return new HttpResp(status, headers, body.toByteArray());
    }

    private static String readHeaderLine(InputStream in) throws IOException {
        StringBuilder sb = new StringBuilder(64);
        int b;
        boolean any = false;
        while ((b = in.read()) != -1) {
            any = true;
            if (b == '\n') break;
            if (b != '\r') sb.append((char) b);
        }
        return any ? sb.toString() : null;
    }
}
