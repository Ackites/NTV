package com.ntv.player.disc;

import com.ntv.player.Texts;

import java.io.IOException;
import java.nio.charset.StandardCharsets;
import java.util.ArrayList;
import java.util.Collections;
import java.util.List;

/**
 * Minimal read-only ISO-9660 (ECMA-119) file system reader used as a fallback for DVD ISOs that
 * lack UDF descriptors (or carry only an ISO-9660 Primary Volume Descriptor).
 *
 * <p>Implements only what disc playback needs: Primary Volume Descriptor discovery from sector 16
 * ({@code CD001}), root directory record parsing, case-insensitive path lookup, directory listing
 * with sector-boundary zero-padding and {@code ;1} version suffix stripping, and ISO-9660 Level 3
 * multi-extent file merging (flag bit {@code 0x80}).
 *
 * <p>All image descriptors are treated as untrusted input: lengths and block offsets are validated
 * and malformed descriptors report a {@link DiscException} rather than leaking runtime exceptions.
 */
public final class Iso9660 {
    private static final int SECTOR = 2048;
    private static final int FIRST_VD_SECTOR = 16;
    private static final int MAX_VD_SECTORS = 32;
    /** Directory reads are capped at 1 MiB (a DVD VIDEO_TS directory is typically a few KiB). */
    private static final int MAX_DIRECTORY = 1 << 20;

    private static final int VD_TYPE_PRIMARY = 1;
    private static final int VD_TYPE_TERMINATOR = 255;
    private static final int FLAG_DIRECTORY = 0x02;
    private static final int FLAG_MULTI_EXTENT = 0x80;

    /** A file or directory inside an ISO-9660 volume with its image byte extents as {@code {offset, length}}. */
    public static final class Entry {
        public final String name;
        public final boolean directory;
        public final long size;
        public final List<long[]> extents;

        Entry(String name, boolean directory, long size, List<long[]> extents) {
            this.name = name;
            this.directory = directory;
            this.size = size;
            this.extents = extents;
        }
    }

    private final Bytes bytes;
    private int blockSize = SECTOR;
    private Entry root;

    private Iso9660(Bytes bytes) {
        this.bytes = SectorCache.wrap(bytes);
    }

    /** Opens an ISO-9660 volume from {@code bytes}, throwing {@link DiscException} if no valid PVD exists. */
    public static Iso9660 open(Bytes bytes) throws IOException {
        Iso9660 iso = new Iso9660(bytes);
        iso.mount();
        return iso;
    }

    /**
     * Whether {@code head} contains an ISO-9660 Primary Volume Descriptor ({@code CD001}, type 1, version 1)
     * in sectors 16..31.
     */
    public static boolean recognizes(byte[] head, int length) {
        for (int sector = FIRST_VD_SECTOR; sector < MAX_VD_SECTORS && (sector + 1) * SECTOR <= length; sector++) {
            int off = sector * SECTOR;
            if (!hasStandardId(head, off)) return false;
            int type = head[off] & 0xFF;
            if (type == VD_TYPE_PRIMARY && (head[off + 6] & 0xFF) == 1) return true;
            if (type == VD_TYPE_TERMINATOR) return false;
        }
        return false;
    }

    public Entry root() {
        return root;
    }

    /** Looks up a path case-insensitively (for example {@code find("VIDEO_TS")}); null when absent. */
    public Entry find(String... path) throws IOException {
        Entry current = root;
        for (String segment : path) {
            if (current == null || !current.directory) return null;
            List<Entry> match = scanDir(current, segment, null);
            current = match.isEmpty() ? null : match.get(0);
        }
        return current;
    }

    /** Lists all child files and subdirectories of {@code directory} (excluding {@code .} and {@code ..}). */
    public List<Entry> list(Entry directory) throws IOException {
        return scanDir(directory, null, null);
    }

    /** Lists child entries whose lowercase extension matches one of {@code extensions}. */
    List<Entry> listByExtensions(Entry directory, String... extensions) throws IOException {
        return scanDir(directory, null, extensions);
    }

