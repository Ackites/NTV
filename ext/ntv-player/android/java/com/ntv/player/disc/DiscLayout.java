package com.ntv.player.disc;

import com.ntv.player.Texts;

import java.io.IOException;
import java.util.ArrayList;
import java.util.Collections;
import java.util.List;

/**
 * How a file has to be read: an ordinary file as it is, an M2TS without its source packet headers and a Blu-ray ISO only the extents of the feature's M2TS inside the image, again without the headers.
 *
 * <p>The "logical stream" is the data to read (the whole file for an ordinary file or an M2TS and the feature's M2TS for an ISO), assembled from a series of extents in the image;
 * with {@link #m2ts} it is turned into 188 byte TS for the outside ({@link M2ts}).
 *
 * <p>The ISO's feature: the largest .m2ts in `BDMV/STREAM`. Nearly every disc has its feature in one big file; a seamless branching disc (one film split into many parts
 * assembled by a playlist) only plays the largest part, and getting that right would take the .mpls playlists, which is not done yet.
 * A DVD ISO (VIDEO_TS) and an encrypted (AACS) Blu-ray disc are reported unsupported.
 */
public final class DiscLayout {
    /** How many bytes of the head the detection reads: the first source packets for an M2TS and the volume recognition sequence from sector 16 on for an ISO. */
    public static final int PROBE_BYTES = 40 * 1024;

    /** An ordinary file: read as it is, with no conversion. */
    public static final DiscLayout PLAIN = new DiscLayout(Kind.PLAIN, Collections.emptyList(), -1, "");

    public enum Kind { PLAIN, M2TS, ISO }

    public final Kind kind;
    /** The logical stream's extents in the original file as {offset, length}. */
    final List<long[]> extents;
    /** The logical stream's length (M2TS bytes, before the TS conversion); -1 while unknown (only for a whole M2TS file of unknown length). */
    final long length;
    /** The feature's file name (for an ISO, used in logs and errors). */
    public final String clip;

    private DiscLayout(Kind kind, List<long[]> extents, long length, String clip) {
        this.kind = kind;
        this.extents = extents;
        this.length = length;
        this.clip = clip;
    }

    public boolean isPlain() {
        return kind == Kind.PLAIN;
    }

    /** The TS length for the outside; -1 while unknown. */
    public long tsLength() {
        return length < 0 ? -1 : M2ts.tsLength(length);
    }

    /**
     * From the logical stream's `offset`, the position in the original file with the length readable contiguously from there, as {position, length};
     * a whole file of unknown length gives {offset, -1}; null past the end.
     */
    public long[] locate(long offset) {
        if (extents.isEmpty()) return length < 0 || offset < length ? new long[] {offset, length < 0 ? -1 : length - offset} : null;
        long left = offset;
        for (long[] e : extents) {
            if (left < e[1]) return new long[] {e[0] + left, e[1] - left};
            left -= e[1];
        }
        return null;
    }

    /** Decides the format from the head and, for an ISO, parses the UDF to find the feature. `head` is the file's first {@link #PROBE_BYTES} bytes (possibly fewer). */
    public static DiscLayout probe(Bytes bytes, byte[] head, int headLength) throws IOException {
        if (M2ts.looksLike(head, headLength)) {
            long length = bytes.length();
            return new DiscLayout(Kind.M2TS, Collections.emptyList(), length, "");
        }
        if (Udf.recognizes(head, headLength)) return iso(bytes);
        return PLAIN;
    }

    private static DiscLayout iso(Bytes bytes) throws IOException {
        Udf udf = Udf.open(bytes);
        Udf.Entry stream = udf.find("BDMV", "STREAM");
        if (stream == null) {
            if (udf.find("VIDEO_TS") != null) throw new DiscException(Texts.get("disc.dvd"));
            throw new DiscException(Texts.get("disc.not_bluray"));
        }
        Udf.Entry main = null;
        for (Udf.Entry e : udf.list(stream)) {
            if (!e.directory && ("m2ts".equals(Udf.extension(e.name)) || "mts".equals(Udf.extension(e.name)))
                    && (main == null || e.size > main.size)) {
                main = e;
            }
        }
        if (main == null || main.extents.isEmpty()) throw new DiscException(Texts.get("disc.no_video"));
        // An encrypted disc: before decryption no source packet's TS packet starts with the sync byte
        byte[] first = bytes.readFully(main.extents.get(0)[0], M2ts.SOURCE_PACKET);
        if (!M2ts.startsWithSync(first)) throw new DiscException(Texts.get("disc.encrypted"));
        return new DiscLayout(Kind.ISO, new ArrayList<>(main.extents), main.size, main.name);
    }
}
