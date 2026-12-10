package com.ntv.player.disc;

import com.ntv.player.Texts;

import java.io.IOException;
import java.util.ArrayList;
import java.util.Collections;
import java.util.Comparator;
import java.util.LinkedHashMap;
import java.util.List;
import java.util.Locale;
import java.util.Map;
import java.util.Objects;
import java.util.TreeMap;
import java.util.regex.Matcher;
import java.util.regex.Pattern;

/**
 * Describes how a media source is laid out and streamed:
 * <ul>
 *   <li>{@link Kind#PLAIN}: ordinary file read verbatim.</li>
 *   <li>{@link Kind#M2TS}: standalone Blu-ray M2TS file stripped of 4-byte source packet headers ({@link M2ts}).</li>
 *   <li>{@link Kind#ISO}: Blu-ray disc ISO ({@code BDMV}) resolved via {@code BDMV/PLAYLIST/*.mpls} (supporting
 *       multi-clip seamless branching concatenation and STN track language metadata) with fallback to the largest
 *       {@code BDMV/STREAM/*.m2ts}, presented as 188-byte MPEG-TS.</li>
 *   <li>{@link Kind#DVD}: unencrypted DVD disc ISO ({@code VIDEO_TS}, UDF 1.02 or ISO-9660 fallback) concatenating
 *       the largest {@code VTS_XX_[1-9].VOB} title set (skipping {@code VIDEO_TS.VOB} / {@code VTS_XX_0.VOB} menus,
 *       falling back to the largest {@code .vob}) as a single raw MPEG-PS byte stream.</li>
 * </ul>
 */
public final class DiscLayout {
    /**
     * Number of leading bytes read during format detection: 32 optical sectors (64 KiB) so hybrid
     * ISO-9660 + Joliet + UDF bridge volume recognition sequences (sectors 16..31) are always covered.
     */
    public static final int PROBE_BYTES = 64 * 1024;

    /** Maximum number of {@code .mpls} playlists inspected on one Blu-ray disc. */
    private static final int MAX_PLAYLISTS = 512;

    /** DVD main-title VOB parts: {@code VTS_XX_1.VOB..VTS_XX_9.VOB} (excludes {@code VIDEO_TS.VOB} and {@code VTS_XX_0.VOB} menus). */
    private static final Pattern DVD_TITLE_VOB = Pattern.compile("^(vts_\\d{2})_([1-9])\\.vob$", Pattern.CASE_INSENSITIVE);

    /** An ordinary file: read as it is, with no conversion. */
    public static final DiscLayout PLAIN = new DiscLayout(
            Kind.PLAIN,
            Collections.emptyList(),
            -1L,
            "",
            "",
            Collections.emptyList(),
            -1L,
            Collections.emptyMap(),
            Collections.emptyList());

    public enum Kind { PLAIN, M2TS, ISO, DVD }

    /** Elementary stream category declared in a Blu-ray MPLS STN table. */
    public enum TrackType { VIDEO, AUDIO, SUBTITLE }

    /** Read-only elementary stream metadata parsed from a Blu-ray MPLS STN table, keyed by MPEG-TS PID. */
    public static final class TrackMeta {
        /** MPEG-TS elementary stream PID (e.g. {@code 0x1011} video, {@code 0x1100} audio, {@code 0x1200} PGS). */
        public final int pid;
        public final TrackType type;
        /** Blu-ray {@code stream_coding_type} byte (e.g. {@code 0x1B} AVC, {@code 0x24} HEVC, {@code 0x81} AC-3, {@code 0x90} PGS). */
        public final int codingType;
        /** ISO 639-2 three-letter lowercase language code (e.g. {@code "eng"}, {@code "zho"}, {@code "jpn"}), or {@code ""} when unknown. */
        public final String language;

        public TrackMeta(int pid, TrackType type, int codingType, String language) {
            this.pid = pid;
            this.type = Objects.requireNonNull(type, "type");
            this.codingType = codingType;
            this.language = language != null ? language : "";
        }

