package com.ntv.player.disc;

import com.ntv.player.Texts;

import java.io.IOException;
import java.nio.charset.StandardCharsets;
import java.util.ArrayList;
import java.util.Arrays;
import java.util.LinkedHashMap;
import java.util.List;
import java.util.Locale;
import java.util.Map;

/**
 * A read-only UDF file system (ECMA-167 / OSTA UDF) just enough to find a file inside a Blu-ray ISO and compute its byte extents in the image:
 * Blu-ray uses UDF 2.50 (file and directory descriptions live in a "metadata partition", itself a file in the physical partition) while DVDs and other discs mostly use 1.02 to 2.01.
 *
 * <p>Only what playback needs: the anchor (sector 256, or the last sector when that is wrong) → the partition and logical volume in the volume descriptor sequence (logical block size, partition map,
 * the file set descriptor's position) → the root directory → lookup by name level by layer. File entries support the plain (tag 261) and extended (tag 266) forms
 * and allocation descriptors support the short, long and extended forms, embedded data and the continuation allocation descriptor (tag 258, at most 32 levels).
 * Unsupported ones (several physical partitions, virtual partitions, sparse partitions) report "unsupported". Every integer is little-endian.
 *
 * <p>The image is untrusted input (a file on a cloud drive may be damaged): lengths and block numbers in descriptors are read as unsigned longs and checked,
 * and a wrong one reports a {@link DiscException} (a reason for the user) rather than letting a runtime exception such as an index out of bounds escape.
 */
public final class Udf {
    private static final int SECTOR = 2048;
    private static final int TAG_AVDP = 2;
    private static final int TAG_PD = 5;
    private static final int TAG_LVD = 6;
    private static final int TAG_TD = 8;
    private static final int TAG_FSD = 256;
    private static final int TAG_FID = 257;
    private static final int TAG_AED = 258;
    private static final int TAG_FE = 261;
    private static final int TAG_EFE = 266;
    /** At most this much directory data is read (a Blu-ray directory is only a few KB). */
    private static final int MAX_DIRECTORY = 1 << 20;
    private static final int MAX_AED_DEPTH = 32;

    /** A file or directory: the name, the size and the data's extents in the image (byte offset, length). */
    public static final class Entry {
        public final String name;
        public final boolean directory;
        public final long size;
        /** The data's extents in the image as {offset, length} items in file order; empty for a small file embedded in its file entry ({@link #embedded}). */
        public final List<long[]> extents;
        final byte[] embedded;

        Entry(String name, boolean directory, long size, List<long[]> extents, byte[] embedded) {
            this.name = name;
            this.directory = directory;
            this.size = size;
            this.extents = extents;
            this.embedded = embedded;
        }
    }

    private final Bytes bytes;
    private int blockSize = SECTOR;
    /** The physical partitions' first sectors (partition number → first logical sector). */
    private int physicalPartition = -1;
    private long physicalStart;
    /** The partition map: the index is the partition reference number (the partitionReference of an lb_addr). */
    private final List<int[]> maps = new ArrayList<>();
    /** The metadata partition (UDF 2.50): the extents of the metadata file in the physical partition, where block numbers become byte offsets in that file and then image offsets through the extents. */
    private List<long[]> metadataExtents;
    private Entry root;

    private static final int MAP_PHYSICAL = 1;
    private static final int MAP_METADATA = 2;

    private Udf(Bytes bytes) {
        this.bytes = new SectorCache(bytes);
    }

    /**
     * Bounded LRU aligned-window cache (256 KiB windows, up to 2 MiB RAM) for UDF metadata parsing.
     * Collapses dozens to hundreds of serial 2 KiB descriptor/ICB reads across HTTP/SMB into 1–3 bulk range reads.
     */
    private static final class SectorCache implements Bytes {
        private static final int WINDOW = 256 * 1024;
        private static final int MAX_WINDOWS = 8;

        private final Bytes inner;
        private final Map<Long, byte[]> pages = new LinkedHashMap<Long, byte[]>(16, 0.75f, true) {
            @Override
            protected boolean removeEldestEntry(Map.Entry<Long, byte[]> eldest) {
                return size() > MAX_WINDOWS;
            }
        };

        SectorCache(Bytes inner) {
            this.inner = inner;
        }

