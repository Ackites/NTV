package com.ntv.player.disc;

import static com.ntv.player.TestRunner.check;

import com.ntv.player.TestRunner;
import java.io.IOException;
import java.nio.file.Files;
import java.nio.file.Path;
import java.nio.file.Paths;
import java.util.ArrayList;
import java.util.Arrays;
import java.util.List;

/**
 * The disc format tests (the M2TS conversion, the UDF and the format detection), run on a desktop JVM against the samples in tests/fixtures/disc (without JUnit, every method whose name starts with test being run in turn).
 * The samples: main.m2ts (ffmpeg -mpegts_m2ts_mode 1); bd.iso (UDF 2.50 burnt by Windows IMAPI2 with a metadata partition: in BDMV/STREAM
 * 00000.m2ts is small and 00001.m2ts is identical to main.m2ts); dvd.iso (VIDEO_TS only). Run: node ext/ntv-player/android/test-disc.mjs
 */
public final class DiscTest {
    private static Path fixtures;

    public static void main(String[] args) throws Exception {
        fixtures = Paths.get(args.length > 0 ? args[0] : "ext/ntv-player/tests/fixtures/disc");
        TestRunner.run(DiscTest.class, false);
    }

    // ---------------------------------------------------------------- Utilities

    private static byte[] fixture(String name) throws IOException {
        return Files.readAllBytes(fixtures.resolve(name));
    }

