package com.ntv.player.transfer;

/**
 * The transfer engine's parameters. The app uses {@link #forBudget} (the budget from the device's memory and everything else at its default); tests can switch to small blocks and short time limits.
 *
 * <p>The reason for the defaults is in docs/transfer.md: cloud drives (Quark and others) throttle <b>per connection</b>, short requests run at full speed and long ones are cut off,
 * so the file is cut into blocks with several connections pulling neighbouring ranges at once; a request covers at most 16 MiB (smaller ones raise the share of request count and first-byte waits,
 * measured at 16 MiB on Quark with OpenList using 10 MiB).
 */
public final class TransferConfig {
    /** How large a block is (bytes): the unit of caching, reading and memory accounting. */
    public final int blockSize;
    /** At most how many blocks one request covers. */
    public final int maxSpanBlocks;
    /** The memory budget (blocks): all streams together hold at most this many blocks at once. */
    public final int capacityBlocks;
    /** How long (ms) the blocks near a closed reader and its requests in flight stay: after a seek or a TV changing connections they often come straight back to carry on. */
    public final long lingerMs;
    /** How long (ms) renewal is awaited after a link expires: beyond it with no new URL the readers get the expiry status code. */
    public final long renewTimeoutMs;
    /** How many failures in a row a request tolerates before giving up (with exponential backoff in between). */
    public final int maxAttempts;
    /** How long (ms) the first retry waits, doubling each time up to {@link #MAX_BACKOFF_MS}. */
    public final long retryBaseMs;
    /** A reader starts prefetching after this many bytes read in order (the first step of the slow start); from then on every doubling doubles the blocks one request covers. */
    public final long rampBytes;

    /** The retry wait limit (ms). */
    static final long MAX_BACKOFF_MS = 4_000;

    /** The default block size: 2 MiB. */
    public static final int DEFAULT_BLOCK = 2 * 1024 * 1024;

    public TransferConfig(int blockSize, int maxSpanBlocks, int capacityBlocks, long lingerMs, long renewTimeoutMs,
                          int maxAttempts, long retryBaseMs, long rampBytes) {
        if (blockSize <= 0 || maxSpanBlocks <= 0 || capacityBlocks < 2 || maxAttempts <= 0) {
            throw new IllegalArgumentException("invalid transfer settings");
        }
        this.blockSize = blockSize;
        this.maxSpanBlocks = maxSpanBlocks;
        this.capacityBlocks = capacityBlocks;
        this.lingerMs = lingerMs;
        this.renewTimeoutMs = renewTimeoutMs;
        this.maxAttempts = maxAttempts;
        this.retryBaseMs = retryBaseMs;
        this.rampBytes = rampBytes;
    }

    /**
     * The default parameters for a memory budget (bytes): 2 MiB blocks, at most 8 blocks (16 MiB) per request, 10 seconds left behind a closed reader,
     * 30 seconds of renewal waiting, 6 retries and prefetching after 256 KiB read in order.
     */
    public static TransferConfig forBudget(long budgetBytes) {
        int blocks = (int) Math.max(4, Math.min(Integer.MAX_VALUE, budgetBytes / DEFAULT_BLOCK));
        return new TransferConfig(DEFAULT_BLOCK, 8, blocks, 10_000, 30_000, 6, 250, 256 * 1024);
    }

    /** How many blocks ahead one reader prefetches at most (not counting the one it is reading): half the budget, leaving room for other readers and for looking back. */
    int maxAheadBlocks() {
        return Math.max(1, capacityBlocks / 2 - 1);
    }
}