        @Override
        public int read(long position, byte[] buffer, int offset, int length) throws IOException {
            if (position < 0 || length <= 0) return 0;
            int total = 0;
            long pos = position;
            while (total < length) {
                long index = pos / WINDOW;
                byte[] page = pages.get(index);
                if (page == null) {
                    page = fetch(index * WINDOW);
                    pages.put(index, page);
                }
                int inPage = (int) (pos - index * WINDOW);
                if (inPage >= page.length) break;
                int copy = Math.min(length - total, page.length - inPage);
                System.arraycopy(page, inPage, buffer, offset + total, copy);
                pos += copy;
                total += copy;
                if (page.length < WINDOW) break;
            }
            return total;
        }

        private byte[] fetch(long start) throws IOException {
            long len = inner.length();
            int want = WINDOW;
            if (len >= 0) {
                if (start >= len) return new byte[0];
                want = (int) Math.min(WINDOW, len - start);
            }
            byte[] buf = new byte[want];
            // Bytes.read already fills up to `want` or EOF in one call, so never issue a second past-EOF request.
            int n = inner.read(start, buf, 0, want);
            if (n <= 0) return new byte[0];
            return n == want ? buf : Arrays.copyOf(buf, n);
        }

        @Override
        public long length() {
            return inner.length();
        }
    }

    /** Reads the image's UDF file system; a non-UDF one (a disc with only ISO 9660, say) is an error. */
    public static Udf open(Bytes bytes) throws IOException {
        Udf udf = new Udf(bytes);
        udf.mount();
        return udf;
    }

    /** Whether the image has UDF's volume recognition sequence (from sector 16: BEA01 ... NSR02 / NSR03 ... TEA01). Only the first few sectors are looked at, without reading the anchor. */
    public static boolean recognizes(byte[] head, int length) {
        for (int sector = 16; sector < 32 && (sector + 1) * SECTOR <= length; sector++) {
            String id = new String(head, sector * SECTOR + 1, 5, StandardCharsets.US_ASCII);
            if (id.equals("NSR02") || id.equals("NSR03")) return true;
            if (id.equals("TEA01")) return false;
        }
        return false;
    }

    public Entry root() {
        return root;
    }

    /** Whether file and directory descriptions live in the metadata partition (as on a UDF 2.50 Blu-ray); for tests. */
    boolean usesMetadataPartition() {
        return metadataExtents != null;
    }

    /** Looks up a path (case insensitively), such as `find("BDMV", "STREAM")`; null without one. */
    public Entry find(String... path) throws IOException {
        Entry current = root;
        for (String name : path) {
            if (current == null || !current.directory) return null;
            current = findChild(current, name);
        }
        return current;
    }

    /** Matches a child by FID name first so only the matching entry's File Entry sector is read. */
    private Entry findChild(Entry directory, String target) throws IOException {
        byte[] data = content(directory, MAX_DIRECTORY);
        int pos = 0;
        while (pos + 38 <= data.length) {
            int tag = u16(data, pos);
            if (tag != TAG_FID) break;
            int characteristics = data[pos + 18] & 0xFF;
            int nameLength = data[pos + 19] & 0xFF;
            long icbLength = u32(data, pos + 20) & 0x3FFFFFFFL;
            long icbBlock = u32(data, pos + 24);
            int icbPartition = u16(data, pos + 28);
            int implUseLength = u16(data, pos + 36);
            int nameStart = pos + 38 + implUseLength;
            boolean parent = (characteristics & 0x08) != 0;
            boolean deleted = (characteristics & 0x04) != 0;
            if (!parent && !deleted && icbLength > 0 && nameStart + nameLength <= data.length) {
                String name = dString(data, nameStart, nameLength);
                if (name.equalsIgnoreCase(target)) {
                    return entry(name, icbBlock, icbPartition);
                }
            }
            pos += (38 + implUseLength + nameLength + 3) & ~3;
        }
        return null;
    }

    /** The files and subdirectories of a directory (without the parent entry). */
    public List<Entry> list(Entry directory) throws IOException {
        return listFiltered(directory, null);
    }

    /** Lists only directory entries whose extension matches one of {@code extensions} (lowercase), avoiding File Entry reads for unrelated files. */
    List<Entry> listByExtensions(Entry directory, String... extensions) throws IOException {
        return listFiltered(directory, extensions);
    }

