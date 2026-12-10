package com.ntv.player.disc;

import static com.ntv.player.TestRunner.check;

import android.net.Uri;
import androidx.media3.common.C;
import androidx.media3.datasource.DataSource;
import androidx.media3.datasource.DataSpec;
import androidx.media3.datasource.TransferListener;
import com.ntv.player.TestRunner;
import java.io.ByteArrayOutputStream;
import java.io.IOException;
import java.util.Arrays;
import java.util.Collections;
import java.util.LinkedHashMap;
import java.util.List;
import java.util.Map;
import java.util.concurrent.atomic.AtomicInteger;

/**
 * End-to-end streaming tests for {@link DiscDataSource}: verifies virtual seekable byte streams
 * across multi-part UDF/ISO-9660 DVD VOB boundaries, multi-clip Blu-ray MPLS boundaries (including
 * mid-packet M2TS seeks), EOF / out-of-range semantics, probe metadata exposure, and plain passthrough.
 */
public final class DiscDataSourceTest {
    public static void main(String[] args) throws Exception {
        TestRunner.run(DiscDataSourceTest.class, false);
    }

    // ---------------------------------------------------------------- In-memory DataSource

    private static final class MemoryDataSourceFactory implements DataSource.Factory {
        final byte[] data;
        final AtomicInteger opens = new AtomicInteger();
        final AtomicInteger activeOpens = new AtomicInteger();

        MemoryDataSourceFactory(byte[] data) {
            this.data = data;
        }

        @Override
        public DataSource createDataSource() {
            return new DataSource() {
                private int pos;
                private int remaining;
                private boolean opened;
                private Uri uri;

                @Override
                public void addTransferListener(TransferListener listener) {}

                @Override
                public long open(DataSpec spec) throws IOException {
                    if (opened) throw new AssertionError("upstream reopened without close");
                    if (spec.position < 0 || spec.position > data.length) {
                        throw new IOException("out of range: " + spec.position + " / " + data.length);
                    }
                    opened = true;
                    uri = spec.uri;
                    opens.incrementAndGet();
                    activeOpens.incrementAndGet();
                    pos = (int) spec.position;
                    int avail = data.length - pos;
                    remaining = spec.length == C.LENGTH_UNSET ? avail : (int) Math.min(spec.length, avail);
                    return remaining;
                }

                @Override
                public int read(byte[] buffer, int offset, int length) {
                    if (length == 0) return 0;
                    if (remaining <= 0) return C.RESULT_END_OF_INPUT;
                    int n = Math.min(length, remaining);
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
                    if (opened) {
                        opened = false;
                        activeOpens.decrementAndGet();
                    }
                }
            };
        }
    }

    private static byte[] readAll(DataSource ds, int chunkSize) throws IOException {
        ByteArrayOutputStream out = new ByteArrayOutputStream();
        byte[] buf = new byte[chunkSize];
        while (true) {
            int n = ds.read(buf, 0, buf.length);
            if (n == C.RESULT_END_OF_INPUT) break;
            check(n > 0, "non-positive read: " + n);
            out.write(buf, 0, n);
        }
        // Subsequent read after EOF must stay at EOF
        check(ds.read(buf, 0, buf.length) == C.RESULT_END_OF_INPUT, "expected sticky EOF");
        return out.toByteArray();
    }

    // ---------------------------------------------------------------- UDF DVD ISO streaming

