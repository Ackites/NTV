package com.ntv.player;

import static com.ntv.player.TestRunner.check;

import android.net.Uri;
import androidx.media3.common.C;
import androidx.media3.common.PlaybackException;
import androidx.media3.datasource.DataSource;
import androidx.media3.datasource.DataSourceException;
import androidx.media3.datasource.DataSpec;
import androidx.media3.datasource.TransferListener;
import java.io.File;
import java.io.IOException;
import java.nio.charset.StandardCharsets;
import java.nio.file.Files;
import java.util.Arrays;
import java.util.concurrent.atomic.AtomicInteger;

/**
 * Desktop JVM unit tests for {@link CoverExtractor} helpers and {@link CoverExtractor.DataSourceMediaDataSource}.
 * Run by {@code node ext/ntv-player/android/test-disc.mjs}.
 */
public final class CoverExtractorTest {
    public static void main(String[] args) throws Exception {
        TestRunner.run(CoverExtractorTest.class, false);
    }

    public void testSanitizeKey() {
        check("abc123".equals(CoverExtractor.sanitizeKey("abc123")), "simple key");
        check("Entry_01-cover".equals(CoverExtractor.sanitizeKey("Entry_01-cover")), "dash/underscore key");
        String sha256 = "e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855";
        check(sha256.equals(CoverExtractor.sanitizeKey(sha256)), "sha256 hex key");
        String max = repeat('a', CoverExtractor.MAX_KEY_LEN);
        check(max.equals(CoverExtractor.sanitizeKey(max)), "128-char key");

        String[] bad = {
            null, "", " ", "../evil", "..\\evil", "a/b", "a\\b", "a..b", ".hidden",
            "key.jpg", "key:1", "key%2f1", "key\n1", "CON", "nul", "COM1",
            repeat('a', CoverExtractor.MAX_KEY_LEN + 1),
        };
        for (String key : bad) {
            check(CoverExtractor.sanitizeKey(key) == null, "should reject key: " + key);
        }
    }

    public void testValidateRemoteUrl() {
        check("https://cdn.example/poster.jpg".equals(
                CoverExtractor.validateRemoteUrl(" https://cdn.example/poster.jpg ")), "https allowed");
        check("http://192.168.1.2:8080/video.mkv".equals(
                CoverExtractor.validateRemoteUrl("http://192.168.1.2:8080/video.mkv")), "http allowed");
        check("smb://nas/share/movie.mp4".equals(
                CoverExtractor.validateRemoteUrl("smb://nas/share/movie.mp4")), "smb allowed");

        String[] bad = {
            null, "", "   ", "file:///etc/passwd", "content://pkg/1", "javascript:alert(1)",
            "data:image/jpeg;base64,AA==", "http://", "https://example.com/\nfoo",
        };
        for (String url : bad) {
            check(CoverExtractor.validateRemoteUrl(url) == null, "should reject url: " + url);
        }
    }

    public void testSupportedImageHeader() {
        byte[] jpeg = new byte[] {(byte) 0xFF, (byte) 0xD8, (byte) 0xFF, (byte) 0xE0};
        byte[] png = new byte[] {(byte) 0x89, 'P', 'N', 'G', 0x0D, 0x0A, 0x1A, 0x0A, 0};
        byte[] webp = "RIFF1234WEBPVP8 ".getBytes(StandardCharsets.US_ASCII);
        check(CoverExtractor.isSupportedImageHeader(jpeg, jpeg.length), "jpeg header");
        check(CoverExtractor.isSupportedImageHeader(png, png.length), "png header");
        check(CoverExtractor.isSupportedImageHeader(webp, webp.length), "webp header");

        check(!CoverExtractor.isSupportedImageHeader(null, 0), "null");
        check(!CoverExtractor.isSupportedImageHeader(new byte[0], 0), "empty");
        check(!CoverExtractor.isSupportedImageHeader(new byte[] {(byte) 0xFF, (byte) 0xD8}, 2), "short jpeg");
        byte[] gif = "GIF89a123456".getBytes(StandardCharsets.US_ASCII);
        check(!CoverExtractor.isSupportedImageHeader(gif, gif.length), "gif rejected");
        byte[] html = "<html><body>nope</body></html>".getBytes(StandardCharsets.US_ASCII);
        check(!CoverExtractor.isSupportedImageHeader(html, html.length), "html rejected");
        byte[] wav = "RIFF1234WAVEfmt ".getBytes(StandardCharsets.US_ASCII);
        check(!CoverExtractor.isSupportedImageHeader(wav, wav.length), "wav rejected");
    }