    private List<Entry> listFiltered(Entry directory, String[] extensions) throws IOException {
        List<Entry> result = new ArrayList<>();
        byte[] data = content(directory, MAX_DIRECTORY);
        int pos = 0;
        while (pos + 38 <= data.length) {
            int tag = u16(data, pos);
            if (tag != TAG_FID) break;
            int characteristics = data[pos + 18] & 0xFF;
            int nameLength = data[pos + 19] & 0xFF;
            long icbLength = u32(data, pos + 20) & 0x3FFFFFFFL;
            long icbBlock = u32(data, pos + 24);
            int icbPartition = u16(data, pos + 28);
            int implUseLength = u16(data, pos + 36);
            int nameStart = pos + 38 + implUseLength;
            boolean parent = (characteristics & 0x08) != 0;
            boolean deleted = (characteristics & 0x04) != 0;
            if (!parent && !deleted && icbLength > 0 && nameStart + nameLength <= data.length) {
                String name = dString(data, nameStart, nameLength);
                if (extensions == null || matchesExtension(name, extensions)) {
                    result.add(entry(name, icbBlock, icbPartition));
                }
            }
            pos += (38 + implUseLength + nameLength + 3) & ~3;
        }
        return result;
    }

    private static boolean matchesExtension(String name, String[] extensions) {
        String ext = extension(name);
        for (String want : extensions) if (want.equals(ext)) return true;
        return false;
    }

    // ---------------------------------------------------------------- Mounting

    private void mount() throws IOException {
        byte[] avdp = anchor();
        long vdsLength = u32(avdp, 16);
        long vdsSector = u32(avdp, 20);
        int vdsSectors = (int) Math.min(64, Math.max(1, vdsLength / SECTOR));
        byte[] vds = new byte[vdsSectors * SECTOR];
        int got = bytes.read(vdsSector * SECTOR, vds, 0, vds.length);
        byte[] lvd = null;
        for (int s = 0; s < vdsSectors; s++) {
            int off = s * SECTOR;
            if (off + SECTOR > got) {
                throw new DiscException(Texts.get("disc.incomplete", "position", (vdsSector + s) * SECTOR, "length", SECTOR));
            }
            int tag = u16(vds, off);
            if (tag == TAG_PD && physicalPartition < 0) {
                physicalPartition = u16(vds, off + 22);
                physicalStart = u32(vds, off + 188);
            } else if (tag == TAG_LVD && lvd == null) {
                lvd = Arrays.copyOfRange(vds, off, off + SECTOR);
            } else if (tag == TAG_TD) {
                break;
            }
        }
        if (lvd == null || physicalPartition < 0) throw new DiscException(Texts.get("disc.udf_no_volume"));
        blockSize = (int) u32(lvd, 212);
        if (blockSize != SECTOR) throw new DiscException(Texts.get("disc.udf_block_size", "size", blockSize));
        readMaps(lvd);
        byte[] fsd = read(lb(u32(lvd, 248 + 4), u16(lvd, 248 + 8)), SECTOR);
        if (u16(fsd, 0) != TAG_FSD) throw new DiscException(Texts.get("disc.udf_no_fileset"));
        root = entry("", u32(fsd, 400 + 4), u16(fsd, 400 + 8));
        if (!root.directory) throw new DiscException(Texts.get("disc.udf_bad_root"));
    }

    /** The anchor volume descriptor pointer: sector 256, or the last sector when that is wrong (some burning tools only write it at the end). */
    private byte[] anchor() throws IOException {
        byte[] d = bytes.readFully(256L * SECTOR, SECTOR);
        if (u16(d, 0) == TAG_AVDP) return d;
        long length = bytes.length();
        if (length > 0) {
            d = bytes.readFully((length / SECTOR - 1) * SECTOR, SECTOR);
            if (u16(d, 0) == TAG_AVDP) return d;
        }
        throw new DiscException(Texts.get("disc.udf_no_anchor"));
    }

