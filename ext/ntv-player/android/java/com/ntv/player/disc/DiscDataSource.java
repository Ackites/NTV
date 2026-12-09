package com.ntv.player.disc;

import android.net.Uri;
import androidx.media3.common.C;
import androidx.media3.datasource.DataSource;
import androidx.media3.datasource.DataSpec;
import androidx.media3.datasource.TransferListener;
import java.io.IOException;
import java.util.List;
import java.util.Locale;
import java.util.Map;

/**
 * One more layer around an episode's data source: M2TS loses its 4 byte source packet headers and a Blu-ray ISO yields only the feature's stretch, presented to the player as standard 188 byte TS ({@link DiscLayout}).
 * An ordinary file is passed straight to the inner data source with no extra cost.
 *
 * <p>Positions: the player sees TS positions ({@link M2ts#sourceOffset} turns them into M2TS positions and the extents into positions in the file).
 * The inner data source (the download cache first, range transfers) always sees ranges of the original file, so the cache, downloads and renewal all work on the original file.
 *
 * <p>The format is detected once (all the data sources of one episode share the {@link Probe}): it is not detected when the URL or file identity ends in a common ordinary extension (mp4, mkv and so on);
 * for m2ts / mts / iso or an extension that cannot be recognized (a cloud drive's fid:) the first 40 KB are read on the first open to decide.
 */
public final class DiscDataSource implements DataSource {
    /** The detection result shared by one episode. */
    public static final class Probe {
        private final boolean needed;
        private volatile DiscLayout layout;

        Probe(boolean needed) {
            this.needed = needed;
            if (!needed) layout = DiscLayout.PLAIN;
        }

        /** Known to be a disc format (which makes the extractor pick the Blu-ray TS parsing); false before detection. */
        public boolean isDisc() {
            DiscLayout l = layout;
            return l != null && !l.isPlain();
        }
    }

    public static final class Factory implements DataSource.Factory {
        private final DataSource.Factory upstream;
        private final Probe probe;

        /** `url` and `key`: this episode's URL and file identity, whose extensions decide whether to detect. */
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