        @Override
        public boolean equals(Object o) {
            if (this == o) return true;
            if (!(o instanceof TrackMeta)) return false;
            TrackMeta that = (TrackMeta) o;
            return pid == that.pid
                    && codingType == that.codingType
                    && type == that.type
                    && language.equals(that.language);
        }

        @Override
        public int hashCode() {
            return Objects.hash(pid, type, codingType, language);
        }

        @Override
        public String toString() {
            return "TrackMeta{pid=0x" + Integer.toHexString(pid) + ", type=" + type
                    + ", coding=0x" + Integer.toHexString(codingType) + ", lang=" + language + "}";
        }
    }

    public final Kind kind;
    /** The logical stream's extents in the original image as {@code {offset, length}}; empty for whole-file streams. */
    final List<long[]> extents;
    /** Raw logical stream length (M2TS bytes before header stripping for Blu-ray, raw VOB bytes for DVD); -1 while unknown. */
    final long length;
    /** Primary feature file name (first clip/VOB part for an ISO, used in logs and errors). */
    public final String clip;
    /** Selected Blu-ray playlist file name (e.g. {@code "00800.mpls"}), or {@code ""} when no playlist was used. */
    public final String playlist;
    /** Ordered unmodifiable list of all selected clip/VOB file names concatenated into this stream. */
    public final List<String> clips;
    /** Playlist duration in milliseconds from MPLS, or {@code -1} when unknown. */
    public final long durationMs;
    /** Read-only map of MPEG-TS PID -&gt; lowercase 3-letter ISO 639-2 language code (e.g. {@code "eng"}, {@code "zho"}). */
    public final Map<Integer, String> trackLanguages;
    /** Read-only list of STN stream entries parsed from the selected Blu-ray playlist. */
    public final List<TrackMeta> tracks;

    private DiscLayout(
            Kind kind,
            List<long[]> extents,
            long length,
            String clip,
            String playlist,
            List<String> clips,
            long durationMs,
            Map<Integer, String> trackLanguages,
            List<TrackMeta> tracks) {
        this.kind = kind;
        this.extents = extents;
        this.length = length;
        this.clip = clip;
        this.playlist = playlist;
        this.clips = clips;
        this.durationMs = durationMs;
        this.trackLanguages = trackLanguages;
        this.tracks = tracks;
    }

    public boolean isPlain() {
        return kind == Kind.PLAIN;
    }

    /** Whether this stream contains 192-byte Blu-ray M2TS source packets requiring 4-byte header stripping. */
    public boolean isM2ts() {
        return kind == Kind.M2TS || kind == Kind.ISO;
    }

    /** Whether this stream is an unencrypted DVD {@code VIDEO_TS} VOB concatenation (raw MPEG-PS bytes). */
    public boolean isDvd() {
        return kind == Kind.DVD;
    }

    /** The stripped 188-byte TS length for M2TS/Blu-ray streams; -1 while unknown. */
    public long tsLength() {
        return length < 0 ? -1 : M2ts.tsLength(length);
    }

    /**
     * Exact virtual stream length exposed by {@link DiscDataSource}: stripped 188-byte TS length for
     * Blu-ray/M2TS streams, or raw byte length for DVD VOB / plain streams; {@code -1} while unknown.
     */
    public long streamLength() {
        return isM2ts() ? tsLength() : length;
    }

    /** Looks up the ISO 639-2 language code for an MPEG-TS elementary stream PID, or {@code null} if unknown. */
    public String languageForPid(int pid) {
        return trackLanguages.get(pid);
    }

    /**
     * Maps a raw logical stream {@code offset} to {@code {imageOffset, contiguousLength}} in the underlying file;
     * whole-file streams of unknown length return {@code {offset, -1}}; returns {@code null} at or past the end.
     */
    public long[] locate(long offset) {
        if (offset < 0) return null;
        if (extents.isEmpty()) return length < 0 || offset < length ? new long[] {offset, length < 0 ? -1 : length - offset} : null;
        long left = offset;
        for (long[] e : extents) {
            if (left < e[1]) return new long[] {e[0] + left, e[1] - left};
            left -= e[1];
        }
        return null;
    }