    /** The partition map: type 1 is a physical partition while type 2 accepts only a UDF metadata partition, whose metadata file's extents are read. */
    private void readMaps(byte[] lvd) throws IOException {
        long count = u32(lvd, 268);
        int pos = 440;
        for (long i = 0; i < count && pos + 2 <= lvd.length; i++) {
            int type = lvd[pos] & 0xFF;
            int length = lvd[pos + 1] & 0xFF;
            if (length < 6) break;
            if (pos + length > lvd.length) throw new DiscException(Texts.get("disc.udf_bad_map"));
            if (type == 1) {
                maps.add(new int[] {MAP_PHYSICAL, u16(lvd, pos + 4)});
            } else if (type == 2 && length >= 64) {
                String id = new String(lvd, pos + 5, 23, StandardCharsets.US_ASCII);
                if (!id.startsWith("*UDF Metadata Partition")) {
                    throw new DiscException(Texts.get("disc.udf_partition_kind", "kind", id.trim()));
                }
                maps.add(new int[] {MAP_METADATA, u16(lvd, pos + 38)});
                metadataExtents = entry(Texts.get("disc.metadata_partition"), u32(lvd, pos + 40), MAP_PHYSICAL_REF).extents;
            } else {
                throw new DiscException(Texts.get("disc.udf_map_kind", "kind", type));
            }
            pos += length;
        }
        if (maps.isEmpty()) maps.add(new int[] {MAP_PHYSICAL, physicalPartition});
    }

    /** When reading the metadata file's own file entry the short allocation descriptors are relative to the physical partition (marked by a reference number absent from the map). */
    private static final int MAP_PHYSICAL_REF = -1;

    // ---------------------------------------------------------------- File entries

    /**
     * Reads a file entry (plain or extended): the type, the size and the data's extents or embedded data. Directories, files and the metadata partition itself (UDF 2.50,
     * marked as being in the physical partition by {@link #MAP_PHYSICAL_REF}) all go through it.
     */
    private Entry entry(String name, long block, int partition) throws IOException {
        byte[] fe = read(lb(block, partition), SECTOR);
        int tag = u16(fe, 0);
        if (tag != TAG_FE && tag != TAG_EFE) throw new DiscException(Texts.get("disc.udf_bad_entry", "name", name));
        boolean directory = (fe[16 + 11] & 0xFF) == 4;
        long size = u64(fe, 56);
        int adType = u16(fe, 16 + 18) & 0x07;
        long eaLength = u32(fe, tag == TAG_FE ? 168 : 208);
        long adLength = u32(fe, tag == TAG_FE ? 172 : 212);
        long adStart = (tag == TAG_FE ? 176 : 216) + eaLength;
        // Values read as u32 are never negative and adding them cannot overflow a long, so going out of bounds really means beyond this sector
        if (size < 0 || adStart + adLength > fe.length) throw new DiscException(Texts.get("disc.udf_bad_entry", "name", name));
        if (adType == 3) {
            byte[] data = Arrays.copyOfRange(fe, (int) adStart, (int) (adStart + Math.min(size, adLength)));
            return new Entry(name, directory, size, new ArrayList<>(), data);
        }
        List<long[]> extents = new ArrayList<>();
        descriptors(fe, (int) adStart, (int) adLength, adType, partition, extents, 0);
        return new Entry(name, directory, size, trim(extents, size), null);
    }

    /** Reads a run of allocation descriptors, adding the extents holding data (image offset, length) to `out` and continuing into the next block on a continuation descriptor. */
    private void descriptors(byte[] data, int start, int length, int adType, int partition, List<long[]> out, int depth)
            throws IOException {
        int size = adType == 0 ? 8 : adType == 1 ? 16 : 20;
        if (adType > 2) throw new DiscException(Texts.get("disc.udf_ad_kind", "kind", adType));
        for (int pos = start; pos + size <= start + length; pos += size) {
            long raw = u32(data, pos);
            long extentLength = raw & 0x3FFFFFFFL;
            int extentType = (int) (raw >>> 30);
            if (extentLength == 0) break;
            long block;
            int ref;
            if (adType == 0) {
                block = u32(data, pos + 4);
                ref = partition;
            } else if (adType == 1) {
                block = u32(data, pos + 4);
                ref = u16(data, pos + 8);
            } else {
                // An extended descriptor: the extent length, the recorded length, the information length and then the lb_addr
                block = u32(data, pos + 12);
                ref = u16(data, pos + 16);
            }
            if (extentType == 3) {
                if (depth >= MAX_AED_DEPTH) throw new DiscException(Texts.get("disc.udf_ad_depth"));
                // The whole sector is read in, since an extent length written shorter than the descriptor header would cut off fields of the header
                byte[] aed = read(lb(block, ref), SECTOR);
                if (u16(aed, 0) != TAG_AED) throw new DiscException(Texts.get("disc.udf_bad_aed"));
                int next = (int) Math.min(u32(aed, 20), aed.length - 24);
                descriptors(aed, 24, next, adType, partition, out, depth + 1);
                return;
            }
            // 0: allocated and recorded; 1 and 2: unrecorded data (reads as 0), which a playable file does not have, so treating it as 0 only affects this extent
            out.add(new long[] {lb(block, ref), extentLength, extentType});
        }
    }

