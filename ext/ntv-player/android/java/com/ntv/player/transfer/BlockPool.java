package com.ntv.player.transfer;

import java.util.ArrayDeque;

/**
 * Pooled block memory: fixed-size {@code byte[]} arrays accounted against a budget and reused once released
 * (avoiding repeated multi-MiB allocations and GC pauses).
 *
 * <p>On ART arrays of 12 KiB or larger live in the non-moving Large Object Space (counting against the same Java heap
 * limit as direct buffers), while allowing socket reads directly into the array and fast intrinsic {@code System.arraycopy}
 * without intermediate bounce buffers or {@code ByteBuffer.duplicate()} wrapper allocations.
 */
final class BlockPool {
    private final int blockSize;
    private final int capacity;
    private final ArrayDeque<byte[]> free = new ArrayDeque<>();
    /** The blocks handed out and not yet returned. */
    private int inUse;

    BlockPool(int blockSize, int capacity) {
        this.blockSize = blockSize;
        this.capacity = capacity;
    }

    /** Takes one block; null when the budget is used up (the caller holds off on requests until a reader consumes some and frees room). */
    synchronized byte[] tryAcquire() {
        if (inUse >= capacity) return null;
        inUse++;
        byte[] buffer = free.poll();
        return buffer != null ? buffer : new byte[blockSize];
    }

    synchronized void release(byte[] buffer) {
        inUse--;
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
