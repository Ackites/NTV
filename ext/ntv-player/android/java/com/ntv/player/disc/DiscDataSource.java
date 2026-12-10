package com.ntv.player.disc;

import android.net.Uri;
import androidx.media3.common.C;
import androidx.media3.datasource.DataSource;
import androidx.media3.datasource.DataSpec;
import androidx.media3.datasource.TransferListener;
import java.io.IOException;
import java.util.Collections;
import java.util.List;
import java.util.Locale;
import java.util.Map;

/**
 * Transparent disc reader layer around an episode's {@link DataSource}:
 * <ul>
 *   <li>Ordinary files pass straight through to the inner data source with zero extra overhead.</li>
 *   <li>Standalone Blu-ray M2TS and Blu-ray ISO ({@link DiscLayout.Kind#M2TS}, {@link DiscLayout.Kind#ISO})
 *       concatenate the selected feature/playlist clip extents and strip 4-byte {@code TP_extra_header}
 *       prefixes into standard seekable 188-byte MPEG-TS.</li>
 *   <li>Unencrypted DVD ISO ({@link DiscLayout.Kind#DVD}) concatenates the main {@code VIDEO_TS} title set's
 *       {@code VTS_XX_[1-9].VOB} extents verbatim as a single seekable MPEG-PS byte stream.</li>
 * </ul>
 *
 * <p>All upstream reads stay in original image byte coordinates so caching, parallel range transfers,
 * and URL renewal continue to operate on the underlying file. Format detection runs once per episode
 * through the shared {@link Probe}, which also exposes read-only disc metadata (such as Blu-ray MPLS
 * track languages keyed by MPEG-TS PID) once probed.
 */
public final class DiscDataSource implements DataSource {
    /** Shared per-episode detection result and read-only disc metadata holder. */
    public static final class Probe {
        private volatile DiscLayout layout;

        Probe(boolean needed) {
            if (!needed) layout = DiscLayout.PLAIN;
        }

        /** Whether this source resolved to a disc format (M2TS, Blu-ray ISO, or DVD ISO); false before detection. */
        public boolean isDisc() {
            DiscLayout l = layout;
            return l != null && !l.isPlain();
        }

        /** Resolved {@link DiscLayout}, or {@code null} before the first {@link DiscDataSource#open} completes. */
        public DiscLayout layout() {
            return layout;
        }

        /** Read-only map of MPEG-TS PID -&gt; lowercase 3-letter ISO 639-2 language code; empty before detection or without MPLS. */
        public Map<Integer, String> trackLanguages() {
            DiscLayout l = layout;
            return l != null ? l.trackLanguages : Collections.emptyMap();
        }

        /** Read-only list of Blu-ray MPLS STN stream entries; empty before detection or without MPLS. */
        public List<DiscLayout.TrackMeta> tracks() {
            DiscLayout l = layout;
            return l != null ? l.tracks : Collections.emptyList();
        }
    }

    public static final class Factory implements DataSource.Factory {
        private final DataSource.Factory upstream;
        private final Probe probe;

        /** {@code url} and {@code key}: episode URL and file identity whose extensions decide whether probing is needed. */
        public Factory(DataSource.Factory upstream, String url, String key) {
            this.upstream = upstream;
            this.probe = new Probe(needsProbe(url) && needsProbe(key));
        }

        public Probe probe() {
            return probe;
        }

        @Override
        public DataSource createDataSource() {
            return new DiscDataSource(upstream, probe);
        }
    }

    /** Recognizable non-disc container extensions skip probing; {@code .iso}, {@code .m2ts}, {@code .mts}, and extensionless URLs probe. */
    static boolean needsProbe(String address) {
        if (address == null) return true;
        String path = address.toLowerCase(Locale.ROOT).split("[?#]", 2)[0];
        int slash = path.lastIndexOf('/');
        int dot = path.lastIndexOf('.');
        if (dot <= slash) return true;
        switch (path.substring(dot + 1)) {
            case "mp4": case "m4v": case "mkv": case "webm": case "mov": case "flv": case "f4v":
            case "avi": case "divx": case "wmv": case "asf": case "rm": case "rmvb":
            case "mpg": case "mpeg": case "3gp": case "ogv": case "vob":
            case "ts": case "m3u8": case "mpd": case "mp3": case "aac": case "flac":
                return false;
            default:
                return true;
        }
    }

