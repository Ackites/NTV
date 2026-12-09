package com.ntv.player;

import android.net.Uri;
import androidx.media3.datasource.DataSource;
import androidx.media3.datasource.DataSpec;
import androidx.media3.datasource.TransferListener;
import java.io.IOException;
import java.nio.ByteBuffer;
import java.util.List;
import java.util.Map;

/**
 * Files in an SMB share ({@code smb://host[:port]/share/path}): the protocol is in Rust (ntv-smb over JNI) and this is only the entry point.
 * An episode on SMB is handed by {@link Http#network} to {@link #factory}, so playback, downloads and the casting relay can all read it;
 * an external subtitle may be in the share or online and {@link #or} splits them by URL.
 *
 * <p>Credentials: the episode's {@code Authorization: Basic} header (as with WebDAV, never in the URL); a guest without it.
 */
final class Smb {
    private Smb() {}

    static boolean isSmb(String url) {
        return url != null && url.trim().regionMatches(true, 0, "smb://", 0, 6);
    }

    static boolean isSmb(Uri uri) {
        return uri != null && "smb".equalsIgnoreCase(uri.getScheme());
    }

    /** An episode on SMB: the data source reading it (carrying the episode's Authorization). */
    static DataSource.Factory factory(Map<String, String> headers) {
        String authorization = authorization(headers);
        return () -> new SmbDataSource(authorization);
    }

    /** Splits by the URL's scheme: smb:// reads SMB and the rest goes to `other`. */
    static DataSource.Factory or(Map<String, String> headers, DataSource.Factory other) {
        DataSource.Factory smb = factory(headers);
        return () -> new Switch(smb.createDataSource(), other.createDataSource());
    }

    private static String authorization(Map<String, String> headers) {
        for (Map.Entry<String, String> e : headers.entrySet()) {
            if ("Authorization".equalsIgnoreCase(e.getKey().trim())) return e.getValue();
        }
        return null;
    }

    /** Walks the cause chain for an SMB failure reason (Chinese, for the user); null without one. */
    static String reasonOf(Throwable error) {
        for (Throwable t = error; t != null; t = t.getCause()) {
            if (t instanceof SmbException) return t.getMessage();
        }
        return null;
    }

    /** Why SMB cannot read it: the message is Chinese for the user (a login failure, a missing file, cannot connect and so on) and is thrown by Rust. */
    static final class SmbException extends IOException {
        SmbException(String message) {
            super(message);
        }
    }

    /** Opens a file, returning {handle, length}; a failure throws {@link SmbException}. It blocks (signing in, opening). */
    static native long[] nativeOpen(String url, String authorization) throws IOException;

    /** Zero-copy read of up to `length` bytes from `position` straight into a direct {@link ByteBuffer}, giving -1 at EOF. It blocks. */
    static native int nativeReadDirect(long handle, long position, ByteBuffer buffer, int length) throws IOException;

    static native void nativeClose(long handle);

    /** Picks SMB or another data source by the URL being opened. */
    private static final class Switch implements DataSource {
        private final DataSource smb;
        private final DataSource other;
        private DataSource active;

        Switch(DataSource smb, DataSource other) {
            this.smb = smb;
            this.other = other;
        }

        @Override
        public void addTransferListener(TransferListener listener) {
            smb.addTransferListener(listener);
            other.addTransferListener(listener);
        }

        @Override
        public long open(DataSpec dataSpec) throws IOException {
            active = isSmb(dataSpec.uri) ? smb : other;
            return active.open(dataSpec);
        }

        @Override
        public int read(byte[] buffer, int offset, int length) throws IOException {
            return active.read(buffer, offset, length);
        }

        @Override
        public Uri getUri() {
            return active == null ? null : active.getUri();
        }

        @Override
        public Map<String, List<String>> getResponseHeaders() {
            return active == null ? java.util.Collections.emptyMap() : active.getResponseHeaders();
        }

        @Override
        public void close() throws IOException {
            if (active != null) {
                DataSource closing = active;
                active = null;
                closing.close();
            }
        }
    }
}
