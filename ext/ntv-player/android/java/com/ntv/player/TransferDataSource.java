package com.ntv.player;

import android.net.Uri;
import androidx.annotation.Nullable;
import androidx.media3.common.C;
import androidx.media3.common.PlaybackException;
import androidx.media3.datasource.BaseDataSource;
import androidx.media3.datasource.DataSource;
import androidx.media3.datasource.DataSpec;
import androidx.media3.datasource.HttpDataSource;
import com.ntv.player.transfer.Reader;
import com.ntv.player.transfer.TransferException;
import com.ntv.player.transfer.TransferHub;
import com.ntv.player.transfer.TransferSpec;
import java.io.IOException;
import java.io.InterruptedIOException;
import java.util.Collections;
import java.util.List;
import java.util.Map;

/**
 * A Media3 data source → the concurrent range transfer ({@link TransferHub}). The identity used to read is the DataSpec's cache key ({@code customCacheKey}, that is the episode URL)
 * or the URL itself without one.
 *
 * <p>When a site does not support ranges (it answers 200) the plain single connection data source (`fallback`) takes over and that site keeps using it.
 * Errors become Media3's types: a status code gives {@link HttpDataSource.InvalidResponseCodeException} (from which the playback page words its message)
 * and the rest {@link HttpDataSource.HttpDataSourceException}.
 */
final class TransferDataSource extends BaseDataSource {
    private final TransferHub hub;
    private final Map<String, String> headers;
    private final int connections;
    private final boolean renewable;
    private final HttpDataSource.Factory fallback;

    @Nullable private Reader reader;
    @Nullable private DataSource delegate;
    @Nullable private DataSpec dataSpec;
    private boolean opened;

    /** @param headers the headers every request carries (the User-Agent included) */
    TransferDataSource(TransferHub hub, Map<String, String> headers, int connections, boolean renewable,
                       HttpDataSource.Factory fallback) {
        super(/* isNetwork= */ true);
        this.hub = hub;
        this.headers = headers;
        this.connections = connections;
        this.renewable = renewable;
        this.fallback = fallback;
    }

    @Override
    public long open(DataSpec spec) throws IOException {
        dataSpec = spec;
        String url = spec.uri.toString();
        if (!hub.supports(url)) return openFallback(spec);
        transferInitializing(spec);
        String key = spec.key != null ? spec.key : url;
        long length = spec.length == C.LENGTH_UNSET ? -1 : spec.length;
        try {
            reader = hub.open(new TransferSpec(key, url, headers, connections, renewable, spec.position, length));
        } catch (TransferException e) {
            if (e.unsupported) return openFallback(spec);
            throw translate(e, spec, HttpDataSource.HttpDataSourceException.TYPE_OPEN);
        } catch (IOException e) {
            throw translate(e, spec, HttpDataSource.HttpDataSourceException.TYPE_OPEN);
        }
        opened = true;
        transferStarted(spec);
        return reader.length();
    }

    /** Ranges unsupported: handed to the plain data source (which reports the transfer progress itself). */
    private long openFallback(DataSpec spec) throws IOException {
        DataSource source = fallback.createDataSource();
        delegate = source;
        return source.open(spec);
    }

    @Override
    public int read(byte[] buffer, int offset, int length) throws IOException {
        if (delegate != null) return delegate.read(buffer, offset, length);
        if (reader == null) throw new IOException("not open");
        int n;
        try {
            n = reader.read(buffer, offset, length);
        } catch (IOException e) {
            throw translate(e, dataSpec, HttpDataSource.HttpDataSourceException.TYPE_READ);
        }
        if (n < 0) return C.RESULT_END_OF_INPUT;
        bytesTransferred(n);
        return n;
    }

    @Nullable
    @Override
    public Uri getUri() {
        return delegate != null ? delegate.getUri() : dataSpec != null ? dataSpec.uri : null;
    }

    @Override
    public Map<String, List<String>> getResponseHeaders() {
        if (delegate != null) return delegate.getResponseHeaders();
        return reader != null ? reader.responseHeaders() : Collections.emptyMap();
    }

    @Override
    public void close() throws IOException {
        if (delegate != null) {
            DataSource d = delegate;
            delegate = null;
            d.close();
            return;
        }
        if (reader != null) {
            reader.close();
            reader = null;
        }
        if (opened) {
            opened = false;
            transferEnded();
        }
    }

    private static IOException translate(IOException e, @Nullable DataSpec spec, int type) {
        if (e instanceof InterruptedIOException) return e;
        DataSpec at = spec != null ? spec : new DataSpec(Uri.EMPTY);
        if (e instanceof TransferException && ((TransferException) e).status > 0) {
            return new HttpDataSource.InvalidResponseCodeException(
                    ((TransferException) e).status, null, e, Collections.emptyMap(), at, new byte[0]);
        }
        return new HttpDataSource.HttpDataSourceException(e, at, PlaybackException.ERROR_CODE_IO_NETWORK_CONNECTION_FAILED, type);
    }
}