    /** A clear ordinary extension needs no detection while m2ts, iso and unrecognized ones do. */
    static boolean needsProbe(String address) {
        if (address == null) return true;
        String path = address.toLowerCase(Locale.ROOT).split("[?#]", 2)[0];
        int slash = path.lastIndexOf('/');
        int dot = path.lastIndexOf('.');
        if (dot <= slash) return true;
        switch (path.substring(dot + 1)) {
            case "mp4": case "m4v": case "mkv": case "webm": case "mov": case "flv": case "avi":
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
    /** The logical stream position being read (M2TS bytes); the inner data source starts there and runs to the end of this extent. */
    private long source;
    /** The TS bytes still to be handed to the player; C.LENGTH_UNSET while unknown. */
    private long remaining;
    /** How much of this extent is left to read; -1 up to the end of the file. */
    private long extentLeft;
    private boolean upstreamOpen;
    /** Buffered 64 KiB M2TS -> 188-byte TS stripper, lazily created only for M2TS/ISO streams. */
    private M2ts.Stripper stripper;
    /** Reused 40 KiB probed head for plain extensionless files opened at offset 0 (eliminates a duplicate HTTP/SMB open). */
    private byte[] plainHead;
    private int plainHeadPos;
    private int plainHeadLen;
    private boolean plainUpstreamOpen;

    private DiscDataSource(DataSource.Factory factory, Probe probe) {
        this.factory = factory;
        this.upstream = factory.createDataSource();
        this.probe = probe;
    }

    @Override
    public void addTransferListener(TransferListener listener) {
        upstream.addTransferListener(listener);
    }

    @Override
    public long open(DataSpec dataSpec) throws IOException {
        plainHead = null;
        plainHeadPos = 0;
        plainHeadLen = 0;
        plainUpstreamOpen = false;
        // Fast path for the first extensionless open at offset 0: probe on this same upstream stream so plain files skip a second open/download.
        // Require at least PROBE_BYTES (or unbounded length) so small bounded opens cannot truncate UDF sector 16 and misclassify an ISO as PLAIN.
        if (probe.layout == null && dataSpec.position == 0
                && (dataSpec.length == C.LENGTH_UNSET || dataSpec.length >= DiscLayout.PROBE_BYTES)) {
            long opened = detectWithUpstream(dataSpec);
            if (layout.isPlain()) return opened;
        } else {
            layout = layout(dataSpec);
            if (layout.isPlain()) return upstream.open(dataSpec);
        }
        spec = dataSpec;
        long total = layout.tsLength();
        if (total >= 0 && dataSpec.position > total) throw new IOException("the position is past the end: " + dataSpec.position);
        long available = total < 0 ? C.LENGTH_UNSET : total - dataSpec.position;
        remaining = dataSpec.length != C.LENGTH_UNSET ? (available == C.LENGTH_UNSET ? dataSpec.length : Math.min(dataSpec.length, available))
                : available;
        // Reading starts at the corresponding position of the source packet holding this TS byte (inside the packet when it lands there, with Stripper skipping the source packet header)
        source = M2ts.sourceOffset(dataSpec.position);
        if (stripper == null) stripper = new M2ts.Stripper();
        stripper.reset(source);
        openAt(source);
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
        int n = stripper.read(this::readUpstream, buffer, offset, want);
        if (n < 0) return C.RESULT_END_OF_INPUT;
        if (remaining != C.LENGTH_UNSET) remaining -= n;
        return n;
    }

    /** Reads from the inner data source, moving on to the next extent when one ends, and advances the logical stream position by what was read. */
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

    /** Opens the inner data source at the logical stream's `position` and reads to the end of that extent; false when past the end. */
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
        if (layout != null && layout.isPlain()) {
            plainUpstreamOpen = false;
            upstream.close();
            return;
        }
        if (plainUpstreamOpen) {
            plainUpstreamOpen = false;
            upstream.close();
        }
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
     * Probes the stream on {@link #upstream} directly when opening at offset 0: if the file turns out to be ordinary (non-disc),
     * keeps {@link #upstream} open and replays the 40 KiB already read, avoiding a second HTTP/SMB open and download.
     */
    private long detectWithUpstream(DataSpec dataSpec) throws IOException {
        synchronized (probe) {
            if (probe.layout != null) {
                layout = probe.layout;
                return layout.isPlain() ? upstream.open(dataSpec) : C.LENGTH_UNSET;
            }
            long opened = upstream.open(dataSpec);
            plainUpstreamOpen = true;
            try {
                byte[] head = new byte[DiscLayout.PROBE_BYTES];
                int got = 0;
                int limit = dataSpec.length == C.LENGTH_UNSET ? head.length : (int) Math.min(head.length, dataSpec.length);
                while (got < limit) {
                    int n = upstream.read(head, got, limit - got);
                    if (n == C.RESULT_END_OF_INPUT) break;
                    got += n;
                }
                long fileLength = dataSpec.length == C.LENGTH_UNSET && opened != C.LENGTH_UNSET ? opened : -2;
                RangeBytes bytes = new RangeBytes(factory.createDataSource(), dataSpec, fileLength);
                DiscLayout detected = DiscLayout.probe(bytes, head, got);
                probe.layout = detected;
                layout = detected;
                if (detected.isPlain()) {
                    if (got > 0) {
                        plainHead = head;
                        plainHeadPos = 0;
                        plainHeadLen = got;
                    }
                    return opened;
                }
                plainUpstreamOpen = false;
                upstream.close();
                return C.LENGTH_UNSET;
            } catch (IOException | RuntimeException e) {
                plainUpstreamOpen = false;
                try {
                    upstream.close();
                } catch (IOException ignored) {
                    // Preserve the original detection error
                }
                throw e;
            }
        }
    }

    /** How this episode is read: used directly once known, otherwise (the first open) the head is read to decide and for an ISO the UDF is parsed too. */
    private DiscLayout layout(DataSpec dataSpec) throws IOException {
        DiscLayout known = probe.layout;
        if (known != null) return known;
        synchronized (probe) {
            if (probe.layout == null) probe.layout = detect(dataSpec);
            return probe.layout;
        }
    }

    private DiscLayout detect(DataSpec dataSpec) throws IOException {
        RangeBytes bytes = new RangeBytes(factory.createDataSource(), dataSpec, -2);
        byte[] head = new byte[DiscLayout.PROBE_BYTES];
        int n = bytes.read(0, head, 0, head.length);
        return DiscLayout.probe(bytes, head, Math.max(0, n));
    }

    /**
     * Read by range (one request each), for detection and UDF parsing. The first one (the head) has no length limit and brings the file length along;
     * afterwards only the exact bytes are asked for (nothing extra is pulled over the network).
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
            int total = 0;
            try {
                boolean first = this.length == -2;
                long opened = source.open(base.buildUpon().setPosition(position).setLength(first ? C.LENGTH_UNSET : length).build());
                if (first) this.length = opened == C.LENGTH_UNSET ? -1 : position + opened;
                while (total < length) {
                    int n = source.read(buffer, offset + total, length - total);
                    if (n == C.RESULT_END_OF_INPUT) break;
                    total += n;
                }
            } finally {
                source.close();
            }
            return total;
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
