package com.ntv.player.disc;

import static com.ntv.player.TestRunner.check;

import com.ntv.player.TestRunner;
import java.io.ByteArrayOutputStream;
import java.io.IOException;
import java.nio.charset.StandardCharsets;
import java.nio.file.Files;
import java.nio.file.Path;
import java.nio.file.Paths;
import java.util.ArrayList;
import java.util.Arrays;
import java.util.Collections;
import java.util.LinkedHashMap;
import java.util.List;
import java.util.Map;

/**
 * Desktop JVM unit tests for {@code com.ntv.player.disc} (M2TS, UDF 1.02/2.50, ISO-9660, MPLS, and DiscLayout)
 * against both binary fixtures in {@code ext/ntv-player/tests/fixtures/disc} and synthetic optical disc images.
 * Run with: {@code node ext/ntv-player/android/test-disc.mjs}.
 */
public final class DiscTest {
    private static final int SECTOR = 2048;
    private static Path fixtures;

    public static void main(String[] args) throws Exception {
        fixtures = Paths.get(args.length > 0 ? args[0] : "ext/ntv-player/tests/fixtures/disc");
        TestRunner.run(DiscTest.class, false);
    }

    // ---------------------------------------------------------------- Utilities

    private static byte[] fixture(String name) throws IOException {
        return Files.readAllBytes(fixtures.resolve(name));
    }

    /** In-memory random-access file for testing probing, parsing, and corruption resilience. */
    static Bytes memory(byte[] data) {
        return new Bytes() {
            @Override
            public int read(long position, byte[] buffer, int offset, int length) {
                if (position < 0 || position >= data.length) return 0;
                int n = (int) Math.min(length, data.length - position);
                System.arraycopy(data, (int) position, buffer, offset, n);
                return n;
            }

            @Override
            public long length() {
                return data.length;
            }
        };
    }

    private static DiscLayout probe(byte[] data) throws IOException {
        int n = Math.min(DiscLayout.PROBE_BYTES, data.length);
        return DiscLayout.probe(memory(data), Arrays.copyOf(data, n), n);
    }

    /** Reads the whole raw logical stream through {@link DiscLayout#locate}. */
    static byte[] logical(DiscLayout layout, byte[] file) {
        byte[] out = new byte[(int) layout.length];
        long pos = 0;
        while (pos < out.length) {
            long[] at = layout.locate(pos);
            check(at != null, "unexpected null extent at " + pos);
            int n = (int) Math.min(at[1], out.length - pos);
            System.arraycopy(file, (int) at[0], out, (int) pos, n);
            pos += n;
        }
        return out;
    }

    /** Deterministic non-repeating payload bytes tagged with a seed so cross-boundary reads verify exact identity. */
    static byte[] patternBytes(int length, int seed) {
        byte[] b = new byte[length];
        for (int i = 0; i < length; i++) {
            b[i] = (byte) ((i * 37 + seed * 131 + (i >> 8) * 17) & 0xFF);
        }
        return b;
    }

    /** Synthetic valid M2TS stream with {@code packets} 192-byte source packets and deterministic 188-byte TS payloads. */
    static byte[] syntheticM2ts(int packets, int seed) {
        byte[] out = new byte[packets * M2ts.SOURCE_PACKET];
        for (int p = 0; p < packets; p++) {
            int base = p * M2ts.SOURCE_PACKET;
            // 4-byte TP_extra_header
            out[base] = (byte) ((seed >> 8) & 0xFF);
            out[base + 1] = (byte) (seed & 0xFF);
            out[base + 2] = (byte) ((p >> 8) & 0xFF);
            out[base + 3] = (byte) (p & 0xFF);
            // 188-byte TS packet starting with sync byte 0x47
            out[base + M2ts.HEADER] = 0x47;
            for (int i = 1; i < M2ts.TS_PACKET; i++) {
                out[base + M2ts.HEADER + i] = (byte) ((seed * 53 + p * 29 + i * 7) & 0xFF);
            }
        }
        return out;
    }

    /** Strips 4-byte TP_extra_header prefixes from synthetic or real M2TS bytes for expected TS comparison. */
    static byte[] stripM2ts(byte[] m2ts) {
        int packets = m2ts.length / M2ts.SOURCE_PACKET;
        byte[] ts = new byte[packets * M2ts.TS_PACKET];
        for (int p = 0; p < packets; p++) {
            System.arraycopy(m2ts, p * M2ts.SOURCE_PACKET + M2ts.HEADER, ts, p * M2ts.TS_PACKET, M2ts.TS_PACKET);
        }
        return ts;
    }

    static byte[] concat(byte[]... parts) {
        int total = 0;
        for (byte[] p : parts) total += p.length;
        byte[] out = new byte[total];
        int off = 0;
        for (byte[] p : parts) {
            System.arraycopy(p, 0, out, off, p.length);
            off += p.length;
        }
        return out;
    }

    // ---------------------------------------------------------------- M2TS

    public void testM2tsDetectsSourcePacketsAndMapsOffsets() throws Exception {
        byte[] m2ts = fixture("main.m2ts");
        check(M2ts.looksLike(m2ts, m2ts.length), "failed to recognize M2TS");
        // Ordinary TS (sync byte every 188 bytes) must not match M2TS
        byte[] ts = new byte[188 * 8];
        for (int i = 0; i < 8; i++) ts[i * 188] = 0x47;
        check(!M2ts.looksLike(ts, ts.length), "plain TS misidentified as M2TS");
        check(M2ts.sourceOffset(0) == 4, "byte 0");
        check(M2ts.sourceOffset(187) == 191, "last byte of packet 0");
        check(M2ts.sourceOffset(188) == 196, "first byte of packet 1");
        check(M2ts.tsLength(192 * 3 + 100) == 188 * 3, "trailing incomplete packet must be dropped");
        for (int p = 0; p < m2ts.length / 192; p++) {
            check(m2ts[(int) M2ts.sourceOffset(p * 188L)] == 0x47, "packet " + p);
        }
    }

    /** Verifies buffered M2ts.Stripper matches packet-by-packet stripping across arbitrary seeks, trickle reads, and tiny buffers. */
    public void testM2tsStripperHandlesArbitraryChunkingAndSeeks() throws Exception {
        byte[] m2ts = fixture("main.m2ts");
        byte[] expected = stripM2ts(m2ts);
        M2ts.Stripper stripper = new M2ts.Stripper();
        stripper.reset(M2ts.sourceOffset(0));
        final int[] srcPos = {(int) M2ts.sourceOffset(0)};
        byte[] actual = new byte[expected.length];
        int outPos = 0;
        byte[] tiny = new byte[19];
        while (outPos < actual.length) {
            int n = stripper.read((dst, off, len) -> {
                if (srcPos[0] >= m2ts.length) return -1;
                int k = Math.min(7, Math.min(len, m2ts.length - srcPos[0]));
                System.arraycopy(m2ts, srcPos[0], dst, off, k);
                srcPos[0] += k;
                return k;
            }, tiny, 0, Math.min(tiny.length, actual.length - outPos));
            check(n > 0, "unexpected EOF at " + outPos);
            System.arraycopy(tiny, 0, actual, outPos, n);
            outPos += n;
        }
        check(Arrays.equals(expected, actual), "stripper output mismatch on trickle read");
        int seekTs = 500;
        long seekSrc = M2ts.sourceOffset(seekTs);
        stripper.reset(seekSrc);
        srcPos[0] = (int) seekSrc;
        byte[] tail = new byte[expected.length - seekTs];
        outPos = 0;
        while (outPos < tail.length) {
            int n = stripper.read((dst, off, len) -> {
                if (srcPos[0] >= m2ts.length) return -1;
                int k = Math.min(len, m2ts.length - srcPos[0]);
                System.arraycopy(m2ts, srcPos[0], dst, off, k);
                srcPos[0] += k;
                return k;
            }, tail, outPos, tail.length - outPos);
            check(n > 0, "unexpected EOF after seek");
            outPos += n;
        }
        check(Arrays.equals(Arrays.copyOfRange(expected, seekTs, expected.length), tail), "stripper mismatch after seek");
    }

