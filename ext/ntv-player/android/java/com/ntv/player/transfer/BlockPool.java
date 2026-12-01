package com.ntv.player.transfer;

import java.nio.ByteBuffer;
import java.util.ArrayDeque;

/**
 * The block memory: direct buffers accounted against a budget and put back for reuse once done (so big arrays are not allocated and collected over and over, which would cause GC pauses).
 *
 * <p>Note that on ART direct buffers are in the Java heap too (the non-moving space) and count against the same heap limit as the player's buffers,
 * so the budget goes by the heap limit (`com.ntv.player.Http`). When no stream is using any ({@link #trim}) the idle buffers are released.
 */
final class BlockPool {
    private final int blockSize;
    private final int capacity;
    private final ArrayDeque<ByteBuffer> free = new ArrayDeque<>();
    /** The blocks handed out and not yet returned. */
    private int inUse;

    BlockPool(int blockSize, int capacity) {
        this.blockSize = blockSize;
        this.capacity = capacity;
    }

    /** Takes one block; null when the budget is used up (the caller holds off on requests until a reader consumes some and frees room). */
    synchronized ByteBuffer tryAcquire() {
        if (inUse >= capacity) return null;
        inUse++;
        ByteBuffer buffer = free.poll();
        return buffer != null ? buffer : ByteBuffer.allocateDirect(blockSize);
    }

    synchronized void release(ByteBuffer buffer) {
        inUse--;
        buffer.clear();
        free.push(buffer);
    }

    /** Releases the idle buffers (when no stream is using any). */
    synchronized void trim() {
        free.clear();
    }

    synchronized int inUse() {
        return inUse;
    }

    int capacity() {
        return capacity;
    }
}
