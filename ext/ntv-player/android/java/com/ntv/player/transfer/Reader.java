package com.ntv.player.transfer;

import java.io.IOException;
import java.util.List;
import java.util.Map;

/**
 * One read (handed out by {@link TransferHub#open}): it reads the bytes of [start, end) in order, the data being fetched ahead by its stream over several connections.
 * A read of data not there yet blocks (a thread interrupt throws {@link java.io.InterruptedIOException}). {@link #close} is mandatory once done.
 * It is not thread safe: one read is used on one thread.
 */
public final class Reader {
    private final Stream stream;
    /** The next byte to read (an absolute position); volatile so Stream.plan() sees progress without per-read locking. */
    volatile long position;
    /** Reading up to here (exclusive); -1 at open (to the end of the file) and settled once the length is known. */
    long end;
    /** The bytes read in order since opening (which decides the prefetch amount). */
    long consumed;
    /** The prefetch step (see {@link Stream}). */
    int level;
    /** Next {@link #consumed} byte count that raises {@link #level}, avoiding recomputing on every read. */
    long nextRampAt;
    /** Currently pinned block for lock-free intra-block reads (pin count maintained under Stream.lock). */
    Stream.Block pinned;
    volatile boolean closed;
    private long available;

    Reader(Stream stream, long position, long end, int level, long nextRampAt) {
        this.stream = stream;
        this.position = position;
        this.end = end;
        this.level = level;
        this.nextRampAt = nextRampAt;
    }

    /** Waits for the first response (the file length), throwing the reason on failure. */
    void awaitOpen() throws IOException {
        available = stream.awaitOpen(this);
    }

    /** How many bytes this read can deliver in total. */
    public long length() {
        return available;
    }

    /** Reads at most `length` bytes into `target[offset...]`, giving -1 once done. */
    public int read(byte[] target, int offset, int length) throws IOException {
        if (length == 0) return 0;
        return stream.read(this, target, offset, length);
    }

    /** The first response's headers (Content-Type and so on). */
    public Map<String, List<String>> responseHeaders() {
        return stream.responseHeaders();
    }

    /** Closes it, leaving the blocks and requests near it for a while ({@link TransferConfig#lingerMs}). Calling it again is harmless. */
    public void close() {
        stream.detach(this);
    }
}