    public void testProbeM2tsAndPlainFiles() throws Exception {
        DiscLayout m2ts = probe(fixture("main.m2ts"));
        check(m2ts.kind == DiscLayout.Kind.M2TS, "M2TS: " + m2ts.kind);
        check(m2ts.isM2ts() && !m2ts.isDvd() && !m2ts.isPlain(), "M2TS predicates");
        check(m2ts.tsLength() == M2ts.tsLength(fixture("main.m2ts").length), "TS length");
        check(m2ts.streamLength() == m2ts.tsLength(), "M2TS streamLength");
        byte[] other = new byte[64 * 1024];
        for (int i = 0; i < other.length; i++) other[i] = (byte) (i * 31);
        check(probe(other).isPlain(), "random bytes misidentified as disc");
        check(probe(new byte[10]).isPlain(), "short file");
    }

    // ---------------------------------------------------------------- Existing Fixtures (UDF Blu-ray & DVD)

    public void testUdfFindsBluRayFilesWithMatchingExtents() throws Exception {
        byte[] iso = fixture("bd.iso");
        check(Udf.recognizes(iso, DiscLayout.PROBE_BYTES), "UDF not recognized");
        Udf udf = Udf.open(memory(iso));
        check(udf.usesMetadataPartition(), "bd.iso should use UDF 2.50 metadata partition");
        Udf.Entry stream = udf.find("bdmv", "Stream");
        check(stream != null && stream.directory, "BDMV/STREAM missing");
        List<String> names = new ArrayList<>();
        for (Udf.Entry e : udf.list(stream)) names.add(e.name + ":" + e.size);
        check(names.contains("00000.m2ts:12288") && names.contains("00001.m2ts:24576"), "files: " + names);
        check(udf.find("BDMV", "PLAYLIST", "00000.mpls") != null, "playlist entry missing");
        check(udf.find("BDMV", "nonexistent") == null, "missing path must be null");
    }

    public void testIsoMainFeatureIsLargestM2tsByteForByte() throws Exception {
        // bd.iso carries a 64-byte dummy 00000.mpls, so probing must gracefully fall back to largest .m2ts (00001.m2ts).
        byte[] iso = fixture("bd.iso");
        DiscLayout layout = probe(iso);
        check(layout.kind == DiscLayout.Kind.ISO, "ISO: " + layout.kind);
        check(layout.isM2ts() && !layout.isDvd(), "Blu-ray ISO predicates");
        check("00001.m2ts".equals(layout.clip), "clip: " + layout.clip);
        check(layout.playlist.isEmpty(), "dummy mpls should fall back with empty playlist: " + layout.playlist);
        check(layout.clips.equals(Collections.singletonList("00001.m2ts")), "clips: " + layout.clips);
        check(layout.trackLanguages.isEmpty(), "fallback should have empty trackLanguages");
        check(Arrays.equals(logical(layout, iso), fixture("main.m2ts")), "logical stream mismatch");
        check(layout.locate(layout.length) == null, "past end must be null");
    }

    public void testIsoPlaysDvdFixtureAndRejectsEncryptedBluRay() throws Exception {
        // dvd.iso contains UDF VIDEO_TS/VTS_01_1.VOB (64 bytes: 0x01..0x40).
        byte[] dvd = fixture("dvd.iso");
        DiscLayout dvdLayout = probe(dvd);
        check(dvdLayout.kind == DiscLayout.Kind.DVD, "expected DVD: " + dvdLayout.kind);
        check(dvdLayout.isDvd() && !dvdLayout.isM2ts() && !dvdLayout.isPlain(), "DVD predicates");
        check("VTS_01_1.VOB".equals(dvdLayout.clip), "DVD clip: " + dvdLayout.clip);
        check(dvdLayout.streamLength() == 64, "DVD raw streamLength: " + dvdLayout.streamLength());
        byte[] dvdBytes = logical(dvdLayout, dvd);
        check(dvdBytes.length == 64 && dvdBytes[0] == 0x01 && dvdBytes[63] == 0x40, "DVD payload mismatch");

        // Corrupting the TS sync byte of the Blu-ray feature's first source packet signals AACS encryption.
        byte[] iso = fixture("bd.iso").clone();
        DiscLayout layout = probe(iso);
        long first = layout.locate(0)[0];
        iso[(int) first + M2ts.HEADER] = 0x12;
        try {
            probe(iso);
            throw new AssertionError("encrypted Blu-ray should throw");
        } catch (DiscException e) {
            check("disc.encrypted".equals(e.getMessage()), e.getMessage());
        }
    }

    public void testIsoCorruptDescriptorsOnlyThrowDiscException() throws Exception {
        byte[] original = fixture("bd.iso");
        List<long[]> touched = new ArrayList<>();
        DiscLayout.probe(recording(original, touched), Arrays.copyOf(original, DiscLayout.PROBE_BYTES), DiscLayout.PROBE_BYTES);
        List<Integer> positions = new ArrayList<>();
        for (long[] r : touched) {
            for (long p = Math.max(r[0], DiscLayout.PROBE_BYTES); p < r[0] + r[1] && p < original.length; p++) {
                positions.add((int) p);
            }
        }
        check(positions.size() > 2048, "too few touched bytes: " + positions.size());
        java.util.Random random = new java.util.Random(7);
        int[] values = {0x00, 0xFF, 0x7F, 0x80, 0x01};
        for (int round = 0; round < 3000; round++) {
            byte[] iso = original.clone();
            int flips = 1 + random.nextInt(4);
            for (int i = 0; i < flips; i++) {
                int at = positions.get(random.nextInt(positions.size()));
                iso[at] = (byte) (random.nextBoolean() ? values[random.nextInt(values.length)] : random.nextInt(256));
            }
            try {
                probe(iso);
            } catch (DiscException expected) {
                // Clean user-facing error
            } catch (RuntimeException | OutOfMemoryError e) {
                throw new AssertionError("round " + round + " leaked " + e, e);
            }
        }
    }

    private static Bytes recording(byte[] data, List<long[]> touched) {
        Bytes inner = memory(data);
        return new Bytes() {
            @Override
            public int read(long position, byte[] buffer, int offset, int length) throws IOException {
                touched.add(new long[] {position, length});
                return inner.read(position, buffer, offset, length);
            }

            @Override
            public long length() {
                return inner.length();
            }
        };
    }

    public void testDiscExceptionReasonFromCauseChain() throws Exception {
        DiscException disc = new DiscException("encrypted AACS disc");
        Exception wrapped = new RuntimeException("playback", new IOException("load", disc));
        check("encrypted AACS disc".equals(DiscException.reasonOf(wrapped)), "missing reason");
        check(DiscException.reasonOf(new IOException("network")) == null, "non-disc error must be null");
        check(DiscException.reasonOf(null) == null, "null");
    }

    public void testIsoTruncatedImageFailsCleanly() throws Exception {
        byte[] iso = Arrays.copyOf(fixture("bd.iso"), 300 * 2048);
        try {
            probe(iso);
            throw new AssertionError("truncated image must fail");
        } catch (DiscException e) {
            check(!e.getMessage().isEmpty(), "empty reason");
        }
    }

    public void testSectorCacheNeverReadsPastEof() throws Exception {
        byte[] iso = fixture("bd.iso");
        Bytes strictKnownLength = new Bytes() {
            @Override
            public int read(long position, byte[] buffer, int offset, int length) throws IOException {
                if (position < 0 || position >= iso.length || position + length > iso.length) {
                    throw new IOException("HTTP 416 out-of-range read: pos=" + position + " len=" + length + " size=" + iso.length);
                }
                System.arraycopy(iso, (int) position, buffer, offset, length);
                return length;
            }

            @Override
            public long length() {
                return iso.length;
            }
        };
        DiscLayout layout = DiscLayout.probe(strictKnownLength, Arrays.copyOf(iso, DiscLayout.PROBE_BYTES), DiscLayout.PROBE_BYTES);
        check("00001.m2ts".equals(layout.clip), "unexpected clip: " + layout.clip);

        Bytes strictUnknownLength = new Bytes() {
            @Override
            public int read(long position, byte[] buffer, int offset, int length) throws IOException {
                if (position < 0 || position >= iso.length) {
                    throw new IOException("HTTP 416 past-EOF read: pos=" + position + " size=" + iso.length);
                }
                int n = (int) Math.min(length, iso.length - position);
                System.arraycopy(iso, (int) position, buffer, offset, n);
                return n;
            }

            @Override
            public long length() {
                return -1;
            }
        };
        DiscLayout layout2 = DiscLayout.probe(strictUnknownLength, Arrays.copyOf(iso, DiscLayout.PROBE_BYTES), DiscLayout.PROBE_BYTES);
        check("00001.m2ts".equals(layout2.clip), "unexpected clip (unknown length): " + layout2.clip);
    }