    public void testInSampleSizeAndFitDimensions() {
        check(CoverExtractor.computeInSampleSize(4000, 3000, 640) == 4, "4000x3000 -> sample 4");
        check(CoverExtractor.computeInSampleSize(1280, 720, 640) == 2, "1280x720 -> sample 2");
        check(CoverExtractor.computeInSampleSize(640, 360, 640) == 1, "640x360 -> sample 1");
        check(CoverExtractor.computeInSampleSize(320, 180, 640) == 1, "320x180 -> sample 1");

        int[] small = CoverExtractor.fitDimensions(320, 180, 640, 640);
        check(small[0] == 320 && small[1] == 180, "never upscales");

        int[] landscape = CoverExtractor.fitDimensions(1920, 1080, 480, 270);
        check(landscape[0] == 480 && landscape[1] == 270, "1920x1080 -> 480x270");

        int[] portrait = CoverExtractor.fitDimensions(1000, 2000, 640, 640);
        check(portrait[0] == 320 && portrait[1] == 640, "1000x2000 -> 320x640");
    }

    public void testFrameTimeAndDurationParsing() {
        check(Long.valueOf(100_000L).equals(CoverExtractor.parseDurationMs(" 100000 ")), "valid duration");
        check(CoverExtractor.parseDurationMs("0") == null, "zero duration rejected");
        check(CoverExtractor.parseDurationMs("-500") == null, "negative duration rejected");
        check(CoverExtractor.parseDurationMs("abc") == null, "malformed duration rejected");
        check(CoverExtractor.parseDurationMs(null) == null, "null duration rejected");

        check(CoverExtractor.computeFrameTimeUs(100_000L) == 12_000_000L, "12% of 100s = 12s in us");
        check(CoverExtractor.computeFrameTimeUs(null) == 0L, "null duration falls back to 0");
        check(CoverExtractor.computeFrameTimeUs(0L) == 0L, "zero duration falls back to 0");
    }

    public void testWriteAtomically() throws IOException {
        File dir = Files.createTempDirectory("ntv-cover-atomic-").toFile();
        try {
            byte[] first = new byte[] {(byte) 0xFF, (byte) 0xD8, (byte) 0xFF, 1, 2, 3};
            byte[] second = new byte[] {(byte) 0xFF, (byte) 0xD8, (byte) 0xFF, 9, 8, 7, 6};

            File written = CoverExtractor.writeAtomically(dir, "sample.jpg", first);
            check(Arrays.equals(Files.readAllBytes(written.toPath()), first), "first write contents");

            File overwritten = CoverExtractor.writeAtomically(dir, "sample.jpg", second);
            check(Arrays.equals(Files.readAllBytes(overwritten.toPath()), second), "overwrite contents");

            File[] children = dir.listFiles();
            check(children != null && children.length == 1 && "sample.jpg".equals(children[0].getName()),
                    "no temporary files left behind");
        } finally {
            File[] children = dir.listFiles();
            if (children != null) {
                for (File child : children) child.delete();
            }
            dir.delete();
        }
    }

