package com.ntv.player.disc;

import java.io.IOException;
import java.lang.reflect.Method;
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
        boolean runBench = args.length > 1 && "bench".equals(args[1]);
        int failed = 0;
        List<Method> tests = new ArrayList<>();
        for (Method m : DiscTest.class.getDeclaredMethods()) {
            if (runBench ? m.getName().startsWith("bench") : m.getName().startsWith("test")) tests.add(m);
        }
        tests.sort((a, b) -> a.getName().compareTo(b.getName()));
        for (Method m : tests) {
            try {
                m.invoke(new DiscTest());
                System.out.printf("ok    %s%n", m.getName());
            } catch (java.lang.reflect.InvocationTargetException e) {
                failed++;
                System.out.printf("FAIL  %s%n", m.getName());
                e.getCause().printStackTrace(System.out);
            }
        }
        System.out.printf("%d tests, %d failed%n", tests.size(), failed);
        System.exit(failed == 0 ? 0 : 1);
    }

    // ---------------------------------------------------------------- Utilities

    private static void check(boolean condition, String message) {
        if (!condition) throw new AssertionError(message);
    }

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

    // ---------------------------------------------------------------- Benchmarks (run with `bench` arg)

    /** Builds a valid UDF 2.50 Blu-ray ISO in memory with `clips` .m2ts files in BDMV/STREAM and realistic sibling directories. */
    private static byte[] syntheticBluRayIso(int clips) {
        final int S = 2048;
        int physStart = 300;
        // Metadata partition layout:
        // block 0: FSD
        // block 1: root FE, block 2: root dir data (AACS, CERTIFICATE, BDMV)
        // block 3: dummy sibling FE
        // block 4: BDMV FE, block 5: BDMV dir data (10 siblings + STREAM)
        // block 6: STREAM FE
        // blocks 7..22: STREAM dir data (up to 16 sectors = 32 KiB for 200+ FIDs)
        // blocks 23..(23+clips-1): clip FEs
        int metaBlocks = 23 + clips;
        int videoPhysBlock = 1 + metaBlocks; // physical block for main clip data
        int totalSectors = physStart + videoPhysBlock + 16;
        byte[] iso = new byte[totalSectors * S];

        // VRS at sector 16: NSR03
        System.arraycopy("NSR03".getBytes(java.nio.charset.StandardCharsets.US_ASCII), 0, iso, 16 * S + 1, 5);

        // AVDP at sector 256 -> VDS starts at sector 257, length 16 sectors
        int avdp = 256 * S;
        put16(iso, avdp, 2);
        put32(iso, avdp + 16, 16 * S);
        put32(iso, avdp + 20, 257);

        // VDS: 4 filler descriptors (PVD, IUVD, etc.), then PD at 261, LVD at 263, TD at 264
        int pd = 261 * S;
        put16(iso, pd, 5);
        put16(iso, pd + 22, 0); // partition number
        put32(iso, pd + 188, physStart);

        int lvd = 263 * S;
        put16(iso, lvd, 6);
        put32(iso, lvd + 212, S);
        put32(iso, lvd + 248 + 4, 0); // FSD block 0 in metadata partition (ref 1)
        put16(iso, lvd + 248 + 8, 1);
        put32(iso, lvd + 268, 2); // 2 partition maps
        // Map 0: physical (type 1, len 6)
        iso[lvd + 440] = 1;
        iso[lvd + 441] = 6;
        put16(iso, lvd + 444, 0);
        // Map 1: metadata (type 2, len 64)
        int m1 = lvd + 446;
        iso[m1] = 2;
        iso[m1 + 1] = 64;
        byte[] metaId = "*UDF Metadata Partition".getBytes(java.nio.charset.StandardCharsets.US_ASCII);
        System.arraycopy(metaId, 0, iso, m1 + 5, metaId.length);
        put16(iso, m1 + 38, 0);
        put32(iso, m1 + 40, 0); // metadata FE at physical block 0

        put16(iso, 264 * S, 8); // TD

        // Physical block 0: Metadata file FE (extent at physical block 1, metaBlocks * S bytes)
        writeFe(iso, physStart * S, false, (long) metaBlocks * S, 1, (long) metaBlocks * S);

        int metaBase = (physStart + 1) * S;
        // Meta block 0: FSD -> root FE at meta block 1, part 1
        put16(iso, metaBase, 256);
        put32(iso, metaBase + 400 + 4, 1);
        put16(iso, metaBase + 400 + 8, 1);

        // Meta block 3: dummy sibling FE (for non-matching dirs/files)
        writeFe(iso, metaBase + 3 * S, true, 0, 0, 0);

        // Root dir data at meta block 2
        int rootDirLen = writeDir(iso, metaBase + 2 * S,
                new String[] {"AACS", "CERTIFICATE", "ANY!", "BDMV"},
                new int[] {3, 3, 3, 4});
        writeFe(iso, metaBase + 1 * S, true, rootDirLen, 2, rootDirLen);

        // BDMV dir data at meta block 5 (10 siblings + STREAM at the end)
        String[] bdmvNames = {"AUXDATA", "BACKUP", "BDJO", "CLIPINF", "JAR", "META", "PLAYLIST", "index.bdmv", "MovieObject.bdmv", "STREAM"};
        int[] bdmvBlocks = {3, 3, 3, 3, 3, 3, 3, 3, 3, 6};
        int bdmvDirLen = writeDir(iso, metaBase + 5 * S, bdmvNames, bdmvBlocks);
        writeFe(iso, metaBase + 4 * S, true, bdmvDirLen, 5, bdmvDirLen);

        // STREAM dir data at meta blocks 7..22
        String[] clipNames = new String[clips];
        int[] clipBlocks = new int[clips];
        for (int i = 0; i < clips; i++) {
            clipNames[i] = String.format("%05d.m2ts", i);
            clipBlocks[i] = 23 + i;
            long clipSize = (i == clips * 3 / 4) ? 8L * S : S;
            // adType=1 (long AD) pointing into physical partition (ref 0)
            writeLongAdFe(iso, metaBase + (23 + i) * S, clipSize, videoPhysBlock, 0);
        }
        int streamDirLen = writeDir(iso, metaBase + 7 * S, clipNames, clipBlocks);
        writeFe(iso, metaBase + 6 * S, true, streamDirLen, 7, streamDirLen);

        // First M2TS sync byte in physical video sector
        iso[(physStart + videoPhysBlock) * S + M2ts.HEADER] = 0x47;
        return iso;
    }

    private static void writeFe(byte[] iso, int off, boolean dir, long size, int extentBlock, long extentLen) {
        put16(iso, off, 261); // TAG_FE
        iso[off + 16 + 11] = (byte) (dir ? 4 : 5);
        put64(iso, off + 56, size);
        put16(iso, off + 16 + 18, 0); // adType 0 (short)
        put32(iso, off + 168, 0); // eaLength
        if (extentLen > 0) {
            put32(iso, off + 172, 8); // adLength
            put32(iso, off + 176, (int) extentLen);
            put32(iso, off + 180, extentBlock);
        }
    }

    private static void writeLongAdFe(byte[] iso, int off, long size, int physBlock, int partRef) {
        put16(iso, off, 261);
        iso[off + 16 + 11] = 5;
        put64(iso, off + 56, size);
        put16(iso, off + 16 + 18, 1); // adType 1 (long)
        put32(iso, off + 168, 0);
        put32(iso, off + 172, 16);
        put32(iso, off + 176, (int) size);
        put32(iso, off + 180, physBlock);
        put16(iso, off + 184, partRef);
    }

    private static int writeDir(byte[] iso, int off, String[] names, int[] icbBlocks) {
        int pos = 0;
        for (int i = 0; i < names.length; i++) {
            byte[] ascii = names[i].getBytes(java.nio.charset.StandardCharsets.ISO_8859_1);
            int nameLen = ascii.length + 1;
            int at = off + pos;
            put16(iso, at, 257); // TAG_FID
            iso[at + 18] = 0;
            iso[at + 19] = (byte) nameLen;
            put32(iso, at + 20, 2048); // icbLength
            put32(iso, at + 24, icbBlocks[i]);
            put16(iso, at + 28, 1); // metadata partition ref 1
            put16(iso, at + 36, 0); // implUse
            iso[at + 38] = 8; // OSTA 8-bit compression
            System.arraycopy(ascii, 0, iso, at + 39, ascii.length);
            pos += (38 + nameLen + 3) & ~3;
        }
        return pos;
    }

    private static void put16(byte[] b, int off, int v) {
        b[off] = (byte) (v & 0xFF);
        b[off + 1] = (byte) ((v >>> 8) & 0xFF);
    }

    private static void put32(byte[] b, int off, int v) {
        b[off] = (byte) (v & 0xFF);
        b[off + 1] = (byte) ((v >>> 8) & 0xFF);
        b[off + 2] = (byte) ((v >>> 16) & 0xFF);
        b[off + 3] = (byte) ((v >>> 24) & 0xFF);
    }

    private static void put64(byte[] b, int off, long v) {
        put32(b, off, (int) v);
        put32(b, off + 4, (int) (v >>> 32));
    }

    /** Measures UDF Blu-ray ISO mount/probe read RPC count & simulated 20ms-RTT wall time on bd.iso and a 200-clip synthetic Blu-ray ISO. */
    public void benchUdfIsoReads() throws Exception {
        byte[] real = fixture("bd.iso");
        List<long[]> realReads = new ArrayList<>();
        DiscLayout realLayout = DiscLayout.probe(recording(real, realReads), Arrays.copyOf(real, DiscLayout.PROBE_BYTES), DiscLayout.PROBE_BYTES);
        check("00001.m2ts".equals(realLayout.clip), realLayout.clip);
        long realBytes = 0;
        for (long[] r : realReads) realBytes += r[1];
        System.out.printf("      [bench] UDF probe bd.iso:          %d read RPCs, %d bytes (sim 20ms RTT: %d ms)%n",
                realReads.size(), realBytes, realReads.size() * 20L);

        byte[] big = syntheticBluRayIso(200);
        List<long[]> bigReads = new ArrayList<>();
        long began = System.nanoTime();
        DiscLayout bigLayout = DiscLayout.probe(recording(big, bigReads), Arrays.copyOf(big, DiscLayout.PROBE_BYTES), DiscLayout.PROBE_BYTES);
        double cpuMs = (System.nanoTime() - began) / 1e6;
        check("00150.m2ts".equals(bigLayout.clip), "expected 00150.m2ts, got " + bigLayout.clip);
        long bigBytes = 0;
        for (long[] r : bigReads) bigBytes += r[1];
        System.out.printf("      [bench] UDF probe 200-clip BD ISO: %d read RPCs, %d bytes, cpu=%.2f ms (sim 20ms RTT: %d ms)%n",
                bigReads.size(), bigBytes, cpuMs, bigReads.size() * 20L);
    }

    /** Measures 64 MiB M2TS 4-byte header stripping throughput & upstream read count using buffered M2ts.Stripper. */
    public void benchM2tsStrip64MiB() throws Exception {
        final int packets = 349_525; // ~64 MiB of 192-byte M2TS packets
        final int rawLen = packets * M2ts.SOURCE_PACKET;
        byte[] raw = new byte[rawLen];
        for (int p = 0; p < packets; p++) raw[p * M2ts.SOURCE_PACKET + M2ts.HEADER] = 0x47;
        final int[] upstreamCalls = {0};
        final int[] pos = {0};
        final java.util.concurrent.locks.ReentrantLock lock = new java.util.concurrent.locks.ReentrantLock();
        M2ts.Stripper stripper = new M2ts.Stripper();
        stripper.reset(0);
        M2ts.Stripper.Source source = (dst, off, len) -> {
            lock.lock();
            try {
                if (pos[0] >= rawLen) return -1;
                upstreamCalls[0]++;
                int k = Math.min(len, rawLen - pos[0]);
                System.arraycopy(raw, pos[0], dst, off, k);
                pos[0] += k;
                return k;
            } finally {
                lock.unlock();
            }
        };
        byte[] out = new byte[32 * 1024];
        long began = System.nanoTime();
        long totalOut = 0;
        for (int n; (n = stripper.read(source, out, 0, out.length)) >= 0; ) totalOut += n;
        double ms = (System.nanoTime() - began) / 1e6;
        check(totalOut == (long) packets * M2ts.TS_PACKET, "wrong ts bytes: " + totalOut);
        System.out.printf("      [bench] M2TS strip 64MiB: %.2f ms (%.1f MiB/s), upstreamCalls=%d%n",
                ms, (totalOut / (1024.0 * 1024.0)) / (ms / 1000.0), upstreamCalls[0]);
    }
}