    // ---------------------------------------------------------------- UDF 1.02 DVD ISO

    public void testUdfDvdSelectsLargestTitleSetSkipsMenusAndConcatenatesParts() throws Exception {
        byte[] rootMenu = patternBytes(16 * 1024, 1);
        byte[] titleMenu = patternBytes(16 * 1024, 2);
        byte[] vts01Part1 = patternBytes(6 * 1024, 3);
        byte[] vts01Part2 = patternBytes(8 * 1024, 4);
        byte[] vts02Part1 = patternBytes(10 * 1024, 5);

        // Place VTS_01_2 before VTS_01_1 in directory order and add gaps so sorting & non-adjacent extents are both tested.
        Map<String, byte[]> files = new LinkedHashMap<>();
        files.put("VIDEO_TS.VOB", rootMenu);
        files.put("VTS_01_0.VOB", titleMenu);
        files.put("VTS_01_2.VOB", vts01Part2);
        files.put("VTS_02_1.VOB", vts02Part1);
        files.put("VTS_01_1.VOB", vts01Part1);

        byte[] iso = syntheticUdfDvdIso(files, 2);
        check(Udf.recognizes(iso, DiscLayout.PROBE_BYTES), "UDF 1.02 DVD must be recognized");
        check(!Iso9660.recognizes(iso, DiscLayout.PROBE_BYTES), "pure UDF DVD has no ISO-9660");

        DiscLayout layout = probe(iso);
        check(layout.kind == DiscLayout.Kind.DVD, "expected DVD: " + layout.kind);
        check("VTS_01_1.VOB".equals(layout.clip), "clip: " + layout.clip);
        check(layout.clips.equals(Arrays.asList("VTS_01_1.VOB", "VTS_01_2.VOB")), "clips: " + layout.clips);
        check(layout.extents.size() == 2, "non-adjacent VOB parts should form 2 extents: " + layout.extents.size());
        check(layout.streamLength() == vts01Part1.length + vts01Part2.length, "streamLength: " + layout.streamLength());
        check(Arrays.equals(logical(layout, iso), concat(vts01Part1, vts01Part2)), "concatenated VOB mismatch");
        check(layout.locate(vts01Part1.length - 1)[1] == 1, "last byte of part 1");
        check(layout.locate(vts01Part1.length)[1] == vts01Part2.length, "start of part 2");
        check(layout.locate(layout.streamLength()) == null, "EOF locate must be null");
    }

    public void testUdfDvdFallsBackToLargestVobWhenNoTitleSetExists() throws Exception {
        byte[] small = patternBytes(2048, 10);
        byte[] large = patternBytes(6144, 11);
        Map<String, byte[]> files = new LinkedHashMap<>();
        files.put("VIDEO_TS.VOB", small);
        files.put("VTS_01_0.VOB", large);

        byte[] iso = syntheticUdfDvdIso(files, 1);
        DiscLayout layout = probe(iso);
        check(layout.kind == DiscLayout.Kind.DVD, "expected DVD");
        check("VTS_01_0.VOB".equals(layout.clip), "fallback clip: " + layout.clip);
        check(layout.streamLength() == large.length, "fallback length");
        check(Arrays.equals(logical(layout, iso), large), "fallback payload");
    }

    // ---------------------------------------------------------------- Pure ISO-9660 DVD ISO Fallback

    public void testIso9660FallbackReadsDvdVideoTs() throws Exception {
        byte[] menu = patternBytes(12 * 1024, 20);
        byte[] part1 = patternBytes(4 * 1024 + 512, 21);
        byte[] part2 = patternBytes(6 * 1024 + 256, 22);

        Map<String, byte[]> files = new LinkedHashMap<>();
        files.put("VIDEO_TS.VOB", menu);
        files.put("VTS_02_0.VOB", menu);
        files.put("VTS_02_1.VOB", part1);
        files.put("VTS_02_2.VOB", part2);

        byte[] iso = syntheticIso9660DvdIso(files, 2, false, false);
        check(!Udf.recognizes(iso, DiscLayout.PROBE_BYTES), "pure ISO-9660 must not match UDF");
        check(Iso9660.recognizes(iso, DiscLayout.PROBE_BYTES), "ISO-9660 PVD must be recognized");

        Iso9660 fs = Iso9660.open(memory(iso));
        Iso9660.Entry dir = fs.find("video_ts");
        check(dir != null && dir.directory, "case-insensitive VIDEO_TS lookup failed");
        check(fs.find("VIDEO_TS", "VTS_02_1.VOB") != null, ";1 version suffix must be stripped");

        DiscLayout layout = probe(iso);
        check(layout.kind == DiscLayout.Kind.DVD, "expected DVD: " + layout.kind);
        check("VTS_02_1.VOB".equals(layout.clip), "clip: " + layout.clip);
        check(layout.clips.equals(Arrays.asList("VTS_02_1.VOB", "VTS_02_2.VOB")), "clips: " + layout.clips);
        check(layout.extents.size() == 2, "expected 2 extents: " + layout.extents.size());
        check(layout.streamLength() == part1.length + part2.length, "length mismatch");
        check(Arrays.equals(logical(layout, iso), concat(part1, part2)), "ISO-9660 VOB payload mismatch");
    }

    public void testIso9660HandlesSectorPaddingMultiExtentAndBridgeFallback() throws Exception {
        byte[] part1 = patternBytes(4096, 30);
        byte[] part2 = patternBytes(6144, 31); // split across 2 ISO-9660 Level-3 extents (0x80)
        Map<String, byte[]> files = new LinkedHashMap<>();
        files.put("VTS_03_1.VOB", part1);
        files.put("VTS_03_2.VOB", part2);

        byte[] iso = syntheticIso9660DvdIso(files, 1, true, true);
        DiscLayout layout = probe(iso);
        check(layout.kind == DiscLayout.Kind.DVD, "expected DVD");
        check(layout.clips.equals(Arrays.asList("VTS_03_1.VOB", "VTS_03_2.VOB")), "clips: " + layout.clips);
        check(layout.extents.size() == 3, "part1(1) + multi-extent part2(2) = 3 extents: " + layout.extents.size());
        check(Arrays.equals(logical(layout, iso), concat(part1, part2)), "multi-extent payload mismatch");

        // Hybrid bridge image: ISO-9660 PVD at sector 16 + Joliet SVD at 17 + VDST at 18 + UDF BEA01(19)/NSR02(20)/TEA01(21)
        // with NO UDF AVDP at sector 256 -> UDF fails cleanly and falls back to ISO-9660!
        byte[] bridge = Arrays.copyOf(iso, Math.max(iso.length, 260 * SECTOR));
        // Move VDST to sector 18 and add a Joliet SVD at sector 17
        bridge[17 * SECTOR] = 2;
        System.arraycopy("CD001".getBytes(StandardCharsets.US_ASCII), 0, bridge, 17 * SECTOR + 1, 5);
        bridge[17 * SECTOR + 6] = 1;
        bridge[18 * SECTOR] = (byte) 255;
        System.arraycopy("CD001".getBytes(StandardCharsets.US_ASCII), 0, bridge, 18 * SECTOR + 1, 5);
        bridge[18 * SECTOR + 6] = 1;
        // Root dir moved? Keep root dir at sector 24 in a fresh bridge ISO: even simpler, test sector-20 NSR02 recognition directly
        byte[] bridgeVrs = new byte[DiscLayout.PROBE_BYTES];
        System.arraycopy(iso, 16 * SECTOR, bridgeVrs, 16 * SECTOR, SECTOR); // PVD at 16
        bridgeVrs[17 * SECTOR] = 2;
        System.arraycopy("CD001".getBytes(StandardCharsets.US_ASCII), 0, bridgeVrs, 17 * SECTOR + 1, 5);
        bridgeVrs[17 * SECTOR + 6] = 1;
        bridgeVrs[18 * SECTOR] = (byte) 255;
        System.arraycopy("CD001".getBytes(StandardCharsets.US_ASCII), 0, bridgeVrs, 18 * SECTOR + 1, 5);
        bridgeVrs[18 * SECTOR + 6] = 1;
        System.arraycopy("BEA01".getBytes(StandardCharsets.US_ASCII), 0, bridgeVrs, 19 * SECTOR + 1, 5);
        System.arraycopy("NSR02".getBytes(StandardCharsets.US_ASCII), 0, bridgeVrs, 20 * SECTOR + 1, 5);
        System.arraycopy("TEA01".getBytes(StandardCharsets.US_ASCII), 0, bridgeVrs, 21 * SECTOR + 1, 5);
        check(Iso9660.recognizes(bridgeVrs, bridgeVrs.length), "bridge PVD must be recognized");
        check(Udf.recognizes(bridgeVrs, bridgeVrs.length), "bridge NSR02 at sector 20 must fit within PROBE_BYTES");

        // Build a real bridge ISO whose root starts at sector 24, with broken UDF (no AVDP) -> falls back to ISO-9660!
        byte[] realBridge = syntheticIso9660DvdIso(files, 1, false, false, 24);
        System.arraycopy("BEA01".getBytes(StandardCharsets.US_ASCII), 0, realBridge, 19 * SECTOR + 1, 5);
        System.arraycopy("NSR02".getBytes(StandardCharsets.US_ASCII), 0, realBridge, 20 * SECTOR + 1, 5);
        System.arraycopy("TEA01".getBytes(StandardCharsets.US_ASCII), 0, realBridge, 21 * SECTOR + 1, 5);
        DiscLayout bridgeLayout = probe(realBridge);
        check(bridgeLayout.kind == DiscLayout.Kind.DVD, "broken UDF in bridge ISO must fall back to ISO-9660");
        check(Arrays.equals(logical(bridgeLayout, realBridge), concat(part1, part2)), "bridge fallback payload mismatch");

        // Fuzz ISO-9660 descriptors: must never leak unchecked exceptions.
        java.util.Random random = new java.util.Random(42);
        for (int round = 0; round < 500; round++) {
            byte[] fuzzed = iso.clone();
            int sector = 16 + random.nextInt(5);
            int off = sector * SECTOR + random.nextInt(SECTOR);
            if (off < fuzzed.length) fuzzed[off] = (byte) random.nextInt(256);
            try {
                probe(fuzzed);
            } catch (DiscException expected) {
                // Fine
            } catch (RuntimeException | OutOfMemoryError e) {
                throw new AssertionError("ISO-9660 fuzz round " + round + " leaked " + e, e);
            }
        }
    }

