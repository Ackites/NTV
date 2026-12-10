package com.ntv.player.disc;

import java.nio.charset.StandardCharsets;
import java.util.ArrayList;
import java.util.Collections;
import java.util.LinkedHashMap;
import java.util.List;
import java.util.Map;

/**
 * Minimal Apache-2.0 Blu-ray {@code .mpls} playlist binary parser ({@code MPLS0100}, {@code MPLS0200},
 * and {@code MPLS0300}).
 *
 * <p>Extracts only what main-feature selection and track labeling need from {@code BDMV/PLAYLIST/*.mpls}:
 * <ul>
 *   <li>{@code PlayList()} items: clip filename stem ({@code XXXXX} -&gt; {@code BDMV/STREAM/XXXXX.m2ts}),
 *       {@code IN_time}, and {@code OUT_time} (45 kHz ticks) for total playlist duration.</li>
 *   <li>{@code STN_table()} stream entries: primary video, primary/secondary audio, and PG/TextST
 *       subtitle MPEG-TS PIDs with stream coding types and 3-letter ISO 639-2 language codes.</li>
 * </ul>
 *
 * <p>All integers in MPLS files are big-endian. Malformed or truncated inputs return {@code null}
 * without throwing unchecked exceptions so callers can skip damaged playlists or fall back to the
 * largest {@code .m2ts} clip.
 */
public final class Mpls {
    /** Maximum {@code .mpls} file size read from a disc image (4 MiB; typical playlists are a few KiB). */
    static final int MAX_SIZE = 4 * 1024 * 1024;
    /** Blu-ray playlist clock frequency (45,000 ticks per second). */
    public static final long CLOCK_HZ = 45_000L;

    private static final int HEADER_SIZE = 40;
    private static final int PLAYITEM_FIXED_SIZE = 32;
    private static final int STN_HEADER_SIZE = 16;

    private static final int CODING_PGS = 0x90;
    private static final int CODING_IGS = 0x91;
    private static final int CODING_TEXTST = 0x92;

    /** One {@code PlayItem} segment referencing a {@code BDMV/STREAM/<clipName>.m2ts} clip. */
    public static final class PlayItem {
        /** Five-character clip stem (for example {@code "00001"} for {@code 00001.m2ts}). */
        public final String clipName;
        /** Start timestamp in 45 kHz clock ticks. */
        public final long inTime;
        /** End timestamp in 45 kHz clock ticks. */
        public final long outTime;
        /** STN stream entries declared for this PlayItem. */
        public final List<DiscLayout.TrackMeta> tracks;

        PlayItem(String clipName, long inTime, long outTime, List<DiscLayout.TrackMeta> tracks) {
            this.clipName = clipName;
            this.inTime = inTime;
            this.outTime = outTime;
            this.tracks = tracks;
        }

        /** Segment duration in 45 kHz ticks (0 if {@code outTime <= inTime}). */
        public long durationTicks() {
            return outTime > inTime ? outTime - inTime : 0L;
        }
    }

    /** A parsed Blu-ray playlist with ordered PlayItems, total duration, and merged STN track metadata. */
    public static final class Playlist {
        public final String name;
        public final String version;
        public final List<PlayItem> items;
        public final long totalDurationTicks;
        public final List<DiscLayout.TrackMeta> tracks;
        public final Map<Integer, String> trackLanguages;

        Playlist(
                String name,
                String version,
                List<PlayItem> items,
                long totalDurationTicks,
                List<DiscLayout.TrackMeta> tracks,
                Map<Integer, String> trackLanguages) {
            this.name = name;
            this.version = version;
            this.items = items;
            this.totalDurationTicks = totalDurationTicks;
            this.tracks = tracks;
            this.trackLanguages = trackLanguages;
        }

        /** Total playlist duration in milliseconds (converted from 45 kHz ticks). */
        public long durationMs() {
            return totalDurationTicks / (CLOCK_HZ / 1000L);
        }
    }

    private Mpls() {}