    private final DataSource.Factory factory;
    private final DataSource upstream;
    private final Probe probe;
    private DiscLayout layout;
    private DataSpec spec;
    /** Raw logical stream offset (M2TS bytes for Blu-ray, raw VOB bytes for DVD) at the current upstream read cursor. */
    private long source;
    /** Virtual stream bytes remaining to hand to the caller; {@link C#LENGTH_UNSET} while unknown. */
    private long remaining;
    /** Bytes remaining in the currently open extent; {@code -1} when streaming an unsized whole file to EOF. */
    private long extentLeft;
    private boolean upstreamOpen;
    /** Buffered 64 KiB M2TS -&gt; 188-byte TS stripper, lazily created only for M2TS/Blu-ray ISO streams. */
    private M2ts.Stripper stripper;
    /** Reused probed head for plain extensionless files opened at offset 0 (eliminates a duplicate HTTP/SMB open). */
    private byte[] plainHead;
    private int plainHeadPos;
    private int plainHeadLen;

    private DiscDataSource(DataSource.Factory factory, Probe probe) {
        this.factory = factory;
        this.upstream = factory.createDataSource();
        this.probe = probe;
    }

    /** Returns the resolved {@link DiscLayout}, or {@code null} if this episode has not been probed yet. */
    public DiscLayout layout() {
        return layout != null ? layout : probe.layout();
    }

    @Override
    public void addTransferListener(TransferListener listener) {
        upstream.addTransferListener(listener);
    }

    @Override
    public long open(DataSpec dataSpec) throws IOException {
        closeUpstream();
        plainHead = null;
        plainHeadPos = 0;
        plainHeadLen = 0;
        // Reuse this upstream stream on the first offset-0 open with >= PROBE_BYTES so plain files skip a duplicate open.
        boolean reuseUpstream = probe.layout == null && dataSpec.position == 0
                && (dataSpec.length == C.LENGTH_UNSET || dataSpec.length >= DiscLayout.PROBE_BYTES);
        long opened = resolveLayout(dataSpec, reuseUpstream);
        if (layout.isPlain()) return opened;

        spec = dataSpec;
        if (dataSpec.position < 0) throw new IOException("negative position: " + dataSpec.position);
        long total = layout.streamLength();
        if (total >= 0 && dataSpec.position > total) {
            throw new IOException("the position is past the end: " + dataSpec.position);
        }
        long available = total < 0 ? C.LENGTH_UNSET : total - dataSpec.position;
        remaining = dataSpec.length != C.LENGTH_UNSET
                ? (available == C.LENGTH_UNSET ? dataSpec.length : Math.min(dataSpec.length, available))
                : available;

        if (layout.isM2ts()) {
            // Reading starts at the corresponding byte inside the 192-byte source packet (Stripper skips 4-byte headers).
            source = M2ts.sourceOffset(dataSpec.position);
            if (stripper == null) stripper = new M2ts.Stripper();
            stripper.reset(source);
        } else {
            // DVD VOB concatenation streams raw MPEG-PS bytes 1:1 with the logical extent offsets.
            source = dataSpec.position;
        }

        if (remaining == 0) {
            extentLeft = 0;
        } else {
            openAt(source);
        }
        return remaining;
    }

    @Override
    public int read(byte[] buffer, int offset, int length) throws IOException {
        if (layout.isPlain()) {
            if (plainHead != null) {
                if (length == 0) return 0;
                int avail = plainHeadLen - plainHeadPos;
                if (avail > 0) {
                    int n = Math.min(length, avail);
                    System.arraycopy(plainHead, plainHeadPos, buffer, offset, n);
                    plainHeadPos += n;
                    if (plainHeadPos == plainHeadLen) plainHead = null;
                    return n;
                }
                plainHead = null;
            }
            return upstream.read(buffer, offset, length);
        }
        if (length == 0) return 0;
        if (remaining == 0) return C.RESULT_END_OF_INPUT;
        int want = remaining == C.LENGTH_UNSET ? length : (int) Math.min(length, remaining);
        int n = layout.isM2ts()
                ? stripper.read(this::readUpstream, buffer, offset, want)
                : readUpstream(buffer, offset, want);
        if (n < 0) return C.RESULT_END_OF_INPUT;
        if (remaining != C.LENGTH_UNSET) remaining -= n;
        return n;
    }

    /** Reads raw bytes from the active extent, seamlessly opening subsequent extents at boundaries. */
    private int readUpstream(byte[] buffer, int offset, int length) throws IOException {
        if (extentLeft == 0) {
            closeUpstream();
            if (!openAt(source)) return C.RESULT_END_OF_INPUT;
        }
        int want = extentLeft < 0 ? length : (int) Math.min(length, extentLeft);
        int n = upstream.read(buffer, offset, want);
        if (n == C.RESULT_END_OF_INPUT) return n;
        source += n;
        if (extentLeft > 0) extentLeft -= n;
        return n;
    }