    /**
     * Probes the stream format from its leading {@code head} bytes (up to {@link #PROBE_BYTES}) and,
     * for optical disc ISOs, mounts UDF (with ISO-9660 fallback) to locate the main feature.
     */
    public static DiscLayout probe(Bytes bytes, byte[] head, int headLength) throws IOException {
        if (M2ts.looksLike(head, headLength)) {
            long length = bytes.length();
            return new DiscLayout(
                    Kind.M2TS,
                    Collections.emptyList(),
                    length,
                    "",
                    "",
                    Collections.emptyList(),
                    -1L,
                    Collections.emptyMap(),
                    Collections.emptyList());
        }
        boolean hasUdf = Udf.recognizes(head, headLength);
        boolean hasIso9660 = Iso9660.recognizes(head, headLength);
        if (hasUdf || hasIso9660) {
            return iso(bytes, hasUdf, hasIso9660);
        }
        return PLAIN;
    }

    // ---------------------------------------------------------------- ISO mounting & disc resolution

    private static DiscLayout iso(Bytes rawBytes, boolean hasUdf, boolean hasIso9660) throws IOException {
        Bytes bytes = SectorCache.wrap(rawBytes);
        DiscException udfError = null;
        if (hasUdf) {
            try {
                Udf udf = Udf.open(bytes);
                DiscLayout layout = resolveDisc(new UdfFs(udf), bytes);
                if (layout != null) return layout;
            } catch (DiscException e) {
                if (!hasIso9660) throw e;
                udfError = e;
            }
        }
        if (hasIso9660) {
            try {
                Iso9660 iso9660 = Iso9660.open(bytes);
                DiscLayout layout = resolveDisc(new Iso9660Fs(iso9660), bytes);
                if (layout != null) return layout;
            } catch (DiscException e) {
                if (udfError != null) throw udfError;
                throw e;
            }
        }
        if (udfError != null) throw udfError;
        throw new DiscException(Texts.get("disc.not_bluray"));
    }

    private static DiscLayout resolveDisc(DiscFs fs, Bytes bytes) throws IOException {
        FsEntry stream = fs.find("BDMV", "STREAM");
        if (stream != null && stream.directory) {
            return resolveBluRay(fs, stream, bytes);
        }
        FsEntry videoTs = fs.find("VIDEO_TS");
        if (videoTs != null && videoTs.directory) {
            return resolveDvd(fs, videoTs);
        }
        return null;
    }

    // ---------------------------------------------------------------- Blu-ray (BDMV + MPLS)