    public void testDvdUdfSeamlessCrossVobReadAndSeek() throws Exception {
        byte[] menu = DiscTest.patternBytes(12 * 1024, 1);
        byte[] vob1 = DiscTest.patternBytes(6 * 1024, 2);
        byte[] vob2 = DiscTest.patternBytes(8 * 1024, 3);
        byte[] expected = DiscTest.concat(vob1, vob2);

        Map<String, byte[]> files = new LinkedHashMap<>();
        files.put("VIDEO_TS.VOB", menu);
        files.put("VTS_01_0.VOB", menu);
        files.put("VTS_01_1.VOB", vob1);
        files.put("VTS_01_2.VOB", vob2);
        byte[] iso = DiscTest.syntheticUdfDvdIso(files, 3);

        MemoryDataSourceFactory mem = new MemoryDataSourceFactory(iso);
        DiscDataSource.Factory factory = new DiscDataSource.Factory(mem, "http://nas/dvd.iso", "dvd.iso");
        DataSource ds = factory.createDataSource();
        Uri uri = new Uri("http://nas/dvd.iso");

        // Full sequential read spanning the VTS_01_1 -> VTS_01_2 boundary with odd chunk size
        long len = ds.open(new DataSpec(uri, 0, C.LENGTH_UNSET));
        check(len == expected.length, "opened length: " + len + " vs " + expected.length);
        check(factory.probe().isDisc(), "probe must report disc");
        check(factory.probe().layout().isDvd(), "probe layout must be DVD");
        check(Arrays.equals(expected, readAll(ds, 517)), "full DVD stream mismatch");
        ds.close();

        // Bounded read strictly straddling the VOB boundary (last 19 bytes of part 1 + first 45 bytes of part 2)
        int boundaryPos = vob1.length - 19;
        int spanLen = 64;
        long spanOpened = ds.open(new DataSpec(uri, boundaryPos, spanLen));
        check(spanOpened == spanLen, "span length: " + spanOpened);
        byte[] spanActual = readAll(ds, 100);
        check(Arrays.equals(Arrays.copyOfRange(expected, boundaryPos, boundaryPos + spanLen), spanActual),
                "cross-VOB seek mismatch");
        ds.close();

        // Seek directly into VTS_01_2.VOB
        int midPart2 = vob1.length + 1337;
        long tailOpened = ds.open(new DataSpec(uri, midPart2, C.LENGTH_UNSET));
        check(tailOpened == expected.length - midPart2, "tail length: " + tailOpened);
        check(Arrays.equals(Arrays.copyOfRange(expected, midPart2, expected.length), readAll(ds, 1024)),
                "part 2 seek mismatch");
        ds.close();

        // Exact EOF open returns 0 and immediate EOF on read; past-EOF open throws IOException
        check(ds.open(new DataSpec(uri, expected.length, C.LENGTH_UNSET)) == 0, "EOF open must return 0");
        check(ds.read(new byte[16], 0, 16) == C.RESULT_END_OF_INPUT, "EOF read must return -1");
        ds.close();
        try {
            ds.open(new DataSpec(uri, expected.length + 1, C.LENGTH_UNSET));
            throw new AssertionError("past-EOF seek must throw");
        } catch (IOException expectedErr) {
            // Expected
        }
        ds.close();
        check(mem.activeOpens.get() == 0, "leaked upstream opens: " + mem.activeOpens.get());
    }

    // ---------------------------------------------------------------- Pure ISO-9660 DVD ISO streaming

    public void testDvdIso9660SeamlessCrossVobReadAndSeek() throws Exception {
        byte[] vob1 = DiscTest.patternBytes(4096 + 333, 10);
        byte[] vob2 = DiscTest.patternBytes(5120 + 777, 11);
        byte[] expected = DiscTest.concat(vob1, vob2);

        Map<String, byte[]> files = new LinkedHashMap<>();
        files.put("VIDEO_TS.VOB", DiscTest.patternBytes(8192, 9));
        files.put("VTS_02_1.VOB", vob1);
        files.put("VTS_02_2.VOB", vob2);
        byte[] iso = DiscTest.syntheticIso9660DvdIso(files, 2, false, false);

        MemoryDataSourceFactory mem = new MemoryDataSourceFactory(iso);
        DiscDataSource.Factory factory = new DiscDataSource.Factory(mem, "smb://nas/share/movie.iso", "movie.iso");
        DataSource ds = factory.createDataSource();
        Uri uri = new Uri("smb://nas/share/movie.iso");

        long len = ds.open(new DataSpec(uri, 0, C.LENGTH_UNSET));
        check(len == expected.length, "ISO-9660 DVD length: " + len);
        check(Arrays.equals(expected, readAll(ds, 311)), "ISO-9660 DVD full read mismatch");
        ds.close();

        // Seek across the VOB boundary
        int pos = vob1.length - 7;
        long tail = ds.open(new DataSpec(uri, pos, C.LENGTH_UNSET));
        check(tail == expected.length - pos, "ISO-9660 seek length");
        check(Arrays.equals(Arrays.copyOfRange(expected, pos, expected.length), readAll(ds, 256)),
                "ISO-9660 cross-VOB seek mismatch");
        ds.close();
        check(mem.activeOpens.get() == 0, "leaked upstream opens");
    }

    // ---------------------------------------------------------------- Blu-ray MPLS multi-clip streaming & metadata