    /**
     * Parses raw {@code .mpls} bytes into a {@link Playlist}, or returns {@code null} when the input
     * is unrecognized, empty, truncated, or structurally invalid.
     */
    public static Playlist parse(String name, byte[] data) {
        if (data == null || data.length < HEADER_SIZE) return null;
        if (data[0] != 'M' || data[1] != 'P' || data[2] != 'L' || data[3] != 'S') return null;
        String version = new String(data, 4, 4, StandardCharsets.US_ASCII);
        if (!"0100".equals(version) && !"0200".equals(version) && !"0300".equals(version)) return null;

        long playListStartL = u32be(data, 8);
        if (playListStartL < HEADER_SIZE || playListStartL + 10 > data.length) return null;
        int playListStart = (int) playListStartL;

        long playListLenL = u32be(data, playListStart);
        if (playListLenL < 6 || playListStart + 4L + playListLenL > data.length) return null;
        int playListEnd = (int) (playListStart + 4 + playListLenL);

        int itemCount = u16be(data, playListStart + 6);
        if (itemCount == 0) return null;

        List<PlayItem> items = new ArrayList<>(Math.min(itemCount, 64));
        long totalDurationTicks = 0;
        int pos = playListStart + 10;

        for (int i = 0; i < itemCount; i++) {
            if (pos + 2 > playListEnd) return null;
            int itemLen = u16be(data, pos);
            int itemStart = pos + 2;
            int itemEnd = itemStart + itemLen;
            if (itemLen < PLAYITEM_FIXED_SIZE || itemEnd > playListEnd) return null;

            String clipName = readClipName(data, itemStart);
            if (clipName == null) return null;
            if (!isM2tsCodec(data, itemStart + 5)) return null;

            int flags = u16be(data, itemStart + 9);
            boolean multiAngle = (flags & 0x0010) != 0;
            long inTime = u32be(data, itemStart + 12);
            long outTime = u32be(data, itemStart + 16);

            int p = itemStart + PLAYITEM_FIXED_SIZE;
            if (multiAngle) {
                if (p + 2 > itemEnd) return null;
                int angles = data[p] & 0xFF;
                p += 2;
                if (angles > 1) p += (angles - 1) * 10;
                if (p > itemEnd) return null;
            }

            List<DiscLayout.TrackMeta> itemTracks = parseStnTable(data, p, itemEnd);
            if (itemTracks == null) return null;

            PlayItem item = new PlayItem(clipName, inTime, outTime, itemTracks);
            items.add(item);
            totalDurationTicks += item.durationTicks();
            pos = itemEnd;
        }

        // Merge STN metadata across PlayItems keyed by PID, preserving first-seen order.
        Map<Integer, DiscLayout.TrackMeta> byPid = new LinkedHashMap<>();
        for (PlayItem item : items) {
            for (DiscLayout.TrackMeta track : item.tracks) {
                DiscLayout.TrackMeta prev = byPid.get(track.pid);
                if (prev == null || (prev.language.isEmpty() && !track.language.isEmpty())) {
                    byPid.put(track.pid, track);
                }
            }
        }
        List<DiscLayout.TrackMeta> mergedTracks = Collections.unmodifiableList(new ArrayList<>(byPid.values()));
        Map<Integer, String> languages = new LinkedHashMap<>();
        for (DiscLayout.TrackMeta track : mergedTracks) {
            if (!track.language.isEmpty()) {
                languages.put(track.pid, track.language);
            }
        }
        return new Playlist(
                name != null ? name : "",
                version,
                Collections.unmodifiableList(items),
                totalDurationTicks,
                mergedTracks,
                Collections.unmodifiableMap(languages));
    }

    // ---------------------------------------------------------------- STN_table parsing

    /** Parses the {@code STN_table()} inside a PlayItem, returning {@code null} if malformed. */
    private static List<DiscLayout.TrackMeta> parseStnTable(byte[] data, int start, int itemEnd) {
        if (start == itemEnd) return Collections.emptyList();
        if (start + 2 > itemEnd) return null;
        int stnLen = u16be(data, start);
        int stnEnd = start + 2 + stnLen;
        if (stnEnd > itemEnd) return null;
        if (stnLen < STN_HEADER_SIZE - 2) return Collections.emptyList();

        int videoCount = data[start + 4] & 0xFF;
        int audioCount = data[start + 5] & 0xFF;
        int pgCount = data[start + 6] & 0xFF;
        int igCount = data[start + 7] & 0xFF;
        int secAudioCount = data[start + 8] & 0xFF;

        List<DiscLayout.TrackMeta> tracks = new ArrayList<>();
        int cur = start + STN_HEADER_SIZE;

        cur = parseStreamGroup(data, cur, stnEnd, videoCount, DiscLayout.TrackType.VIDEO, false, tracks);
        if (cur < 0) return null;
        cur = parseStreamGroup(data, cur, stnEnd, audioCount, DiscLayout.TrackType.AUDIO, false, tracks);
        if (cur < 0) return null;
        cur = parseStreamGroup(data, cur, stnEnd, pgCount, DiscLayout.TrackType.SUBTITLE, false, tracks);
        if (cur < 0) return null;
        // Skip IG (Interactive Graphics menu) streams before secondary audio.
        cur = parseStreamGroup(data, cur, stnEnd, igCount, null, false, null);
        if (cur < 0) return null;
        // Secondary audio entries carry a trailing comb_info_Secondary_audio_Primary_audio() block.
        cur = parseStreamGroup(data, cur, stnEnd, secAudioCount, DiscLayout.TrackType.AUDIO, true, tracks);
        if (cur < 0) return null;

        return Collections.unmodifiableList(tracks);
    }