    /** Opens the inner data source at raw logical stream {@code position} for the contiguous extent starting there. */
    private boolean openAt(long position) throws IOException {
        long[] at = layout.locate(position);
        if (at == null) {
            extentLeft = 0;
            return false;
        }
        long length = at[1] < 0 ? C.LENGTH_UNSET : at[1];
        upstream.open(spec.buildUpon().setPosition(at[0]).setLength(length).build());
        upstreamOpen = true;
        extentLeft = at[1];
        return true;
    }

    @Override
    public Uri getUri() {
        return upstream.getUri();
    }

    @Override
    public Map<String, List<String>> getResponseHeaders() {
        return upstream.getResponseHeaders();
    }

    @Override
    public void close() throws IOException {
        plainHead = null;
        closeUpstream();
    }

    private void closeUpstream() throws IOException {
        if (upstreamOpen) {
            upstreamOpen = false;
            upstream.close();
        }
    }

    // ---------------------------------------------------------------- Detection

    /**
     * Resolves {@link #layout} (probing once per episode) and opens {@link #upstream} directly when the file is plain.
     * When {@code reuseUpstream} is true, probes on {@link #upstream} itself and replays the probed head if plain.
     */
    private long resolveLayout(DataSpec dataSpec, boolean reuseUpstream) throws IOException {
        DiscLayout known = probe.layout;
        if (known == null) {
            synchronized (probe) {
                known = probe.layout;
                if (known == null) {
                    byte[] head = new byte[DiscLayout.PROBE_BYTES];
                    if (reuseUpstream) {
                        upstreamOpen = true;
                        long opened = upstream.open(dataSpec);
                        try {
                            int limit = dataSpec.length == C.LENGTH_UNSET ? head.length : (int) Math.min(head.length, dataSpec.length);
                            int got = readFully(upstream, head, 0, limit);
                            long fileLength = dataSpec.length == C.LENGTH_UNSET && opened != C.LENGTH_UNSET ? opened : -2;
                            known = probe.layout = DiscLayout.probe(new RangeBytes(factory.createDataSource(), dataSpec, fileLength), head, got);
                            layout = known;
                            if (known.isPlain()) {
                                if (got > 0) {
                                    plainHead = head;
                                    plainHeadLen = got;
                                }
                                return opened;
                            }
                            closeUpstream();
                            return C.LENGTH_UNSET;
                        } catch (IOException | RuntimeException e) {
                            try {
                                closeUpstream();
                            } catch (IOException ignored) {
                                // Preserve the original detection error
                            }
                            throw e;
                        }
                    }
                    RangeBytes bytes = new RangeBytes(factory.createDataSource(), dataSpec, -2);
                    int got = Math.max(0, bytes.read(0, head, 0, head.length));
                    known = probe.layout = DiscLayout.probe(bytes, head, got);
                }
            }
        }
        layout = known;
        if (!known.isPlain()) return C.LENGTH_UNSET;
        upstreamOpen = true;
        return upstream.open(dataSpec);
    }

    private static int readFully(DataSource source, byte[] buffer, int offset, int length) throws IOException {
        int total = 0;
        while (total < length) {
            int n = source.read(buffer, offset + total, length - total);
            if (n == C.RESULT_END_OF_INPUT) break;
            total += n;
        }
        return total;
    }

    /**
     * Position-based reader over range opens for format detection and UDF/ISO-9660/MPLS metadata parsing.
     * The first open (when total length is unknown) leaves length unset to discover file size; subsequent opens
     * request only the exact range needed.
     */
    private static final class RangeBytes implements Bytes {
        private final DataSource source;
        private final DataSpec base;
        private long length;

        RangeBytes(DataSource source, DataSpec base, long knownLength) {
            this.source = source;
            this.base = base;
            this.length = knownLength;
        }

        @Override
        public int read(long position, byte[] buffer, int offset, int length) throws IOException {
            try {
                boolean first = this.length == -2;
                long opened = source.open(base.buildUpon().setPosition(position).setLength(first ? C.LENGTH_UNSET : length).build());
                if (first) this.length = opened == C.LENGTH_UNSET ? -1 : position + opened;
                return DiscDataSource.readFully(source, buffer, offset, length);
            } finally {
                source.close();
            }
        }

        @Override
        public long length() {
            if (this.length == -2) {
                try {
                    read(0, new byte[1], 0, 1);
                } catch (IOException e) {
                    return -1;
                }
            }
            return length;
        }
    }
}