    public void testBluRayMplsSeamlessCrossClipReadSeekAndTrackLanguages() throws Exception {
        byte[] clip1 = DiscTest.syntheticM2ts(10, 20); // 10 * 192 = 1920 raw -> 1880 TS bytes
        byte[] clip2 = DiscTest.syntheticM2ts(12, 21); // 12 * 192 = 2304 raw -> 2256 TS bytes
        byte[] expectedTs = DiscTest.concat(DiscTest.stripM2ts(clip1), DiscTest.stripM2ts(clip2));
        int clip1TsLen = 10 * M2ts.TS_PACKET;

        Map<String, byte[]> streams = new LinkedHashMap<>();
        streams.put("00000.m2ts", DiscTest.syntheticM2ts(30, 19)); // larger single clip, shorter duration
        streams.put("00001.m2ts", clip1);
        streams.put("00002.m2ts", clip2);

        List<DiscLayout.TrackMeta> tracks = Arrays.asList(
                new DiscLayout.TrackMeta(0x1011, DiscLayout.TrackType.VIDEO, 0x24, ""),
                new DiscLayout.TrackMeta(0x1100, DiscLayout.TrackType.AUDIO, 0x83, "eng"),
                new DiscLayout.TrackMeta(0x1101, DiscLayout.TrackType.AUDIO, 0x81, "zho"),
                new DiscLayout.TrackMeta(0x1200, DiscLayout.TrackType.SUBTITLE, 0x90, "jpn"));

        Map<String, byte[]> playlists = new LinkedHashMap<>();
        playlists.put("00001.mpls", DiscTest.buildMpls("0200", Collections.singletonList(
                new DiscTest.PlayItemSpec("00000", 0, 45_000L * 300, 1, Collections.emptyList(), 0, Collections.emptyList()))));
        playlists.put("00800.mpls", DiscTest.buildMpls("0300", Arrays.asList(
                new DiscTest.PlayItemSpec("00001", 0, 45_000L * 1800, 1, tracks, 0, Collections.emptyList()),
                new DiscTest.PlayItemSpec("00002", 0, 45_000L * 2400, 1, tracks, 0, Collections.emptyList()))));

        byte[] iso = DiscTest.syntheticBluRayIso(streams, playlists, 3);
        MemoryDataSourceFactory mem = new MemoryDataSourceFactory(iso);
        DiscDataSource.Factory factory = new DiscDataSource.Factory(mem, "http://nas/uhd.iso", "uhd.iso");
        DiscDataSource ds = (DiscDataSource) factory.createDataSource();
        Uri uri = new Uri("http://nas/uhd.iso");

        // Full stripped 188-byte TS read across the 00001.m2ts -> 00002.m2ts boundary in tiny 73-byte chunks
        long tsLen = ds.open(new DataSpec(uri, 0, C.LENGTH_UNSET));
        check(tsLen == expectedTs.length, "TS length: " + tsLen + " vs " + expectedTs.length);
        check(Arrays.equals(expectedTs, readAll(ds, 73)), "cross-clip stripped TS mismatch");
        ds.close();

        // Probe & DiscDataSource expose read-only MPLS track language metadata
        check("00800.mpls".equals(ds.layout().playlist), "playlist: " + ds.layout().playlist);
        check("eng".equals(factory.probe().trackLanguages().get(0x1100)), "probe 0x1100 eng");
        check("zho".equals(factory.probe().trackLanguages().get(0x1101)), "probe 0x1101 zho");
        check("jpn".equals(factory.probe().trackLanguages().get(0x1200)), "probe 0x1200 jpn");
        check(factory.probe().tracks().size() == 4, "probe tracks count");

        // Mid-packet seek straddling clip1 -> clip2 boundary (last 17 TS bytes of clip1 + first 33 TS bytes of clip2)
        int straddlePos = clip1TsLen - 17;
        int straddleLen = 50;
        check(ds.open(new DataSpec(uri, straddlePos, straddleLen)) == straddleLen, "straddle length");
        byte[] straddleActual = readAll(ds, 19);
        check(Arrays.equals(Arrays.copyOfRange(expectedTs, straddlePos, straddlePos + straddleLen), straddleActual),
                "cross-clip mid-packet seek mismatch");
        ds.close();

        // Seek to exact start of clip 2 (must begin with TS sync byte 0x47, skipping 4-byte TP_extra_header)
        check(ds.open(new DataSpec(uri, clip1TsLen, C.LENGTH_UNSET)) == expectedTs.length - clip1TsLen, "clip2 length");
        byte[] clip2Actual = readAll(ds, 200);
        check(clip2Actual[0] == 0x47, "clip2 must start on TS sync byte");
        check(Arrays.equals(Arrays.copyOfRange(expectedTs, clip1TsLen, expectedTs.length), clip2Actual),
                "clip2 exact seek mismatch");
        ds.close();

        // Seek mid-packet inside clip 2
        int midClip2 = clip1TsLen + 95;
        check(ds.open(new DataSpec(uri, midClip2, C.LENGTH_UNSET)) == expectedTs.length - midClip2, "mid clip2 length");
        check(Arrays.equals(Arrays.copyOfRange(expectedTs, midClip2, expectedTs.length), readAll(ds, 64)),
                "mid clip2 seek mismatch");
        ds.close();

        // Exact EOF
        check(ds.open(new DataSpec(uri, expectedTs.length, C.LENGTH_UNSET)) == 0, "Blu-ray EOF open");
        check(ds.read(new byte[8], 0, 8) == C.RESULT_END_OF_INPUT, "Blu-ray EOF read");
        ds.close();

        // Second DataSource from the same Factory must reuse cached Probe without re-probing the ISO
        int opensBefore = mem.opens.get();
        DataSource ds2 = factory.createDataSource();
        check(ds2.open(new DataSpec(uri, clip1TsLen, 188)) == 188, "second DataSource seek");
        byte[] onePacket = readAll(ds2, 188);
        check(Arrays.equals(Arrays.copyOfRange(expectedTs, clip1TsLen, clip1TsLen + 188), onePacket),
                "second DataSource packet mismatch");
        ds2.close();
        check(mem.opens.get() == opensBefore + 1, "expected exactly 1 upstream open on cached probe, got " + (mem.opens.get() - opensBefore));
        check(mem.activeOpens.get() == 0, "leaked upstream opens");
    }