    // ---------------------------------------------------------------- Blu-ray MPLS Parser & Playlist Selection

    public void testMplsParsesPlayItemsMultiAngleAndStnLanguages() throws Exception {
        List<DiscLayout.TrackMeta> stn = Arrays.asList(
                new DiscLayout.TrackMeta(0x1011, DiscLayout.TrackType.VIDEO, 0x24, ""),
                new DiscLayout.TrackMeta(0x1100, DiscLayout.TrackType.AUDIO, 0x81, "eng"),
                new DiscLayout.TrackMeta(0x1101, DiscLayout.TrackType.AUDIO, 0x83, "zho"),
                new DiscLayout.TrackMeta(0x1102, DiscLayout.TrackType.AUDIO, 0x86, "und"),
                new DiscLayout.TrackMeta(0x1200, DiscLayout.TrackType.SUBTITLE, 0x90, "eng"),
                new DiscLayout.TrackMeta(0x1201, DiscLayout.TrackType.SUBTITLE, 0x90, "jpn"),
                new DiscLayout.TrackMeta(0x1202, DiscLayout.TrackType.SUBTITLE, 0x92, "kor"));
        List<DiscLayout.TrackMeta> secAudio = Collections.singletonList(
                new DiscLayout.TrackMeta(0x1A00, DiscLayout.TrackType.AUDIO, 0xA1, "fra"));

        for (String version : new String[] {"0100", "0200", "0300"}) {
            PlayItemSpec item1 = new PlayItemSpec("00001", 45_000L * 10, 45_000L * 190, 2, stn, 1, secAudio);
            PlayItemSpec item2 = new PlayItemSpec("00002", 45_000L * 5, 45_000L * 125, 1, stn, 0, Collections.emptyList());
            byte[] raw = buildMpls(version, Arrays.asList(item1, item2));
            Mpls.Playlist pl = Mpls.parse("00800.mpls", raw);
            check(pl != null, "failed to parse MPLS" + version);
            check(version.equals(pl.version), "version: " + pl.version);
            check(pl.items.size() == 2, "items: " + pl.items.size());
            check("00001".equals(pl.items.get(0).clipName) && "00002".equals(pl.items.get(1).clipName), "clip names");
            check(pl.durationMs() == (180L + 120L) * 1000L, "durationMs: " + pl.durationMs());
            check("eng".equals(pl.trackLanguages.get(0x1100)), "0x1100 eng");
            check("zho".equals(pl.trackLanguages.get(0x1101)), "0x1101 zho");
            check(!pl.trackLanguages.containsKey(0x1102), "und must be omitted from trackLanguages");
            check(!pl.trackLanguages.containsKey(0x1011), "video has no language");
            check("eng".equals(pl.trackLanguages.get(0x1200)), "0x1200 PG eng");
            check("jpn".equals(pl.trackLanguages.get(0x1201)), "0x1201 PG jpn");
            check("kor".equals(pl.trackLanguages.get(0x1202)), "0x1202 TextST kor");
            check("fra".equals(pl.trackLanguages.get(0x1A00)), "0x1A00 secondary audio fra");
            check(pl.tracks.size() == 8, "all 8 STN tracks expected: " + pl.tracks);
        }
    }

    public void testMplsRejectsMalformedInputsGracefully() throws Exception {
        check(Mpls.parse("null.mpls", null) == null, "null");
        check(Mpls.parse("short.mpls", new byte[12]) == null, "short");
        check(Mpls.parse("badmagic.mpls", new byte[64]) == null, "bad magic");

        byte[] valid = buildMpls("0200", Collections.singletonList(new PlayItemSpec(
                "00001", 0, 45_000L * 60, 1,
                Arrays.asList(
                        new DiscLayout.TrackMeta(0x1011, DiscLayout.TrackType.VIDEO, 0x1B, ""),
                        new DiscLayout.TrackMeta(0x1100, DiscLayout.TrackType.AUDIO, 0x81, "eng"),
                        new DiscLayout.TrackMeta(0x1200, DiscLayout.TrackType.SUBTITLE, 0x90, "zho")),
                0, Collections.emptyList())));
        // Bad version "0400"
        byte[] badVer = valid.clone();
        badVer[5] = '4';
        check(Mpls.parse("badver.mpls", badVer) == null, "unsupported MPLS version");
        // Truncated at every prefix length
        for (int len = 0; len < valid.length; len++) {
            Mpls.Playlist partial = Mpls.parse("trunc.mpls", Arrays.copyOf(valid, len));
            check(partial == null, "truncated length " + len + " should fail");
        }
        // 2000-round fuzzing must never throw
        java.util.Random rng = new java.util.Random(99);
        for (int round = 0; round < 2000; round++) {
            byte[] fuzzed = valid.clone();
            int flips = 1 + rng.nextInt(4);
            for (int f = 0; f < flips; f++) {
                fuzzed[rng.nextInt(fuzzed.length)] = (byte) rng.nextInt(256);
            }
            Mpls.parse("fuzz.mpls", fuzzed);
        }
    }