    /** Reads a file's full content (capped at {@code limit} bytes). */
    byte[] readFile(Entry entry, int limit) throws IOException {
        if (entry.size < 0 || entry.size > limit) {
            throw new DiscException(Texts.get("disc.udf_dir_size", "name", entry.name));
        }
        byte[] data = new byte[(int) entry.size];
        int pos = 0;
        for (long[] e : entry.extents) {
            int n = (int) Math.min(e[1], data.length - pos);
            if (n <= 0) break;
            if (bytes.read(e[0], data, pos, n) < n) {
                throw new DiscException(Texts.get("disc.incomplete_dir", "name", entry.name));
            }
            pos += n;
        }
        if (pos < data.length) {
            throw new DiscException(Texts.get("disc.incomplete_dir", "name", entry.name));
        }
        return data;
    }

    // ---------------------------------------------------------------- Mounting

    private void mount() throws IOException {
        byte[] pvd = null;
        for (int sector = FIRST_VD_SECTOR; sector < MAX_VD_SECTORS; sector++) {
            byte[] vd = bytes.readFully((long) sector * SECTOR, SECTOR);
            if (!hasStandardId(vd, 0)) break;
            int type = vd[0] & 0xFF;
            if (type == VD_TYPE_PRIMARY && (vd[6] & 0xFF) == 1) {
                pvd = vd;
                break;
            }
            if (type == VD_TYPE_TERMINATOR) break;
        }
        if (pvd == null) throw new DiscException(Texts.get("disc.udf_no_volume"));
        blockSize = Udf.u16(pvd, 128);
        if (blockSize != SECTOR) throw new DiscException(Texts.get("disc.udf_block_size", "size", blockSize));

        // ECMA-119 §8.4.18: 34-byte Root Directory Record starts at byte offset 156 (BP 157).
        int recLen = pvd[156] & 0xFF;
        if (recLen < 34 || 156 + recLen > SECTOR) {
            throw new DiscException(Texts.get("disc.udf_bad_root"));
        }
        int flags = pvd[156 + 25] & 0xFF;
        if ((flags & FLAG_DIRECTORY) == 0) {
            throw new DiscException(Texts.get("disc.udf_bad_root"));
        }
        int xarLen = pvd[156 + 1] & 0xFF;
        long lba = Udf.u32(pvd, 156 + 2);
        long size = Udf.u32(pvd, 156 + 10);
        long byteOffset = (lba + xarLen) * (long) blockSize;
        List<long[]> extents = size > 0
                ? Collections.singletonList(new long[] {byteOffset, size})
                : Collections.emptyList();
        root = new Entry("", true, size, extents);
    }

    // ---------------------------------------------------------------- Directory scanning