    private static DiscLayout resolveBluRay(DiscFs fs, FsEntry stream, Bytes bytes) throws IOException {
        List<FsEntry> streamEntries = fs.listByExtensions(stream, "m2ts", "mts");
        Map<String, FsEntry> clipsByStem = new LinkedHashMap<>();
        FsEntry largest = null;
        for (FsEntry e : streamEntries) {
            if (e.directory || e.extents.isEmpty() || e.size <= 0) continue;
            if (largest == null || e.size > largest.size) {
                largest = e;
            }
            String stem = stemLower(e.name);
            FsEntry existing = clipsByStem.get(stem);
            if (existing == null || e.size > existing.size) {
                clipsByStem.put(stem, e);
            }
        }
        if (largest == null) throw new DiscException(Texts.get("disc.no_video"));

        SelectedPlaylist chosen = selectMainPlaylist(fs, clipsByStem);
        if (chosen != null) {
            List<long[]> extents = new ArrayList<>();
            List<String> clipNames = new ArrayList<>(chosen.clips.size());
            long totalLength = 0;
            for (FsEntry clip : chosen.clips) {
                // Trim each clip to whole 192-byte source packets capped by actual extent bytes so M2TS sync stays aligned.
                long usable = Math.min(clip.size, sumExtents(clip.extents));
                long aligned = (usable / M2ts.SOURCE_PACKET) * M2ts.SOURCE_PACKET;
                totalLength += appendExtents(extents, clip.extents, aligned);
                clipNames.add(clip.name);
            }
            if (!extents.isEmpty() && totalLength >= M2ts.SOURCE_PACKET) {
                verifyUnencryptedM2ts(bytes, extents.get(0)[0]);
                return new DiscLayout(
                        Kind.ISO,
                        Collections.unmodifiableList(extents),
                        totalLength,
                        clipNames.get(0),
                        chosen.playlist.name,
                        Collections.unmodifiableList(clipNames),
                        chosen.playlist.durationMs(),
                        chosen.playlist.trackLanguages,
                        chosen.playlist.tracks);
            }
        }

        // Fallback when BDMV/PLAYLIST is absent, empty, or malformed: play the largest single .m2ts clip.
        verifyUnencryptedM2ts(bytes, largest.extents.get(0)[0]);
        List<long[]> extents = new ArrayList<>();
        long totalLength = appendExtents(extents, largest.extents, largest.size);
        return new DiscLayout(
                Kind.ISO,
                Collections.unmodifiableList(extents),
                totalLength,
                largest.name,
                "",
                Collections.singletonList(largest.name),
                -1L,
                Collections.emptyMap(),
                Collections.emptyList());
    }

    private static SelectedPlaylist selectMainPlaylist(DiscFs fs, Map<String, FsEntry> clipsByStem) throws IOException {
        FsEntry playlistDir;
        try {
            playlistDir = fs.find("BDMV", "PLAYLIST");
        } catch (DiscException ignored) {
            return null;
        }
        if (playlistDir == null || !playlistDir.directory) return null;

        List<FsEntry> playlistEntries;
        try {
            playlistEntries = fs.listByExtensions(playlistDir, "mpls");
        } catch (DiscException ignored) {
            return null;
        }
        playlistEntries.sort(Comparator.comparing(e -> e.name.toLowerCase(Locale.ROOT)));

        SelectedPlaylist best = null;
        int inspected = 0;
        for (FsEntry entry : playlistEntries) {
            if (entry.directory || entry.size <= 0 || entry.size > Mpls.MAX_SIZE) continue;
            if (++inspected > MAX_PLAYLISTS) break;
            byte[] raw;
            try {
                raw = fs.readFile(entry, Mpls.MAX_SIZE);
            } catch (DiscException ignored) {
                continue;
            }
            Mpls.Playlist parsed = Mpls.parse(entry.name, raw);
            if (parsed == null || parsed.totalDurationTicks <= 0) continue;

            List<FsEntry> resolvedClips = new ArrayList<>(parsed.items.size());
            long totalBytes = 0;
            boolean complete = true;
            for (Mpls.PlayItem item : parsed.items) {
                FsEntry clip = clipsByStem.get(item.clipName.toLowerCase(Locale.ROOT));
                if (clip == null || clip.extents.isEmpty()) {
                    complete = false;
                    break;
                }
                long usable = Math.min(clip.size, sumExtents(clip.extents));
                long aligned = (usable / M2ts.SOURCE_PACKET) * M2ts.SOURCE_PACKET;
                if (aligned < M2ts.SOURCE_PACKET) {
                    complete = false;
                    break;
                }
                resolvedClips.add(clip);
                totalBytes += aligned;
            }
            if (!complete || totalBytes < M2ts.SOURCE_PACKET) continue;

            SelectedPlaylist candidate = new SelectedPlaylist(parsed, resolvedClips, totalBytes);
            if (best == null || candidate.isBetterThan(best)) {
                best = candidate;
            }
        }
        return best;
    }

    private static final class SelectedPlaylist {
        final Mpls.Playlist playlist;
        final List<FsEntry> clips;
        final long totalBytes;

        SelectedPlaylist(Mpls.Playlist playlist, List<FsEntry> clips, long totalBytes) {
            this.playlist = playlist;
            this.clips = clips;
            this.totalBytes = totalBytes;
        }