    public void testBluRayIsoSelectsLongestMultiClipMplsWithLanguages() throws Exception {
        byte[] clipSingleBig = syntheticM2ts(24, 1); // 4608 bytes (largest single clip, short playlist)
        byte[] clipPart1 = syntheticM2ts(10, 2);     // 1920 bytes
        byte[] clipPart2 = syntheticM2ts(12, 3);     // 2304 bytes (non-adjacent!)

        Map<String, byte[]> streams = new LinkedHashMap<>();
        streams.put("00000.m2ts", clipSingleBig);
        streams.put("00001.m2ts", clipPart1);
        streams.put("00002.m2ts", clipPart2);

        List<DiscLayout.TrackMeta> mainTracks = Arrays.asList(
                new DiscLayout.TrackMeta(0x1011, DiscLayout.TrackType.VIDEO, 0x1B, ""),
                new DiscLayout.TrackMeta(0x1100, DiscLayout.TrackType.AUDIO, 0x83, "eng"),
                new DiscLayout.TrackMeta(0x1101, DiscLayout.TrackType.AUDIO, 0x81, "zho"),
                new DiscLayout.TrackMeta(0x1200, DiscLayout.TrackType.SUBTITLE, 0x90, "jpn"),
                new DiscLayout.TrackMeta(0x1201, DiscLayout.TrackType.SUBTITLE, 0x90, "zho"));

        Map<String, byte[]> playlists = new LinkedHashMap<>();
        // Short single-clip playlist (10 min)
        playlists.put("00001.mpls", buildMpls("0200", Collections.singletonList(
                new PlayItemSpec("00000", 0, 45_000L * 600, 1, Collections.emptyList(), 0, Collections.emptyList()))));
        // Corrupt playlist (must be skipped cleanly)
        playlists.put("00002.mpls", new byte[] {'M', 'P', 'L', 'S', '0', '2', '0', '0', 0, 0, 0, 99, 1, 2, 3});
        // Multi-clip main feature playlist (40 min + 55 min = 95 min)
        playlists.put("00800.mpls", buildMpls("0200", Arrays.asList(
                new PlayItemSpec("00001", 45_000L * 10, 45_000L * 2410, 1, mainTracks, 0, Collections.emptyList()),
                new PlayItemSpec("00002", 45_000L * 10, 45_000L * 3310, 1, mainTracks, 0, Collections.emptyList()))));
        // Longer playlist referencing a missing clip (120 min — must be rejected!)
        playlists.put("00999.mpls", buildMpls("0200", Collections.singletonList(
                new PlayItemSpec("99999", 0, 45_000L * 7200, 1, Collections.emptyList(), 0, Collections.emptyList()))));

        byte[] iso = syntheticBluRayIso(streams, playlists, 2);
        DiscLayout layout = probe(iso);
        check(layout.kind == DiscLayout.Kind.ISO, "expected ISO: " + layout.kind);
        check("00800.mpls".equals(layout.playlist), "playlist: " + layout.playlist);
        check("00001.m2ts".equals(layout.clip), "clip: " + layout.clip);
        check(layout.clips.equals(Arrays.asList("00001.m2ts", "00002.m2ts")), "clips: " + layout.clips);
        check(layout.durationMs == 95L * 60_000L, "durationMs: " + layout.durationMs);
        check(layout.extents.size() == 2, "expected 2 non-adjacent clip extents: " + layout.extents.size());
        check(layout.length == clipPart1.length + clipPart2.length, "raw length mismatch");
        check(layout.streamLength() == (10 + 12) * M2ts.TS_PACKET, "ts streamLength mismatch");
        check(Arrays.equals(logical(layout, iso), concat(clipPart1, clipPart2)), "concatenated M2TS mismatch");
        check("eng".equals(layout.languageForPid(0x1100)), "0x1100 eng");
        check("zho".equals(layout.languageForPid(0x1101)), "0x1101 zho");
        check("jpn".equals(layout.languageForPid(0x1200)), "0x1200 jpn");
        check("zho".equals(layout.languageForPid(0x1201)), "0x1201 zho");
        check(layout.languageForPid(0x1011) == null, "video PID must have null language");
        check(layout.tracks.size() == 5, "tracks: " + layout.tracks);
    }

    public void testBluRayIsoMalformedMplsFallsBackToLargestM2ts() throws Exception {
        byte[] small = syntheticM2ts(6, 40);
        byte[] large = syntheticM2ts(14, 41);
        Map<String, byte[]> streams = new LinkedHashMap<>();
        streams.put("00000.m2ts", small);
        streams.put("00001.m2ts", large);

        Map<String, byte[]> playlists = new LinkedHashMap<>();
        playlists.put("00000.mpls", patternBytes(128, 99));
        playlists.put("00001.mpls", "MPLS0200broken".getBytes(StandardCharsets.US_ASCII));

        byte[] iso = syntheticBluRayIso(streams, playlists, 1);
        DiscLayout layout = probe(iso);
        check(layout.kind == DiscLayout.Kind.ISO, "expected ISO");
        check("00001.m2ts".equals(layout.clip), "fallback clip: " + layout.clip);
        check(layout.playlist.isEmpty(), "fallback playlist must be empty");
        check(layout.durationMs == -1L, "fallback durationMs must be -1");
        check(layout.trackLanguages.isEmpty(), "fallback trackLanguages must be empty");
        check(Arrays.equals(logical(layout, iso), large), "fallback payload mismatch");
    }

    // ---------------------------------------------------------------- Synthetic Binary Fixture Builders

    static final class PlayItemSpec {
        final String clipName;
        final long inTime;
        final long outTime;
        final int angles;
        final List<DiscLayout.TrackMeta> primaryTracks;
        final int igCount;
        final List<DiscLayout.TrackMeta> secondaryAudio;

        PlayItemSpec(
                String clipName,
                long inTime,
                long outTime,
                int angles,
                List<DiscLayout.TrackMeta> primaryTracks,
                int igCount,
                List<DiscLayout.TrackMeta> secondaryAudio) {
            this.clipName = clipName;
            this.inTime = inTime;
            this.outTime = outTime;
            this.angles = angles;
            this.primaryTracks = primaryTracks;
            this.igCount = igCount;
            this.secondaryAudio = secondaryAudio;
        }
    }

    /** Encodes a spec-compliant Blu-ray MPLS binary ({@code MPLS0100}/{@code MPLS0200}/{@code MPLS0300}). */
    static byte[] buildMpls(String version, List<PlayItemSpec> items) {
        ByteArrayOutputStream playItemsBuf = new ByteArrayOutputStream();
        for (PlayItemSpec item : items) {
            byte[] body = buildPlayItemBody(item);
            write16be(playItemsBuf, body.length);
            playItemsBuf.write(body, 0, body.length);
        }
        byte[] playItemsBytes = playItemsBuf.toByteArray();

        // Header (40 bytes) + AppInfoPlayList (18 bytes) => PlayList starts at offset 58.
        int playListStart = 58;
        ByteArrayOutputStream out = new ByteArrayOutputStream();
        writeAscii(out, "MPLS" + version);
        write32be(out, playListStart); // PlayList_start_address
        write32be(out, 0);             // PlayListMark_start_address
        write32be(out, 0);             // ExtensionData_start_address
        out.write(new byte[20], 0, 20); // reserved
        // AppInfoPlayList: length(4) = 14 + 14 zero bytes
        write32be(out, 14);
        out.write(new byte[14], 0, 14);
        // PlayList(): length(4) + reserved(2) + number_of_PlayItems(2) + number_of_SubPaths(2) + PlayItems
        write32be(out, 6 + playItemsBytes.length);
        write16be(out, 0);
        write16be(out, items.size());
        write16be(out, 0);
        out.write(playItemsBytes, 0, playItemsBytes.length);
        return out.toByteArray();
    }