    private List<Entry> scanDir(Entry directory, String target, String[] extensions) throws IOException {
        List<Entry> result = target == null ? new ArrayList<>() : null;
        byte[] data = readFile(directory, MAX_DIRECTORY);
        int pos = 0;

        // Pending ISO-9660 Level 3 multi-extent entry accumulation (consecutive records with 0x80 set).
        String multiName = null;
        boolean multiDir = false;
        long multiSize = 0;
        List<long[]> multiExtents = null;

        while (pos < data.length) {
            int recLen = data[pos] & 0xFF;
            if (recLen == 0) {
                // Directory records never cross a logical block boundary; zero bytes pad to the next block.
                int nextBlock = ((pos / blockSize) + 1) * blockSize;
                if (nextBlock <= pos) break;
                pos = nextBlock;
                continue;
            }
            int blockEnd = Math.min(data.length, ((pos / blockSize) + 1) * blockSize);
            if (recLen < 34 || pos + recLen > blockEnd) {
                throw new DiscException(Texts.get("disc.udf_bad_entry", "name", directory.name));
            }
            int nameLen = data[pos + 32] & 0xFF;
            if (33 + nameLen > recLen) {
                throw new DiscException(Texts.get("disc.udf_bad_entry", "name", directory.name));
            }

            // Skip self (0x00) and parent (0x01) records.
            boolean special = nameLen == 1 && (data[pos + 33] == 0x00 || data[pos + 33] == 0x01);
            if (!special && nameLen > 0) {
                int xarLen = data[pos + 1] & 0xFF;
                long lba = Udf.u32(data, pos + 2);
                long size = Udf.u32(data, pos + 10);
                int flags = data[pos + 25] & 0xFF;
                boolean isDir = (flags & FLAG_DIRECTORY) != 0;
                boolean hasMore = (flags & FLAG_MULTI_EXTENT) != 0;
                String name = decodeName(data, pos + 33, nameLen);
                long byteOff = (lba + xarLen) * (long) blockSize;

                if (multiExtents != null && name.equalsIgnoreCase(multiName)) {
                    if (size > 0) multiExtents.add(new long[] {byteOff, size});
                    multiSize += size;
                    if (!hasMore) {
                        Entry entry = new Entry(multiName, multiDir, multiSize, Collections.unmodifiableList(multiExtents));
                        multiName = null;
                        multiExtents = null;
                        multiSize = 0;
                        if (collect(entry, target, extensions, result)) return Collections.singletonList(entry);
                    }
                } else {
                    if (multiExtents != null) {
                        Entry dangling = new Entry(multiName, multiDir, multiSize, Collections.unmodifiableList(multiExtents));
                        multiName = null;
                        multiExtents = null;
                        multiSize = 0;
                        if (collect(dangling, target, extensions, result)) return Collections.singletonList(dangling);
                    }
                    if (hasMore) {
                        multiName = name;
                        multiDir = isDir;
                        multiSize = size;
                        multiExtents = new ArrayList<>();
                        if (size > 0) multiExtents.add(new long[] {byteOff, size});
                    } else {
                        List<long[]> extents = size > 0
                                ? Collections.singletonList(new long[] {byteOff, size})
                                : Collections.emptyList();
                        Entry entry = new Entry(name, isDir, size, extents);
                        if (collect(entry, target, extensions, result)) return Collections.singletonList(entry);
                    }
                }
            }
            pos += recLen;
        }
        if (multiExtents != null) {
            Entry dangling = new Entry(multiName, multiDir, multiSize, Collections.unmodifiableList(multiExtents));
            if (collect(dangling, target, extensions, result)) return Collections.singletonList(dangling);
        }
        return result == null ? Collections.emptyList() : result;
    }

    /** Returns true when {@code target} matched (caller can short-circuit); otherwise appends to {@code result} when accepted. */
    private static boolean collect(Entry entry, String target, String[] extensions, List<Entry> result) {
        if (target != null) {
            return entry.name.equalsIgnoreCase(target);
        }
        if (extensions == null || matchesExtension(entry.name, extensions)) {
            result.add(entry);
        }
        return false;
    }

    private static boolean matchesExtension(String name, String[] extensions) {
        String ext = Udf.extension(name);
        for (String want : extensions) {
            if (want.equals(ext)) return true;
        }
        return false;
    }

    private static boolean hasStandardId(byte[] buf, int off) {
        return off + 7 <= buf.length
                && buf[off + 1] == 'C'
                && buf[off + 2] == 'D'
                && buf[off + 3] == '0'
                && buf[off + 4] == '0'
                && buf[off + 5] == '1';
    }

    /** Strips ISO-9660 {@code ;version} suffix and any trailing dot from a file identifier. */
    static String decodeName(byte[] data, int off, int len) {
        String raw = new String(data, off, len, StandardCharsets.ISO_8859_1);
        int semi = raw.indexOf(';');
        if (semi >= 0) raw = raw.substring(0, semi);
        if (raw.endsWith(".")) raw = raw.substring(0, raw.length() - 1);
        return raw;
    }
}