        boolean isBetterThan(SelectedPlaylist other) {
            if (playlist.totalDurationTicks != other.playlist.totalDurationTicks) {
                return playlist.totalDurationTicks > other.playlist.totalDurationTicks;
            }
            if (totalBytes != other.totalBytes) {
                return totalBytes > other.totalBytes;
            }
            return clips.size() < other.clips.size();
        }
    }

    private static void verifyUnencryptedM2ts(Bytes bytes, long firstOffset) throws IOException {
        // An AACS-encrypted disc lacks the 0x47 TS sync byte at offset +4 of its first source packet.
        byte[] first = bytes.readFully(firstOffset, M2ts.SOURCE_PACKET);
        if (!M2ts.startsWithSync(first)) throw new DiscException(Texts.get("disc.encrypted"));
    }

    // ---------------------------------------------------------------- DVD (VIDEO_TS)

    private static DiscLayout resolveDvd(DiscFs fs, FsEntry videoTs) throws IOException {
        List<FsEntry> vobs = fs.listByExtensions(videoTs, "vob");
        // Group VTS_XX_[1-9].VOB title sets (skipping VIDEO_TS.VOB and VTS_XX_0.VOB menus).
        Map<String, DvdTitleSet> titleSets = new TreeMap<>();
        FsEntry largestFallback = null;

        for (FsEntry e : vobs) {
            if (e.directory || e.size <= 0 || e.extents.isEmpty()) continue;
            if (largestFallback == null || e.size > largestFallback.size) {
                largestFallback = e;
            }
            Matcher m = DVD_TITLE_VOB.matcher(e.name);
            if (!m.matches()) continue;
            String key = m.group(1).toUpperCase(Locale.ROOT);
            int part = Integer.parseInt(m.group(2));
            DvdTitleSet set = titleSets.get(key);
            if (set == null) {
                set = new DvdTitleSet();
                titleSets.put(key, set);
            }
            set.add(part, e);
        }

        if (!titleSets.isEmpty()) {
            DvdTitleSet best = null;
            for (DvdTitleSet candidate : titleSets.values()) {
                if (best == null || candidate.totalBytes > best.totalBytes) {
                    best = candidate;
                }
            }
            List<long[]> extents = new ArrayList<>();
            List<String> clipNames = new ArrayList<>(best.parts.size());
            long totalLength = 0;
            for (FsEntry part : best.parts.values()) {
                long added = appendExtents(extents, part.extents, part.size);
                if (added > 0) {
                    totalLength += added;
                    clipNames.add(part.name);
                }
            }
            if (totalLength == 0) throw new DiscException(Texts.get("disc.no_video"));
            return new DiscLayout(
                    Kind.DVD,
                    Collections.unmodifiableList(extents),
                    totalLength,
                    clipNames.get(0),
                    "",
                    Collections.unmodifiableList(clipNames),
                    -1L,
                    Collections.emptyMap(),
                    Collections.emptyList());
        }

        // Fallback when no VTS_XX_[1-9].VOB exists: play the largest .vob file in VIDEO_TS.
        if (largestFallback == null) throw new DiscException(Texts.get("disc.no_video"));
        List<long[]> extents = new ArrayList<>();
        long totalLength = appendExtents(extents, largestFallback.extents, largestFallback.size);
        if (totalLength == 0) throw new DiscException(Texts.get("disc.no_video"));
        return new DiscLayout(
                Kind.DVD,
                Collections.unmodifiableList(extents),
                totalLength,
                largestFallback.name,
                "",
                Collections.singletonList(largestFallback.name),
                -1L,
                Collections.emptyMap(),
                Collections.emptyList());
    }

    private static final class DvdTitleSet {
        long totalBytes;
        /** Parts ordered ascending by part number (1..9). */
        final Map<Integer, FsEntry> parts = new TreeMap<>();

