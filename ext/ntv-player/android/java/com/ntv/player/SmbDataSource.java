package com.ntv.player;

import android.net.Uri;
import androidx.media3.common.C;
import androidx.media3.common.PlaybackException;
import androidx.media3.datasource.BaseDataSource;
import androidx.media3.datasource.DataSourceException;
import androidx.media3.datasource.DataSpec;
import java.io.EOFException;
import java.io.IOException;

/**
 * Reads one file in an SMB share (over JNI to Rust through {@link Smb}). ExoPlayer reads only tens of KB at a time and a network round trip per read would be too slow,
 * so a block (1 MiB, no more than what is left to read) is asked of Rust and handed out bit by bit; a seek (a reopen) discards the block.
 * One instance is used on one thread at a time (Media3's contract).
 */
final class SmbDataSource extends BaseDataSource {
    /** How much is asked of Rust at once: a round trip on the LAN is about 1 ms and 1 MiB blocks saturate a gigabit. */
    private static final int CHUNK = 1 << 20;

    private final String authorization;
    private byte[] chunk;
    /** What is left of the block is [chunkStart, chunkEnd). */
    private int chunkStart;
    private int chunkEnd;
    private long handle;
    private Uri uri;
    /** The position in the file of the next byte to hand out. */
    private long position;
    /** How much this open still has to hand out. */
    private long bytesRemaining;
    private boolean opened;

    SmbDataSource(String authorization) {
        super(/* isNetwork= */ true);
        this.authorization = authorization;
    }

    @Override
    public long open(DataSpec dataSpec) throws IOException {
        uri = dataSpec.uri;
        transferInitializing(dataSpec);
        long[] opened = Smb.nativeOpen(uri.toString(), authorization);
        if (opened == null) throw new IOException("cannot open the SMB file: " + uri);
        handle = opened[0];
        long length = opened[1];
        if (dataSpec.position > length) {
            Smb.nativeClose(handle);
            handle = 0;
            throw new DataSourceException(PlaybackException.ERROR_CODE_IO_READ_POSITION_OUT_OF_RANGE);
        }
        position = dataSpec.position;
        long available = length - position;
        bytesRemaining = dataSpec.length == C.LENGTH_UNSET ? available : Math.min(dataSpec.length, available);
        chunkStart = chunkEnd = 0;
        this.opened = true;
        transferStarted(dataSpec);
        return bytesRemaining;
    }

    @Override
    public int read(byte[] buffer, int offset, int length) throws IOException {
        if (length == 0) return 0;
        if (bytesRemaining == 0) return C.RESULT_END_OF_INPUT;
        if (chunkStart == chunkEnd) {
            if (chunk == null) chunk = new byte[CHUNK];
            int want = (int) Math.min(CHUNK, bytesRemaining);
            int n = Smb.nativeRead(handle, position, chunk, 0, want);
            // The length was known at open and the end came before enough was read: the file shrank while being read
            if (n < 0) throw new EOFException("the SMB file is shorter than when it was opened: " + uri);
            chunkStart = 0;
            chunkEnd = n;
        }
        int n = (int) Math.min(Math.min(length, chunkEnd - chunkStart), bytesRemaining);
        System.arraycopy(chunk, chunkStart, buffer, offset, n);
        chunkStart += n;
        position += n;
        bytesRemaining -= n;
        bytesTransferred(n);
        return n;
    }

    @Override
    public Uri getUri() {
        return uri;
    }

    @Override
    public void close() {
        if (handle != 0) {
            Smb.nativeClose(handle);
            handle = 0;
        }
        uri = null;
        chunkStart = chunkEnd = 0;
        if (opened) {
            opened = false;
            transferEnded();
        }
    }
}