    public void testMediaDataSourceRandomAccessDrainAndEof() throws IOException {
        int totalLen = 100 * 1024;
        byte[] payload = new byte[totalLen];
        for (int i = 0; i < totalLen; i++) {
            payload[i] = (byte) ((i * 31 + 7) & 0xFF);
        }

        AtomicInteger opens = new AtomicInteger(0);
        AtomicInteger closes = new AtomicInteger(0);
        DataSource.Factory factory = () -> new MemoryDataSource(payload, opens, closes);

        CoverExtractor.DataSourceMediaDataSource mds = new CoverExtractor.DataSourceMediaDataSource(
                factory, Uri.parse("https://example.com/movie.mkv"), "movie.mkv");
        try {
            check(mds.getSize() == totalLen, "getSize reports exact total length");
            check(opens.get() == 1, "getSize opened once");

            // Sequential read from 0 reuses the initial open.
            byte[] head = new byte[1024];
            int n = mds.readAt(0L, head, 0, head.length);
            check(n == 1024 && Arrays.equals(head, Arrays.copyOfRange(payload, 0, 1024)), "read at 0");
            check(opens.get() == 1, "sequential read at 0 reused open stream");

            // Small forward jump (16 KiB <= 32 KiB) drains in place without reopening.
            long smallJump = 1024L + 16 * 1024;
            byte[] mid = new byte[512];
            n = mds.readAt(smallJump, mid, 0, mid.length);
            check(n == 512 && Arrays.equals(mid, Arrays.copyOfRange(payload, (int) smallJump, (int) smallJump + 512)),
                    "small forward skip drained cleanly");
            check(opens.get() == 1, "small forward skip did not reopen upstream");

            // Large forward seek (> 32 KiB) reopens at exact offset.
            long tailPos = totalLen - 200;
            byte[] tail = new byte[512];
            n = mds.readAt(tailPos, tail, 0, tail.length);
            check(n == 200
                    && Arrays.equals(Arrays.copyOf(tail, 200), Arrays.copyOfRange(payload, (int) tailPos, totalLen)),
                    "tail read truncated cleanly to EOF");
            check(opens.get() == 2, "large jump reopened upstream");

            // Backward seek reopens cleanly.
            byte[] back = new byte[64];
            n = mds.readAt(128L, back, 0, back.length);
            check(n == 64 && Arrays.equals(back, Arrays.copyOfRange(payload, 128, 192)), "backward seek");
            check(opens.get() == 3, "backward seek reopened upstream");

            // At/past EOF and negative offset return -1.
            check(mds.readAt(totalLen, back, 0, back.length) == -1, "at EOF returns -1");
            check(mds.readAt(totalLen + 50L, back, 0, back.length) == -1, "past EOF returns -1");
            check(mds.readAt(-1L, back, 0, back.length) == -1, "negative offset returns -1");
            check(mds.readAt(0L, back, 0, 0) == 0, "zero-length read returns 0");
        } finally {
            mds.close();
        }
        check(closes.get() > 0, "underlying DataSource closed");
        check(mds.getSize() == -1L, "getSize returns -1 after close");
        check(mds.readAt(0L, new byte[16], 0, 16) == -1, "readAt returns -1 after close");
    }

    private static String repeat(char c, int count) {
        char[] chars = new char[count];
        Arrays.fill(chars, c);
        return new String(chars);
    }

    private static final class MemoryDataSource implements DataSource {
        private final byte[] data;
        private final AtomicInteger opens;
        private final AtomicInteger closes;
        private Uri uri;
        private int pos;
        private int remaining;
        private boolean open;

        MemoryDataSource(byte[] data, AtomicInteger opens, AtomicInteger closes) {
            this.data = data;
            this.opens = opens;
            this.closes = closes;
        }

        @Override
        public void addTransferListener(TransferListener listener) {}

        @Override
        public long open(DataSpec dataSpec) throws IOException {
            opens.incrementAndGet();
            if (dataSpec.position < 0 || dataSpec.position > data.length) {
                throw new DataSourceException(PlaybackException.ERROR_CODE_IO_READ_POSITION_OUT_OF_RANGE);
            }
            uri = dataSpec.uri;
            pos = (int) dataSpec.position;
            int avail = data.length - pos;
            remaining = dataSpec.length == C.LENGTH_UNSET ? avail : (int) Math.min(dataSpec.length, avail);
            open = true;
            return remaining;
        }

        @Override
        public int read(byte[] buffer, int offset, int length) {
            if (length == 0) return 0;
            if (!open || remaining <= 0) return C.RESULT_END_OF_INPUT;
            int n = Math.min(length, Math.min(remaining, 4096));
            System.arraycopy(data, pos, buffer, offset, n);
            pos += n;
            remaining -= n;
            return n;
        }

        @Override
        public Uri getUri() {
            return uri;
        }

        @Override
        public void close() {
            if (open) {
                open = false;
                closes.incrementAndGet();
            }
        }
    }
}