        void add(int part, FsEntry entry) {
            FsEntry prev = parts.get(part);
            if (prev == null || entry.size > prev.size) {
                if (prev != null) totalBytes -= prev.size;
                parts.put(part, entry);
                totalBytes += entry.size;
            }
        }
    }

    // ---------------------------------------------------------------- Extent helpers

    /** Appends up to {@code maxBytes} from {@code src} into {@code dst}, coalescing physically adjacent extents; returns appended bytes. */
    private static long appendExtents(List<long[]> dst, List<long[]> src, long maxBytes) {
        long left = maxBytes;
        long appended = 0;
        for (long[] e : src) {
            if (left <= 0) break;
            long len = Math.min(left, e[1]);
            if (len <= 0) continue;
            if (!dst.isEmpty()) {
                long[] last = dst.get(dst.size() - 1);
                if (last[0] + last[1] == e[0]) {
                    last[1] += len;
                    left -= len;
                    appended += len;
                    continue;
                }
            }
            dst.add(new long[] {e[0], len});
            left -= len;
            appended += len;
        }
        return appended;
    }

    private static long sumExtents(List<long[]> extents) {
        long sum = 0;
        for (long[] e : extents) {
            if (e[1] > 0) sum += e[1];
        }
        return sum;
    }

    private static String stemLower(String name) {
        int dot = name.lastIndexOf('.');
        return (dot < 0 ? name : name.substring(0, dot)).toLowerCase(Locale.ROOT);
    }

    // ---------------------------------------------------------------- Filesystem adapters (UDF / ISO-9660)

    private static final class FsEntry {
        final String name;
        final boolean directory;
        final long size;
        final List<long[]> extents;
        final Object handle;

        FsEntry(String name, boolean directory, long size, List<long[]> extents, Object handle) {
            this.name = name;
            this.directory = directory;
            this.size = size;
            this.extents = extents;
            this.handle = handle;
        }
    }

    private interface DiscFs {
        FsEntry find(String... path) throws IOException;
        List<FsEntry> listByExtensions(FsEntry directory, String... extensions) throws IOException;
        byte[] readFile(FsEntry entry, int limit) throws IOException;
    }

    private static final class UdfFs implements DiscFs {
        private final Udf udf;

        UdfFs(Udf udf) {
            this.udf = udf;
        }

        private static FsEntry wrap(Udf.Entry e) {
            return e == null ? null : new FsEntry(e.name, e.directory, e.size, e.extents, e);
        }

        @Override
        public FsEntry find(String... path) throws IOException {
            return wrap(udf.find(path));
        }

        @Override
        public List<FsEntry> listByExtensions(FsEntry directory, String... extensions) throws IOException {
            List<Udf.Entry> raw = udf.listByExtensions((Udf.Entry) directory.handle, extensions);
            List<FsEntry> out = new ArrayList<>(raw.size());
            for (Udf.Entry e : raw) out.add(wrap(e));
            return out;
        }

        @Override
        public byte[] readFile(FsEntry entry, int limit) throws IOException {
            return udf.readFile((Udf.Entry) entry.handle, limit);
        }
    }

    private static final class Iso9660Fs implements DiscFs {
        private final Iso9660 iso;

        Iso9660Fs(Iso9660 iso) {
            this.iso = iso;
        }

        private static FsEntry wrap(Iso9660.Entry e) {
            return e == null ? null : new FsEntry(e.name, e.directory, e.size, e.extents, e);
        }

        @Override
        public FsEntry find(String... path) throws IOException {
            return wrap(iso.find(path));
        }

        @Override
        public List<FsEntry> listByExtensions(FsEntry directory, String... extensions) throws IOException {
            List<Iso9660.Entry> raw = iso.listByExtensions((Iso9660.Entry) directory.handle, extensions);
            List<FsEntry> out = new ArrayList<>(raw.size());
            for (Iso9660.Entry e : raw) out.add(wrap(e));
            return out;
        }

        @Override
        public byte[] readFile(FsEntry entry, int limit) throws IOException {
            return iso.readFile((Iso9660.Entry) entry.handle, limit);
        }
    }
}