    /**
     * Parses {@code count} consecutive {@code stream_entry() + stream_attributes()} pairs, returning
     * the new byte offset or {@code -1} on structural overflow.
     */
    private static int parseStreamGroup(
            byte[] data,
            int cur,
            int stnEnd,
            int count,
            DiscLayout.TrackType type,
            boolean hasCombInfo,
            List<DiscLayout.TrackMeta> out) {
        for (int i = 0; i < count; i++) {
            // stream_entry()
            if (cur + 1 > stnEnd) return -1;
            int entryLen = data[cur] & 0xFF;
            int entryStart = cur + 1;
            int entryEnd = entryStart + entryLen;
            if (entryEnd > stnEnd) return -1;

            int pid = -1;
            if (entryLen >= 1) {
                int entryType = data[entryStart] & 0xFF;
                if (entryType == 1 && entryLen >= 3) {
                    pid = u16be(data, entryStart + 1);
                } else if ((entryType == 3 || entryType == 4) && entryLen >= 4) {
                    pid = u16be(data, entryStart + 2);
                }
            }
            cur = entryEnd;

            // stream_attributes()
            if (cur + 1 > stnEnd) return -1;
            int attrLen = data[cur] & 0xFF;
            int attrStart = cur + 1;
            int attrEnd = attrStart + attrLen;
            if (attrEnd > stnEnd) return -1;

            if (pid >= 0 && attrLen >= 1 && out != null && type != null) {
                int codingType = data[attrStart] & 0xFF;
                String language = extractLanguage(type, codingType, data, attrStart, attrLen);
                out.add(new DiscLayout.TrackMeta(pid, type, codingType, language));
            }
            cur = attrEnd;

            if (hasCombInfo) {
                // comb_info_Secondary_audio_Primary_audio(): count(1) + reserved(1) + refs(count) + even-byte pad.
                if (cur + 2 > stnEnd) return -1;
                int refCount = data[cur] & 0xFF;
                int combLen = 2 + ((refCount + 1) & ~1);
                if (cur + combLen > stnEnd) return -1;
                cur += combLen;
            }
        }
        return cur;
    }

    private static String extractLanguage(
            DiscLayout.TrackType type, int codingType, byte[] data, int attrStart, int attrLen) {
        if (type == DiscLayout.TrackType.VIDEO) return "";
        // PG (0x90) / IG (0x91): [coding_type(1), language_code(3), ...]
        if (codingType == CODING_PGS || codingType == CODING_IGS) {
            return attrLen >= 4 ? iso639(data, attrStart + 1) : "";
        }
        // Audio (0x80..0x86, 0xA1..0xA2): [coding_type(1), format_rate(1), language_code(3)]
        // TextST (0x92): [coding_type(1), character_code(1), language_code(3)]
        if (type == DiscLayout.TrackType.AUDIO || codingType == CODING_TEXTST) {
            return attrLen >= 5 ? iso639(data, attrStart + 2) : "";
        }
        return "";
    }

    /** Reads a 3-byte ASCII ISO 639-2 language code as lowercase, returning {@code ""} when invalid or {@code "und"}. */
    private static String iso639(byte[] data, int off) {
        char[] chars = new char[3];
        for (int i = 0; i < 3; i++) {
            int c = data[off + i] & 0xFF;
            if (c >= 'A' && c <= 'Z') c += 'a' - 'A';
            if (c < 'a' || c > 'z') return "";
            chars[i] = (char) c;
        }
        String code = new String(chars);
        return "und".equals(code) ? "" : code;
    }

    /** Reads the 5-byte ASCII {@code Clip_Information_file_name}, rejecting non-printable or blank stems. */
    private static String readClipName(byte[] data, int off) {
        int end = off + 5;
        while (end > off && (data[end - 1] == 0 || data[end - 1] == ' ')) end--;
        if (end == off) return null;
        for (int i = off; i < end; i++) {
            int c = data[i] & 0xFF;
            if (c < 0x21 || c > 0x7E) return null;
        }
        return new String(data, off, end - off, StandardCharsets.US_ASCII);
    }

    private static boolean isM2tsCodec(byte[] data, int off) {
        return data[off] == 'M' && data[off + 1] == '2' && data[off + 2] == 'T' && data[off + 3] == 'S';
    }

    // ---------------------------------------------------------------- Big-endian integers

    private static int u16be(byte[] b, int pos) {
        return (b[pos] & 0xFF) << 8 | (b[pos + 1] & 0xFF);
    }

    private static long u32be(byte[] b, int pos) {
        return (b[pos] & 0xFFL) << 24
                | (b[pos + 1] & 0xFFL) << 16
                | (b[pos + 2] & 0xFFL) << 8
                | (b[pos + 3] & 0xFFL);
    }
}