    private static byte[] buildPlayItemBody(PlayItemSpec item) {
        ByteArrayOutputStream out = new ByteArrayOutputStream();
        writeAscii(out, item.clipName); // 5 bytes
        writeAscii(out, "M2TS");        // 4 bytes
        int flags = (item.angles > 1 ? 0x0010 : 0) | 0x0005; // connection_condition = 5 (seamless)
        write16be(out, flags);          // 2 bytes
        out.write(0);                   // ref_to_STC_id (1 byte)
        write32be(out, item.inTime);    // IN_time (4 bytes)
        write32be(out, item.outTime);   // OUT_time (4 bytes)
        out.write(new byte[8], 0, 8);   // UO_mask_table (8 bytes)
        out.write(0);                   // random_access_flag + reserved (1 byte)
        out.write(0);                   // still_mode (1 byte)
        write16be(out, 0);              // still_time / reserved (2 bytes)

        if (item.angles > 1) {
            out.write(item.angles);
            out.write(0); // flags
            for (int a = 1; a < item.angles; a++) {
                writeAscii(out, "9000" + a);
                writeAscii(out, "M2TS");
                out.write(0);
            }
        }

        // Build STN_table()
        List<DiscLayout.TrackMeta> videos = new ArrayList<>();
        List<DiscLayout.TrackMeta> audios = new ArrayList<>();
        List<DiscLayout.TrackMeta> subs = new ArrayList<>();
        for (DiscLayout.TrackMeta t : item.primaryTracks) {
            if (t.type == DiscLayout.TrackType.VIDEO) videos.add(t);
            else if (t.type == DiscLayout.TrackType.AUDIO) audios.add(t);
            else subs.add(t);
        }

        ByteArrayOutputStream stnBody = new ByteArrayOutputStream();
        write16be(stnBody, 0); // reserved
        stnBody.write(videos.size());
        stnBody.write(audios.size());
        stnBody.write(subs.size());
        stnBody.write(item.igCount);
        stnBody.write(item.secondaryAudio.size());
        stnBody.write(0); // secondary video
        stnBody.write(0); // PiP PG
        stnBody.write(0); // DV
        write32be(stnBody, 0); // reserved (4 bytes)

        for (DiscLayout.TrackMeta t : videos) writeStnStream(stnBody, t);
        for (DiscLayout.TrackMeta t : audios) writeStnStream(stnBody, t);
        for (DiscLayout.TrackMeta t : subs) writeStnStream(stnBody, t);
        for (int i = 0; i < item.igCount; i++) {
            writeStnStream(stnBody, new DiscLayout.TrackMeta(0x1400 + i, DiscLayout.TrackType.SUBTITLE, 0x91, "eng"));
        }
        for (DiscLayout.TrackMeta t : item.secondaryAudio) {
            writeStnStream(stnBody, t);
            // comb_info_Secondary_audio_Primary_audio(): 1 primary ref -> 4 bytes total
            stnBody.write(1); // number_of_primary_audio_ref_entries
            stnBody.write(0); // reserved
            stnBody.write(0); // ref 0
            stnBody.write(0); // pad to even
        }

        byte[] stnBytes = stnBody.toByteArray();
        write16be(out, stnBytes.length);
        out.write(stnBytes, 0, stnBytes.length);
        return out.toByteArray();
    }

    private static void writeStnStream(ByteArrayOutputStream out, DiscLayout.TrackMeta t) {
        // stream_entry(): length=9, type=1, pid(2), reserved(6)
        out.write(9);
        out.write(1);
        write16be(out, t.pid);
        out.write(new byte[6], 0, 6);
        // stream_attributes(): length=5
        out.write(5);
        out.write(t.codingType);
        if (t.type == DiscLayout.TrackType.VIDEO) {
            out.write(0x51); // 1080p 23.976
            out.write(0);
            out.write(0);
            out.write(0);
        } else if (t.codingType == 0x90 || t.codingType == 0x91) {
            writeLang3(out, t.language);
            out.write(0); // reserved
        } else if (t.codingType == 0x92) {
            out.write(0x01); // UTF-8 character_code
            writeLang3(out, t.language);
        } else {
            out.write(0x61); // multi-channel 48 kHz
            writeLang3(out, t.language);
        }
    }

    private static void writeLang3(ByteArrayOutputStream out, String lang) {
        String s = (lang != null && lang.length() == 3) ? lang : "\0\0\0";
        out.write(s.charAt(0));
        out.write(s.charAt(1));
        out.write(s.charAt(2));
    }

    /** Builds a synthetic UDF 1.02 DVD ISO (NSR02, plain FE tag 261, physical partition only) with {@code VIDEO_TS/}. */
    static byte[] syntheticUdfDvdIso(Map<String, byte[]> videoTsFiles, int gapSectors) {
        int physStart = 300;
        int fileCount = videoTsFiles.size();
        // Logical blocks inside physical partition:
        // 0: FSD, 1: root FE, 2: root dir data, 3: VIDEO_TS FE, 4..5: VIDEO_TS dir data, 6..6+n-1: file FEs
        int firstDataBlock = 6 + fileCount;
        int totalDataBlocks = 0;
        for (byte[] payload : videoTsFiles.values()) {
            totalDataBlocks += Math.max(1, (payload.length + SECTOR - 1) / SECTOR) + gapSectors;
        }
        int totalSectors = physStart + firstDataBlock + totalDataBlocks + 4;
        byte[] iso = new byte[totalSectors * SECTOR];

        // VRS at sectors 16..18: BEA01, NSR02, TEA01
        putAscii(iso, 16 * SECTOR + 1, "BEA01");
        putAscii(iso, 17 * SECTOR + 1, "NSR02");
        putAscii(iso, 18 * SECTOR + 1, "TEA01");

        // AVDP at sector 256 -> VDS at 257
        put16le(iso, 256 * SECTOR, 2);
        put32le(iso, 256 * SECTOR + 16, 16 * SECTOR);
        put32le(iso, 256 * SECTOR + 20, 257);

        // PD at 257 (partNum=0, physStart=300)
        put16le(iso, 257 * SECTOR, 5);
        put16le(iso, 257 * SECTOR + 22, 0);
        put32le(iso, 257 * SECTOR + 188, physStart);

        // LVD at 258 (blockSize=2048, FSD at block 0 partRef 0, 1 type-1 physical partition map)
        int lvd = 258 * SECTOR;
        put16le(iso, lvd, 6);
        put32le(iso, lvd + 212, SECTOR);
        put32le(iso, lvd + 248 + 4, 0);
        put16le(iso, lvd + 248 + 8, 0);
        put32le(iso, lvd + 268, 1);
        iso[lvd + 440] = 1; // Type 1 physical partition map
        iso[lvd + 441] = 6;
        put16le(iso, lvd + 444, 0);

        // TD at 259
        put16le(iso, 259 * SECTOR, 8);

        // FSD at physical block 0 -> root FE at block 1, partRef 0
        int fsd = physStart * SECTOR;
        put16le(iso, fsd, 256);
        put32le(iso, fsd + 400 + 4, 1);
        put16le(iso, fsd + 400 + 8, 0);

        // Root dir data at block 2: single FID for VIDEO_TS -> FE at block 3
        byte[] rootDir = udfFids(Collections.singletonList(new FidSpec("VIDEO_TS", true, 3, 0)));
        System.arraycopy(rootDir, 0, iso, (physStart + 2) * SECTOR, rootDir.length);
        writeUdfPlainFe(iso, (physStart + 1) * SECTOR, true, rootDir.length, 2);

        // VIDEO_TS files + dir data at blocks 4..5
        List<FidSpec> childFids = new ArrayList<>();
        int feBlock = 6;
        int dataBlock = firstDataBlock;
        for (Map.Entry<String, byte[]> entry : videoTsFiles.entrySet()) {
            byte[] payload = entry.getValue();
            int sectors = Math.max(1, (payload.length + SECTOR - 1) / SECTOR);
            System.arraycopy(payload, 0, iso, (physStart + dataBlock) * SECTOR, payload.length);
            writeUdfPlainFe(iso, (physStart + feBlock) * SECTOR, false, payload.length, dataBlock);
            childFids.add(new FidSpec(entry.getKey(), false, feBlock, 0));
            feBlock++;
            dataBlock += sectors + gapSectors;
        }
        byte[] videoTsDir = udfFids(childFids);
        System.arraycopy(videoTsDir, 0, iso, (physStart + 4) * SECTOR, videoTsDir.length);
        writeUdfPlainFe(iso, (physStart + 3) * SECTOR, true, videoTsDir.length, 4);
        return iso;
    }