    public void testBluRayMplsAlignsIncompleteTrailingPacketBetweenClips() throws Exception {
        byte[] clip1Clean = DiscTest.syntheticM2ts(5, 30);
        // Append 50 trailing garbage bytes to clip1 to imitate an incomplete trailing source packet.
        byte[] clip1WithTail = DiscTest.concat(clip1Clean, DiscTest.patternBytes(50, 99));
        byte[] clip2 = DiscTest.syntheticM2ts(6, 31);
        byte[] expectedTs = DiscTest.concat(DiscTest.stripM2ts(clip1Clean), DiscTest.stripM2ts(clip2));

        Map<String, byte[]> streams = new LinkedHashMap<>();
        streams.put("00001.m2ts", clip1WithTail);
        streams.put("00002.m2ts", clip2);
        Map<String, byte[]> playlists = Collections.singletonMap(
                "00000.mpls",
                DiscTest.buildMpls("0200", Arrays.asList(
                        new DiscTest.PlayItemSpec("00001", 0, 45_000L * 60, 1, Collections.emptyList(), 0, Collections.emptyList()),
                        new DiscTest.PlayItemSpec("00002", 0, 45_000L * 60, 1, Collections.emptyList(), 0, Collections.emptyList()))));

        byte[] iso = DiscTest.syntheticBluRayIso(streams, playlists, 2);
        MemoryDataSourceFactory mem = new MemoryDataSourceFactory(iso);
        DiscDataSource.Factory factory = new DiscDataSource.Factory(mem, "http://nas/aligned.iso", "aligned.iso");
        DataSource ds = factory.createDataSource();
        Uri uri = new Uri("http://nas/aligned.iso");

        long len = ds.open(new DataSpec(uri, 0, C.LENGTH_UNSET));
        check(len == expectedTs.length, "aligned TS length: " + len + " vs " + expectedTs.length);
        byte[] actual = readAll(ds, 128);
        check(Arrays.equals(expectedTs, actual), "trailing incomplete packet shifted clip2 phase");
        ds.close();
        check(mem.activeOpens.get() == 0, "leaked upstream opens");
    }

    // ---------------------------------------------------------------- Plain file passthrough

    public void testPlainExtensionlessFilePassthroughAndHeadReuse() throws Exception {
        byte[] plain = DiscTest.patternBytes(100 * 1024, 77);
        MemoryDataSourceFactory mem = new MemoryDataSourceFactory(plain);
        DiscDataSource.Factory factory = new DiscDataSource.Factory(mem, "https://drive.example/dl?id=abc", "fid:abc");
        DataSource ds = factory.createDataSource();
        Uri uri = new Uri("https://drive.example/dl?id=abc");

        long opened = ds.open(new DataSpec(uri, 0, C.LENGTH_UNSET));
        check(opened == plain.length, "plain opened length");
        check(!factory.probe().isDisc(), "plain must not be marked as disc");
        check(factory.probe().trackLanguages().isEmpty(), "plain trackLanguages must be empty");
        check(Arrays.equals(plain, readAll(ds, 4096)), "plain bytes mismatch");
        check(mem.opens.get() == 1, "plain offset-0 open should reuse single upstream open: " + mem.opens.get());
        ds.close();
        check(mem.activeOpens.get() == 0, "leaked upstream opens");
    }
}
