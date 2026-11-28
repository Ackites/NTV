package com.ntv.player.transfer;

import java.nio.ByteBuffer;
import java.util.ArrayDeque;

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