    /** Extents are cut down to the file length (the last one is usually padded to a whole block) and extents without recorded data lose their flag. */
    private static List<long[]> trim(List<long[]> extents, long size) {
        List<long[]> result = new ArrayList<>();
        long left = size;
        for (long[] e : extents) {
            if (left <= 0) break;
            long n = Math.min(left, e[1]);
            result.add(new long[] {e[0], n});
            left -= n;
        }
        return result;
    }

    /** Reads a file's data (for directories); larger than `limit` is an error. */
    private byte[] content(Entry entry, int limit) throws IOException {
        if (entry.embedded != null) return entry.embedded;
        if (entry.size > limit) throw new DiscException(Texts.get("disc.udf_dir_size", "name", entry.name));
        byte[] data = new byte[(int) entry.size];
        int pos = 0;
        for (long[] e : entry.extents) {
            int n = (int) Math.min(e[1], data.length - pos);
            if (bytes.read(e[0], data, pos, n) < n) throw new DiscException(Texts.get("disc.incomplete_dir", "name", entry.name));
            pos += n;
        }
        return data;
    }

    // ---------------------------------------------------------------- Addresses

    /** A logical block address (block number, partition reference number) → the byte offset in the image. */
    private long lb(long block, int partitionRef) throws DiscException {
        if (partitionRef == MAP_PHYSICAL_REF) return physical(block);
        if (partitionRef < 0 || partitionRef >= maps.size()) throw new DiscException(Texts.get("disc.udf_partition_ref", "partition", partitionRef));
        int[] map = maps.get(partitionRef);
        if (map[0] == MAP_PHYSICAL) return physical(block);
        // The metadata partition: the block number is an offset in the metadata file (reading that file's own entry happens before its extents are known, so referencing it there means a broken image)
        if (metadataExtents == null) throw new DiscException(Texts.get("disc.udf_bad_metadata"));
        long offset = block * blockSize;
        for (long[] e : metadataExtents) {
            if (offset < e[1]) return e[0] + offset;
            offset -= e[1];
        }
        throw new DiscException(Texts.get("disc.udf_metadata_bounds", "block", block));
    }

    private long physical(long block) {
        return (physicalStart + block) * blockSize;
    }

    private byte[] read(long position, int length) throws IOException {
        return bytes.readFully(position, length);
    }

    // ---------------------------------------------------------------- Little-endian integers and strings

    static int u16(byte[] b, int pos) {
        return (b[pos] & 0xFF) | (b[pos + 1] & 0xFF) << 8;
    }

    static long u32(byte[] b, int pos) {
        return (b[pos] & 0xFFL) | (b[pos + 1] & 0xFFL) << 8 | (b[pos + 2] & 0xFFL) << 16 | (b[pos + 3] & 0xFFL) << 24;
    }

    static long u64(byte[] b, int pos) {
        return u32(b, pos) | u32(b, pos + 4) << 32;
    }

    /** OSTA compressed Unicode: the first byte is 8 (one byte per character) or 16 (UTF-16 big-endian). */
    static String dString(byte[] b, int pos, int length) {
        if (length <= 1) return "";
        int compression = b[pos] & 0xFF;
        if (compression == 16) return new String(b, pos + 1, (length - 1) & ~1, StandardCharsets.UTF_16BE);
        return new String(b, pos + 1, length - 1, StandardCharsets.ISO_8859_1);
    }

    /** A file name's extension (lowercase, without the dot). */
    public static String extension(String name) {
        int dot = name.lastIndexOf('.');
        return dot < 0 ? "" : name.substring(dot + 1).toLowerCase(Locale.ROOT);
    }
}