    /** A file in memory (whose bytes can be changed to imitate damage or encryption). */
    private static Bytes memory(byte[] data) {
        return new Bytes() {
            @Override
            public int read(long position, byte[] buffer, int offset, int length) {
                if (position >= data.length) return 0;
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

    /** Reads the whole logical stream through the layout (in M2TS bytes). */
    private static byte[] logical(DiscLayout layout, byte[] file) {
        byte[] out = new byte[(int) layout.length];
        long pos = 0;
        while (pos < out.length) {
            long[] at = layout.locate(pos);
            int n = (int) Math.min(at[1], out.length - pos);
            System.arraycopy(file, (int) at[0], out, (int) pos, n);
            pos += n;
        }
        return out;
    }

    // ---------------------------------------------------------------- M2TS

    public void testM2tsDetectsSourcePacketsAndMapsOffsets() throws Exception {
        byte[] m2ts = fixture("main.m2ts");
        check(M2ts.looksLike(m2ts, m2ts.length), "认不出 M2TS");
        // Ordinary TS (with the sync byte at the start of every 188 bytes) does not count
        byte[] ts = new byte[188 * 8];
        for (int i = 0; i < 8; i++) ts[i * 188] = 0x47;
        check(!M2ts.looksLike(ts, ts.length), "把普通 TS 当成了 M2TS");
        check(M2ts.sourceOffset(0) == 4, "第 0 字节");
        check(M2ts.sourceOffset(187) == 191, "第一个包的最后一个字节");
        check(M2ts.sourceOffset(188) == 196, "第二个包的第一个字节");
        check(M2ts.tsLength(192 * 3 + 100) == 188 * 3, "不完整的最后一个源包要丢掉");
        // After the conversion every TS packet starts with the sync byte
        for (int p = 0; p < m2ts.length / 192; p++) check(m2ts[(int) M2ts.sourceOffset(p * 188L)] == 0x47, "第 " + p + " 个包");
    }

    /** Verifies buffered M2ts.Stripper matches packet-by-packet stripping across arbitrary seeks, trickle 3-byte reads and tiny output buffers. */
    public void testM2tsStripperHandlesArbitraryChunkingAndSeeks() throws Exception {
        byte[] m2ts = fixture("main.m2ts");
        int packets = m2ts.length / M2ts.SOURCE_PACKET;
        byte[] expected = new byte[packets * M2ts.TS_PACKET];
        for (int p = 0; p < packets; p++) {
            System.arraycopy(m2ts, p * M2ts.SOURCE_PACKET + M2ts.HEADER, expected, p * M2ts.TS_PACKET, M2ts.TS_PACKET);
        }
        M2ts.Stripper stripper = new M2ts.Stripper();
        // Trickle upstream (7 bytes max per read) + odd output buffer (19 bytes)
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
        // Mid-packet seek (TS offset 500)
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
        check(m2ts.kind == DiscLayout.Kind.M2TS, "M2TS：" + m2ts.kind);
        check(m2ts.tsLength() == M2ts.tsLength(fixture("main.m2ts").length), "TS 长度");
        byte[] other = new byte[64 * 1024];
        for (int i = 0; i < other.length; i++) other[i] = (byte) (i * 31);
        check(probe(other).isPlain(), "随便的数据当成了光盘格式");
        check(probe(new byte[10]).isPlain(), "很短的文件");
    }

    // ---------------------------------------------------------------- UDF and ISO

    public void testUdfFindsBluRayFilesWithMatchingExtents() throws Exception {
        byte[] iso = fixture("bd.iso");
        check(Udf.recognizes(iso, DiscLayout.PROBE_BYTES), "认不出 UDF");
        Udf udf = Udf.open(memory(iso));
        check(udf.usesMetadataPartition(), "样本应是带元数据分区的 UDF 2.50");
        Udf.Entry stream = udf.find("bdmv", "Stream");
        check(stream != null && stream.directory, "找不到 BDMV/STREAM（不分大小写）");
        List<String> names = new ArrayList<>();
        for (Udf.Entry e : udf.list(stream)) names.add(e.name + ":" + e.size);
        check(names.contains("00000.m2ts:12288") && names.contains("00001.m2ts:24576"), "文件列表：" + names);
        check(udf.find("BDMV", "PLAYLIST", "00000.mpls") != null, "找不到播放列表文件");
        check(udf.find("BDMV", "没有") == null, "不存在的文件应为 null");
    }

    public void testIsoMainFeatureIsLargestM2tsByteForByte() throws Exception {
        byte[] iso = fixture("bd.iso");
        DiscLayout layout = probe(iso);
        check(layout.kind == DiscLayout.Kind.ISO, "ISO：" + layout.kind);
        check("00001.m2ts".equals(layout.clip), "正片：" + layout.clip);
        check(Arrays.equals(logical(layout, iso), fixture("main.m2ts")), "逻辑流与原文件不同");
        check(layout.locate(layout.length) == null, "越过结尾应为 null");
    }

    public void testIsoRejectsDvdAndEncryptedDiscs() throws Exception {
        try {
            probe(fixture("dvd.iso"));
            throw new AssertionError("DVD 应报错");
        } catch (DiscException e) {
            // No app here, so no texts: the key stands for the reason (Texts)
            check("disc.dvd".equals(e.getMessage()), e.getMessage());
        }
        // The sync byte of the feature's first source packet is changed: taken for an encrypted one
        byte[] iso = fixture("bd.iso").clone();
        DiscLayout layout = probe(iso);
        long first = layout.locate(0)[0];
        iso[(int) first + M2ts.HEADER] = 0x12;
        try {
            probe(iso);
            throw new AssertionError("加密的原盘应报错");
        } catch (DiscException e) {
            check("disc.encrypted".equals(e.getMessage()), e.getMessage());
        }
    }

    /**
     * Corrupting the image's descriptors (untrusted input): either it is still recognized or a {@link DiscException} reports it (a reason for the user),
     * never letting a runtime exception such as an index out of bounds escape (the player would take it for a network error).
     * Only the bytes really read while parsing are changed (the ranges read from the intact image are recorded first), since random changes across the whole image would mostly land where nothing reads.
     */
    public void testIsoCorruptDescriptorsOnlyThrowDiscException() throws Exception {
        byte[] original = fixture("bd.iso");
        List<long[]> touched = new ArrayList<>();
        DiscLayout.probe(recording(original, touched), Arrays.copyOf(original, DiscLayout.PROBE_BYTES), DiscLayout.PROBE_BYTES);
        // The detection read at the start (the volume recognition sequence) is left alone: changing it only means the UDF is not recognized
        List<Integer> positions = new ArrayList<>();
        for (long[] r : touched) for (long p = Math.max(r[0], DiscLayout.PROBE_BYTES); p < r[0] + r[1] && p < original.length; p++) positions.add((int) p);
        check(positions.size() > 2048, "读到的字节太少：" + positions.size());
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
                // Unrecognized with a reason reported: fine
            } catch (RuntimeException | OutOfMemoryError e) {
                throw new AssertionError("第 " + round + " 轮漏出了 " + e, e);
            }
        }
    }

    /** A file in memory recording the ranges read as {position, length}. */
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

    /** The reason for the user when a player error wraps a DiscException (a few causes deep); null for other errors. */
    public void testDiscExceptionReasonFromCauseChain() throws Exception {
        DiscException disc = new DiscException("加密的蓝光原盘（AACS），不能直接播放");
        Exception wrapped = new RuntimeException("播放出错", new IOException("加载出错", disc));
        check("加密的蓝光原盘（AACS），不能直接播放".equals(DiscException.reasonOf(wrapped)), "取不到原因");
        check(DiscException.reasonOf(new IOException("网络")) == null, "别的错误应为 null");
        check(DiscException.reasonOf(null) == null, "null");
    }

    public void testIsoTruncatedImageFailsCleanly() throws Exception {
        byte[] iso = Arrays.copyOf(fixture("bd.iso"), 300 * 2048);
        try {
            probe(iso);
            throw new AssertionError("不完整的镜像应报错");
        } catch (DiscException e) {
            check(!e.getMessage().isEmpty(), "没有原因");
        }
    }

    /** SectorCache must clamp requests against file length and never issue a second past-EOF read (which causes HTTP 416). */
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

        // Also verify unknown length (-1): a short read at EOF must not trigger a second read starting at pos == iso.length.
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
}