    /** Builds a synthetic UDF 2.50 Blu-ray ISO (NSR03, metadata partition, EFE tag 266) with {@code BDMV/STREAM} & {@code BDMV/PLAYLIST}. */
    static byte[] syntheticBluRayIso(Map<String, byte[]> streamFiles, Map<String, byte[]> playlistFiles, int gapSectors) {
        int physStart = 300;
        int metaStartBlock = 1; // physical block 1 holds metadata file (block 0 is metadata FE)
        // Metadata partition layout:
        // 0: FSD, 1: root FE, 2: root dir, 3: BDMV FE, 4: BDMV dir,
        // 5: STREAM FE, 6..7: STREAM dir, 8: PLAYLIST FE, 9..10: PLAYLIST dir,
        // 11..: stream FEs + playlist FEs
        int metaDirAndFsd = 11;
        int totalMetaBlocks = metaDirAndFsd + streamFiles.size() + playlistFiles.size();
        int firstDataPhysBlock = metaStartBlock + totalMetaBlocks + 2;

        int totalDataBlocks = 0;
        for (byte[] p : streamFiles.values()) totalDataBlocks += Math.max(1, (p.length + SECTOR - 1) / SECTOR) + gapSectors;
        for (byte[] p : playlistFiles.values()) totalDataBlocks += Math.max(1, (p.length + SECTOR - 1) / SECTOR) + gapSectors;

        int totalSectors = physStart + firstDataPhysBlock + totalDataBlocks + 4;
        byte[] iso = new byte[totalSectors * SECTOR];

        putAscii(iso, 16 * SECTOR + 1, "BEA01");
        putAscii(iso, 17 * SECTOR + 1, "NSR03");
        putAscii(iso, 18 * SECTOR + 1, "TEA01");

        put16le(iso, 256 * SECTOR, 2);
        put32le(iso, 256 * SECTOR + 16, 16 * SECTOR);
        put32le(iso, 256 * SECTOR + 20, 257);

        put16le(iso, 257 * SECTOR, 5);
        put16le(iso, 257 * SECTOR + 22, 0);
        put32le(iso, 257 * SECTOR + 188, physStart);

        // LVD: FSD at meta block 0 (partRef 1); map 0 = physical, map 1 = *UDF Metadata Partition (FE at phys block 0)
        int lvd = 258 * SECTOR;
        put16le(iso, lvd, 6);
        put32le(iso, lvd + 212, SECTOR);
        put32le(iso, lvd + 248 + 4, 0);
        put16le(iso, lvd + 248 + 8, 1);
        put32le(iso, lvd + 268, 2);
        // Map 0 (type 1, len 6)
        iso[lvd + 440] = 1;
        iso[lvd + 441] = 6;
        put16le(iso, lvd + 444, 0);
        // Map 1 (type 2, len 64) at 446
        int m1 = lvd + 446;
        iso[m1] = 2;
        iso[m1 + 1] = 64;
        putAscii(iso, m1 + 5, "*UDF Metadata Partition");
        put16le(iso, m1 + 38, 0); // partition number
        put32le(iso, m1 + 40, 0); // metadata file FE at physical block 0

        put16le(iso, 259 * SECTOR, 8);

        // Metadata file FE at physical block 0 -> data at physical block 1..1+totalMetaBlocks-1
        writeUdfEfeShortAd(iso, physStart * SECTOR, false, (long) totalMetaBlocks * SECTOR, metaStartBlock);

        int metaBase = (physStart + metaStartBlock) * SECTOR;

        // Meta block 0: FSD -> root FE at meta block 1, partRef 1
        put16le(iso, metaBase, 256);
        put32le(iso, metaBase + 400 + 4, 1);
        put16le(iso, metaBase + 400 + 8, 1);

        // Root dir (meta block 2): BDMV -> meta block 3
        byte[] rootDir = udfFids(Collections.singletonList(new FidSpec("BDMV", true, 3, 1)));
        System.arraycopy(rootDir, 0, iso, metaBase + 2 * SECTOR, rootDir.length);
        writeUdfEfeShortAd(iso, metaBase + 1 * SECTOR, true, rootDir.length, 2);

        // BDMV dir (meta block 4): STREAM(5), PLAYLIST(8)
        byte[] bdmvDir = udfFids(Arrays.asList(
                new FidSpec("STREAM", true, 5, 1),
                new FidSpec("PLAYLIST", true, 8, 1)));
        System.arraycopy(bdmvDir, 0, iso, metaBase + 4 * SECTOR, bdmvDir.length);
        writeUdfEfeShortAd(iso, metaBase + 3 * SECTOR, true, bdmvDir.length, 4);

        int nextMetaFe = metaDirAndFsd;
        int nextDataPhys = firstDataPhysBlock;

        // STREAM files (long_ad pointing to partRef 0 physical blocks)
        List<FidSpec> streamFids = new ArrayList<>();
        for (Map.Entry<String, byte[]> entry : streamFiles.entrySet()) {
            byte[] payload = entry.getValue();
            int sectors = Math.max(1, (payload.length + SECTOR - 1) / SECTOR);
            System.arraycopy(payload, 0, iso, (physStart + nextDataPhys) * SECTOR, payload.length);
            writeUdfEfeLongAd(iso, metaBase + nextMetaFe * SECTOR, false, payload.length, nextDataPhys, 0);
            streamFids.add(new FidSpec(entry.getKey(), false, nextMetaFe, 1));
            nextMetaFe++;
            nextDataPhys += sectors + gapSectors;
        }
        byte[] streamDir = udfFids(streamFids);
        System.arraycopy(streamDir, 0, iso, metaBase + 6 * SECTOR, streamDir.length);
        writeUdfEfeShortAd(iso, metaBase + 5 * SECTOR, true, streamDir.length, 6);

        // PLAYLIST files
        List<FidSpec> playlistFids = new ArrayList<>();
        for (Map.Entry<String, byte[]> entry : playlistFiles.entrySet()) {
            byte[] payload = entry.getValue();
            int sectors = Math.max(1, (payload.length + SECTOR - 1) / SECTOR);
            System.arraycopy(payload, 0, iso, (physStart + nextDataPhys) * SECTOR, payload.length);
            writeUdfEfeLongAd(iso, metaBase + nextMetaFe * SECTOR, false, payload.length, nextDataPhys, 0);
            playlistFids.add(new FidSpec(entry.getKey(), false, nextMetaFe, 1));
            nextMetaFe++;
            nextDataPhys += sectors + gapSectors;
        }
        byte[] playlistDir = udfFids(playlistFids);
        System.arraycopy(playlistDir, 0, iso, metaBase + 9 * SECTOR, playlistDir.length);
        writeUdfEfeShortAd(iso, metaBase + 8 * SECTOR, true, playlistDir.length, 9);

        return iso;
    }

    /** Builds a pure ISO-9660 DVD ISO ({@code CD001} PVD, {@code VIDEO_TS/}, {@code ;1} names). */
    static byte[] syntheticIso9660DvdIso(
            Map<String, byte[]> videoTsFiles, int gapSectors, boolean multiSectorDir, boolean multiExtentLastFile) {
        return syntheticIso9660DvdIso(videoTsFiles, gapSectors, multiSectorDir, multiExtentLastFile, 18);
    }

    private static byte[] syntheticIso9660DvdIso(
            Map<String, byte[]> videoTsFiles,
            int gapSectors,
            boolean multiSectorDir,
            boolean multiExtentLastFile,
            int rootSector) {
        int videoTsDirSector = rootSector + 1;
        int videoTsDirSectors = multiSectorDir ? 2 : 1;
        int firstDataSector = videoTsDirSector + videoTsDirSectors + 1;

        int totalDataSectors = 0;
        for (byte[] payload : videoTsFiles.values()) {
            totalDataSectors += Math.max(1, (payload.length + SECTOR - 1) / SECTOR) + gapSectors + 2;
        }
        int totalSectors = Math.max(260, firstDataSector + totalDataSectors + 4);
        byte[] iso = new byte[totalSectors * SECTOR];

        // Sector 16: Primary Volume Descriptor
        int pvd = 16 * SECTOR;
        iso[pvd] = 1;
        putAscii(iso, pvd + 1, "CD001");
        iso[pvd + 6] = 1;
        put32both(iso, pvd + 80, totalSectors);
        put16both(iso, pvd + 128, SECTOR);
        // Root Directory Record at offset 156 (34 bytes)
        writeIsoDirRecord(iso, pvd + 156, rootSector, SECTOR, 0x02, new byte[] {0x00});

        // Sector 17: Volume Descriptor Set Terminator
        int vdst = 17 * SECTOR;
        iso[vdst] = (byte) 255;
        putAscii(iso, vdst + 1, "CD001");
        iso[vdst + 6] = 1;

        // Root directory at rootSector
        int rpos = rootSector * SECTOR;
        rpos += writeIsoDirRecord(iso, rpos, rootSector, SECTOR, 0x02, new byte[] {0x00});
        rpos += writeIsoDirRecord(iso, rpos, rootSector, SECTOR, 0x02, new byte[] {0x01});
        writeIsoDirRecord(iso, rpos, videoTsDirSector, videoTsDirSectors * SECTOR, 0x02,
                "VIDEO_TS".getBytes(StandardCharsets.ISO_8859_1));

        // VIDEO_TS directory records
        int dpos = videoTsDirSector * SECTOR;
        dpos += writeIsoDirRecord(iso, dpos, videoTsDirSector, videoTsDirSectors * SECTOR, 0x02, new byte[] {0x00});
        dpos += writeIsoDirRecord(iso, dpos, videoTsDirSector, videoTsDirSectors * SECTOR, 0x02, new byte[] {0x01});

        int dataSector = firstDataSector;
        int idx = 0;
        int count = videoTsFiles.size();
        for (Map.Entry<String, byte[]> entry : videoTsFiles.entrySet()) {
            idx++;
            // If testing multi-sector zero-padding, push the last file's directory record into sector 2 of VIDEO_TS!
            if (multiSectorDir && idx == count) {
                dpos = (videoTsDirSector + 1) * SECTOR;
            }
            byte[] payload = entry.getValue();
            byte[] id = (entry.getKey() + ";1").getBytes(StandardCharsets.ISO_8859_1);
            if (multiExtentLastFile && idx == count && payload.length > SECTOR) {
                int split = SECTOR; // first extent = 2048 bytes (exact sector multiple as required by ECMA-119)
                int rest = payload.length - split;
                int s1 = dataSector;
                System.arraycopy(payload, 0, iso, s1 * SECTOR, split);
                dataSector += 1 + Math.max(1, gapSectors);
                int s2 = dataSector;
                System.arraycopy(payload, split, iso, s2 * SECTOR, rest);
                dataSector += Math.max(1, (rest + SECTOR - 1) / SECTOR) + gapSectors;
                dpos += writeIsoDirRecord(iso, dpos, s1, split, 0x80, id);
                dpos += writeIsoDirRecord(iso, dpos, s2, rest, 0x00, id);
            } else {
                int sectors = Math.max(1, (payload.length + SECTOR - 1) / SECTOR);
                System.arraycopy(payload, 0, iso, dataSector * SECTOR, payload.length);
                dpos += writeIsoDirRecord(iso, dpos, dataSector, payload.length, 0x00, id);
                dataSector += sectors + gapSectors;
            }
        }
        return iso;
    }

    private static int writeIsoDirRecord(byte[] iso, int pos, int lba, int size, int flags, byte[] name) {
        int recLen = 33 + name.length + ((name.length & 1) == 0 ? 1 : 0);
        iso[pos] = (byte) recLen;
        iso[pos + 1] = 0; // XAR length
        put32both(iso, pos + 2, lba);
        put32both(iso, pos + 10, size);
        iso[pos + 25] = (byte) flags;
        put16both(iso, pos + 28, 1); // volume sequence number
        iso[pos + 32] = (byte) name.length;
        System.arraycopy(name, 0, iso, pos + 33, name.length);
        return recLen;
    }

    private static final class FidSpec {
        final String name;
        final boolean dir;
        final int block;
        final int partRef;

        FidSpec(String name, boolean dir, int block, int partRef) {
            this.name = name;
            this.dir = dir;
            this.block = block;
            this.partRef = partRef;
        }
    }

    private static byte[] udfFids(List<FidSpec> fids) {
        ByteArrayOutputStream out = new ByteArrayOutputStream();
        for (FidSpec f : fids) {
            byte[] ascii = f.name.getBytes(StandardCharsets.ISO_8859_1);
            int dLen = 1 + ascii.length;
            int total = (38 + dLen + 3) & ~3;
            byte[] rec = new byte[total];
            put16le(rec, 0, 257); // TAG_FID
            rec[18] = (byte) (f.dir ? 0x02 : 0x00);
            rec[19] = (byte) dLen;
            put32le(rec, 20, SECTOR); // icbLength
            put32le(rec, 24, f.block);
            put16le(rec, 28, f.partRef);
            put16le(rec, 36, 0); // implUseLength
            rec[38] = 8; // OSTA 8-bit CS0
            System.arraycopy(ascii, 0, rec, 39, ascii.length);
            out.write(rec, 0, rec.length);
        }
        return out.toByteArray();
    }

    /** Writes a UDF 1.02 plain File Entry (tag 261) with one short_ad (adType 0). */
    private static void writeUdfPlainFe(byte[] iso, int off, boolean dir, long size, int block) {
        put16le(iso, off, 261);
        iso[off + 16 + 11] = (byte) (dir ? 4 : 5);
        put16le(iso, off + 16 + 18, 0); // short_ad
        put64le(iso, off + 56, size);
        put32le(iso, off + 168, 0); // eaLength
        put32le(iso, off + 172, 8); // adLength (1 short_ad)
        put32le(iso, off + 176, (int) size);
        put32le(iso, off + 180, block);
    }

    /** Writes a UDF 2.50 Extended File Entry (tag 266) with one short_ad (adType 0). */
    private static void writeUdfEfeShortAd(byte[] iso, int off, boolean dir, long size, int block) {
        put16le(iso, off, 266);
        iso[off + 16 + 11] = (byte) (dir ? 4 : 5);
        put16le(iso, off + 16 + 18, 0); // short_ad
        put64le(iso, off + 56, size);
        put32le(iso, off + 208, 0);
        put32le(iso, off + 212, 8);
        put32le(iso, off + 216, (int) size);
        put32le(iso, off + 220, block);
    }

    /** Writes a UDF 2.50 Extended File Entry (tag 266) with one long_ad (adType 1). */
    private static void writeUdfEfeLongAd(byte[] iso, int off, boolean dir, long size, int block, int partRef) {
        put16le(iso, off, 266);
        iso[off + 16 + 11] = (byte) (dir ? 4 : 5);
        put16le(iso, off + 16 + 18, 1); // long_ad
        put64le(iso, off + 56, size);
        put32le(iso, off + 208, 0);
        put32le(iso, off + 212, 16);
        put32le(iso, off + 216, (int) size);
        put32le(iso, off + 220, block);
        put16le(iso, off + 224, partRef);
    }

    private static void putAscii(byte[] b, int off, String s) {
        byte[] a = s.getBytes(StandardCharsets.US_ASCII);
        System.arraycopy(a, 0, b, off, a.length);
    }

    private static void put16le(byte[] b, int off, int v) {
        b[off] = (byte) (v & 0xFF);
        b[off + 1] = (byte) ((v >>> 8) & 0xFF);
    }

    private static void put16be(byte[] b, int off, int v) {
        b[off] = (byte) ((v >>> 8) & 0xFF);
        b[off + 1] = (byte) (v & 0xFF);
    }

    private static void put16both(byte[] b, int off, int v) {
        put16le(b, off, v);
        put16be(b, off + 2, v);
    }

    private static void put32le(byte[] b, int off, int v) {
        b[off] = (byte) (v & 0xFF);
        b[off + 1] = (byte) ((v >>> 8) & 0xFF);
        b[off + 2] = (byte) ((v >>> 16) & 0xFF);
        b[off + 3] = (byte) ((v >>> 24) & 0xFF);
    }

    private static void put32be(byte[] b, int off, int v) {
        b[off] = (byte) ((v >>> 24) & 0xFF);
        b[off + 1] = (byte) ((v >>> 16) & 0xFF);
        b[off + 2] = (byte) ((v >>> 8) & 0xFF);
        b[off + 3] = (byte) (v & 0xFF);
    }

    private static void put32both(byte[] b, int off, int v) {
        put32le(b, off, v);
        put32be(b, off + 4, v);
    }

    private static void put64le(byte[] b, int off, long v) {
        put32le(b, off, (int) v);
        put32le(b, off + 4, (int) (v >>> 32));
    }

    private static void writeAscii(ByteArrayOutputStream out, String s) {
        byte[] a = s.getBytes(StandardCharsets.US_ASCII);
        out.write(a, 0, a.length);
    }

    private static void write16be(ByteArrayOutputStream out, int v) {
        out.write((v >>> 8) & 0xFF);
        out.write(v & 0xFF);
    }

    private static void write32be(ByteArrayOutputStream out, long v) {
        out.write((int) ((v >>> 24) & 0xFF));
        out.write((int) ((v >>> 16) & 0xFF));
        out.write((int) ((v >>> 8) & 0xFF));
        out.write((int) (v & 0xFF));
    }
}
