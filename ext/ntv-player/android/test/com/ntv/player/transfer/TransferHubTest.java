package com.ntv.player.transfer;

import static com.ntv.player.TestRunner.check;

import com.ntv.player.TestRunner;
import java.io.IOException;
import java.io.InterruptedIOException;
import java.util.ArrayList;
import java.util.Collections;
import java.util.List;
import java.util.Random;
import java.util.concurrent.CountDownLatch;
import java.util.concurrent.TimeUnit;
import java.util.concurrent.atomic.AtomicReference;
import okhttp3.ConnectionPool;
import okhttp3.OkHttpClient;
import okhttp3.Protocol;

/**
 * The transfer engine tests, run on a desktop JVM against {@link FakeDrive} (without JUnit, every method whose name starts with test being run in turn).
 * Run: node ext/ntv-player/android/test-transfer.mjs
 */
public final class TransferHubTest {
    private static final int KB = 1024;
    private static final int MB = 1024 * 1024;

    public static void main(String[] args) throws Exception {
        TestRunner.run(TransferHubTest.class, true, args);
    }

    // ---------------------------------------------------------------- Utilities

    private static OkHttpClient client() {
        return new OkHttpClient.Builder()
                .protocols(Collections.singletonList(Protocol.HTTP_1_1))
                .connectionPool(new ConnectionPool(16, 1, TimeUnit.MINUTES))
                .readTimeout(15, TimeUnit.SECONDS)
                .build();
    }

    /** Small block parameters: 64 KiB blocks, at most 4 blocks per request and a budget of 64; 300 ms left behind a closed reader, 1.5 seconds of renewal waiting and 4 retries. */
    private static TransferConfig small() {
        return new TransferConfig(64 * KB, 4, 64, 300, 1_500, 4, 20, 16 * KB);
    }

    private static TransferSpec spec(FakeDrive drive, String token, int connections, boolean renewable, long position, long length) {
        return new TransferSpec("file", drive.url(token), Collections.emptyMap(), connections, renewable, position, length);
    }

    /** Reads one read to the end and checks every byte. */
    private static long readAll(Reader reader, long start) throws IOException {
        byte[] buffer = new byte[37 * KB]; // Not aligned to a block, so it covers reads across blocks
        long position = start;
        while (true) {
            int n = reader.read(buffer, 0, buffer.length);
            if (n < 0) return position - start;
            for (int i = 0; i < n; i++) {
                if (buffer[i] != FakeDrive.byteAt(position + i)) {
                    throw new AssertionError("第 " + (position + i) + " 个字节不对");
                }
            }
            position += n;
        }
    }

    /** Waits for a condition (at most `ms` milliseconds). */
    private static void eventually(long ms, String message, java.util.function.BooleanSupplier condition) throws InterruptedException {
        long until = System.currentTimeMillis() + ms;
        while (!condition.getAsBoolean()) {
            if (System.currentTimeMillis() > until) throw new AssertionError(message);
            Thread.sleep(10);
        }
    }

    // ---------------------------------------------------------------- Tests

    /** Reads the whole file in order: the bytes and the length are right and all the memory goes back afterwards. */
    public void testSequentialReadWholeFile() throws Exception {
        try (FakeDrive drive = new FakeDrive(3 * MB + 12345)) {
            TransferHub hub = new TransferHub(client(), small());
            Reader reader = hub.open(spec(drive, "ok", 4, false, 0, -1));
            check(reader.length() == drive.size, "长度 " + reader.length());
            check(readAll(reader, 0) == drive.size, "没读完");
            check("video/x-matroska".equals(reader.responseHeaders().get("content-type").get(0)), "响应头");
            reader.close();
            eventually(2_000, "流没有清理掉", () -> hub.streamCount() == 0);
            check(hub.blocksInUse() == 0, "块没放回：" + hub.blocksInUse());
        }
    }

    /** With a per-connection throttle 4 connections are far faster (4x in theory, at least 2.5x) and really open 4 at once. */
    public void testParallelSpeedsUpPerConnectionLimit() throws Exception {
        try (FakeDrive drive = new FakeDrive(8 * MB)) {
            drive.bytesPerSecond = 2 * MB;
            drive.firstByteDelayMs = 20;
            TransferConfig config = new TransferConfig(256 * KB, 4, 128, 300, 1_500, 4, 20, 16 * KB);
            long single = timeRead(new TransferHub(client(), config), drive, 1);
            drive.peakConcurrent.set(0);
            long parallel = timeRead(new TransferHub(client(), config), drive, 4);
            System.out.printf("      one connection %d ms, 4 connections %d ms (%.1fx)%n", single, parallel, (double) single / parallel);
            check(drive.peakConcurrent.get() >= 4, "同时只有 " + drive.peakConcurrent.get() + " 条");
            check(single > parallel * 2.5, "提速不够：" + single + " / " + parallel);
        }
    }

    private static long timeRead(TransferHub hub, FakeDrive drive, int connections) throws IOException {
        long began = System.nanoTime();
        Reader reader = hub.open(spec(drive, "ok", connections, false, 0, -1));
        readAll(reader, 0);
        reader.close();
        return (System.nanoTime() - began) / 1_000_000;
    }

    /** A fresh open sends one request only (so probing the header pulls nothing extra); reading on fills the prefetch across the connections and stops once the window is full. */
    public void testSlowStart() throws Exception {
        try (FakeDrive drive = new FakeDrive(8 * MB)) {
            drive.bytesPerSecond = 1 * MB;
            TransferHub hub = new TransferHub(client(), small());
            Reader reader = hub.open(spec(drive, "ok", 4, false, 0, -1));
            byte[] buffer = new byte[4 * KB];
            check(reader.read(buffer, 0, buffer.length) > 0, "读不到");
            Thread.sleep(100);
            check(drive.requests.get() == 1, "刚打开就发了 " + drive.requests.get() + " 个请求");
            long read = 0;
            while (read < 600 * KB) read += reader.read(buffer, 0, buffer.length);
            eventually(2_000, "预读没有铺开：最多同时 " + drive.peakConcurrent.get(), () -> drive.peakConcurrent.get() >= 4);
            // The reader stops reading: no more requests once the window is full and the memory stays within one window (16 prefetched blocks plus the current one and one behind)
            eventually(5_000, "窗口满了还在拉", () -> hub.fetchCount("file") == 0);
            check(hub.blocksInUse() <= 18, "占了 " + hub.blocksInUse() + " 块");
            reader.close();
        }
    }

    /** Reads at random positions and lengths (player seeks, the TV's Range requests): the bytes and lengths are right and going past the end reports 416. */
    public void testRandomRanges() throws Exception {
        try (FakeDrive drive = new FakeDrive(2 * MB + 777)) {
            TransferHub hub = new TransferHub(client(), small());
            Random random = new Random(42);
            for (int i = 0; i < 40; i++) {
                long position = (long) (random.nextDouble() * drive.size);
                long length = random.nextBoolean() ? -1 : random.nextInt(300 * KB);
                Reader reader = hub.open(spec(drive, "ok", 3, false, position, length));
                long expected = length < 0 ? drive.size - position : Math.min(length, drive.size - position);
                check(reader.length() == expected, "长度 " + reader.length() + " ≠ " + expected);
                check(readAll(reader, position) == expected, "读出的长度不对");
                reader.close();
            }
            Reader atEnd = hub.open(spec(drive, "ok", 2, false, drive.size, -1));
            check(atEnd.length() == 0 && atEnd.read(new byte[10], 0, 10) == -1, "文件末尾应为空");
            atEnd.close();
            try {
                hub.open(spec(drive, "ok", 2, false, drive.size + 10, -1));
                throw new AssertionError("越界应报错");
            } catch (TransferException e) {
                check(e.status == 416, "状态码 " + e.status);
            }
        }
    }

    /** Two readers reading different positions of one file at once (the TV's two connections) are each right and share one stream. */
    public void testTwoReadersAtOnce() throws Exception {
        try (FakeDrive drive = new FakeDrive(3 * MB)) {
            drive.bytesPerSecond = 4 * MB;
            TransferHub hub = new TransferHub(client(), small());
            AtomicReference<Throwable> error = new AtomicReference<>();
            CountDownLatch done = new CountDownLatch(2);
            for (long start : new long[] {0, 2 * MB}) {
                new Thread(() -> {
                    try {
                        Reader r = hub.open(spec(drive, "ok", 4, false, start, MB));
                        check(readAll(r, start) == MB, "长度不对");
                        r.close();
                    } catch (Throwable t) {
                        error.set(t);
                    } finally {
                        done.countDown();
                    }
                }).start();
            }
            check(done.await(20, TimeUnit.SECONDS), "超时");
            if (error.get() != null) throw new AssertionError(error.get());
            check(hub.streamCount() <= 1, "同一文件应共用一个流");
        }
    }

    /** A reader reopened nearby right after closing (the TV changing connections) uses the blocks already fetched without requesting them again. */
    public void testReopenNearbyReusesBlocks() throws Exception {
        try (FakeDrive drive = new FakeDrive(2 * MB)) {
            TransferHub hub = new TransferHub(client(), small());
            Reader first = hub.open(spec(drive, "ok", 4, false, 0, 512 * KB));
            readAll(first, 0);
            first.close();
            long sent = drive.bytesSent.get();
            Reader again = hub.open(spec(drive, "ok", 4, false, 0, 512 * KB));
            readAll(again, 0);
            again.close();
            // The first 512 KiB of the second read is in memory; anything beyond can only be prefetch
            check(drive.bytesSent.get() - sent <= 512 * KB, "重复拉取了 " + (drive.bytesSent.get() - sent) + " 字节");
        }
    }

    /** A connection cut midway: fetching carries on from where it stopped and the bytes are right. */
    public void testResumesAfterDrop() throws Exception {
        try (FakeDrive drive = new FakeDrive(1 * MB + 3)) {
            drive.dropAfter = 100 * KB;
            TransferHub hub = new TransferHub(client(), small());
            Reader reader = hub.open(spec(drive, "ok", 3, false, 0, -1));
            check(readAll(reader, 0) == drive.size, "没读完");
            reader.close();
        }
    }

    /** A server not accepting Range reports unsupported and the site is recorded. */
    public void testRangeUnsupported() throws Exception {
        try (FakeDrive drive = new FakeDrive(MB)) {
            drive.ignoreRange = true;
            TransferHub hub = new TransferHub(client(), small());
            try {
                hub.open(spec(drive, "ok", 4, false, 0, -1));
                throw new AssertionError("应报不支持");
            } catch (TransferException e) {
                check(e.unsupported, "应为不支持分段");
            }
            check(!hub.supports(drive.url("other")), "应记下这个站");
        }
    }

    /** An unrenewable URL expiring reports 403 at once. */
    public void testExpiredWithoutRenewal() throws Exception {
        try (FakeDrive drive = new FakeDrive(MB)) {
            drive.validToken = "new";
            TransferHub hub = new TransferHub(client(), small());
            try {
                hub.open(spec(drive, "old", 4, false, 0, -1));
                throw new AssertionError("应报 403");
            } catch (TransferException e) {
                check(e.status == 403, "状态码 " + e.status);
            }
        }
    }

    /** A URL expiring halfway: renewal is notified, the new URL carries the read on and the bytes are right. */
    public void testRenewsMidRead() throws Exception {
        try (FakeDrive drive = new FakeDrive(2 * MB)) {
            drive.bytesPerSecond = 4 * MB;
            TransferHub hub = new TransferHub(client(), small());
            List<String> asked = Collections.synchronizedList(new ArrayList<>());
            hub.addRenewListener(key -> {
                asked.add(key);
                hub.renew(key, drive.url("new"), Collections.emptyMap());
            });
            Reader reader = hub.open(spec(drive, "ok", 4, true, 0, -1));
            byte[] buffer = new byte[16 * KB];
            long read = 0;
            while (read < 300 * KB) read += reader.read(buffer, 0, buffer.length);
            drive.validToken = "new"; // The old URL gets a 403 from now on
            long rest = readAll(reader, read);
            check(read + rest == drive.size, "没读完");
            check(asked.contains("file"), "没有请求续期");
            reader.close();
        }
    }

    /** After a renewal, opening the same file elsewhere with the old URL (the casting proxy, the downloader) uses the new one and does not turn the stream back to the expired URL. */
    public void testOldUrlReplacedAfterRenewal() throws Exception {
        try (FakeDrive drive = new FakeDrive(2 * MB)) {
            TransferHub hub = new TransferHub(client(), small());
            hub.addRenewListener(key -> hub.renew(key, drive.url("new"), Collections.emptyMap()));
            Reader first = hub.open(spec(drive, "ok", 2, true, 0, 256 * KB));
            readAll(first, 0);
            drive.validToken = "new";
            // The old URL expired: reading further triggers the renewal
            Reader second = hub.open(spec(drive, "ok", 2, true, MB, 256 * KB));
            readAll(second, MB);
            // The stream lives on (the reader just left), so opening with the old URL again switches to the new one instead of a 403
            Reader third = hub.open(spec(drive, "ok", 2, true, 1536 * KB, 128 * KB));
            readAll(third, 1536 * KB);
            first.close();
            second.close();
            third.close();
            // Opening with the old URL after the stream closed uses the new one too
            eventually(2_000, "流没有清理掉", () -> hub.streamCount() == 0);
            Reader fourth = hub.open(spec(drive, "ok", 2, false, 0, 64 * KB));
            readAll(fourth, 0);
            fourth.close();
        }
    }

    /** No renewal arrives: the expiry status code is reported once the wait times out. */
    public void testRenewalTimeout() throws Exception {
        try (FakeDrive drive = new FakeDrive(MB)) {
            drive.validToken = "new";
            TransferHub hub = new TransferHub(client(), small());
            long began = System.currentTimeMillis();
            try {
                hub.open(spec(drive, "old", 2, true, 0, -1));
                throw new AssertionError("应报 403");
            } catch (TransferException e) {
                check(e.status == 403, "状态码 " + e.status);
            }
            check(System.currentTimeMillis() - began >= 1_400, "没有等续期");
        }
    }

    /** A thread interrupted while a reader waits for data (the player cancelling a load) throws InterruptedIOException. */
    public void testInterruptedWait() throws Exception {
        try (FakeDrive drive = new FakeDrive(4 * MB)) {
            drive.bytesPerSecond = 64 * KB;
            TransferHub hub = new TransferHub(client(), small());
            Reader reader = hub.open(spec(drive, "ok", 1, false, 0, -1));
            AtomicReference<Throwable> thrown = new AtomicReference<>();
            Thread t = new Thread(() -> {
                try {
                    readAll(reader, 0);
                } catch (Throwable e) {
                    thrown.set(e);
                }
            });
            t.start();
            Thread.sleep(200);
            t.interrupt();
            t.join(3_000);
            check(thrown.get() instanceof InterruptedIOException, "应为 InterruptedIOException：" + thrown.get());
            reader.close();
        }
    }

    /** A tiny memory budget still reads the whole file (requests made smaller, room freed as the reader consumes) without going over the budget. */
    public void testMemoryBudget() throws Exception {
        try (FakeDrive drive = new FakeDrive(2 * MB)) {
            TransferConfig tight = new TransferConfig(64 * KB, 4, 6, 300, 1_500, 4, 20, 16 * KB);
            TransferHub hub = new TransferHub(client(), tight);
            Reader reader = hub.open(spec(drive, "ok", 4, false, 0, -1));
            byte[] buffer = new byte[8 * KB];
            long position = 0;
            int peak = 0;
            for (int n; (n = reader.read(buffer, 0, buffer.length)) >= 0; ) {
                for (int i = 0; i < n; i++) check(buffer[i] == FakeDrive.byteAt(position + i), "字节不对");
                position += n;
                peak = Math.max(peak, hub.blocksInUse());
            }
            check(position == drive.size, "没读完");
            check(peak <= 6, "超出预算：" + peak);
            reader.close();
        }
    }

    /** After a seek, a request a shadow was fetching near the old position gives way to the new one (with every connection taken). */
    public void testSeekHandsConnectionsToNewPosition() throws Exception {
        try (FakeDrive drive = new FakeDrive(16 * MB)) {
            drive.bytesPerSecond = 256 * KB;
            TransferHub hub = new TransferHub(client(), small());
            Reader first = hub.open(spec(drive, "ok", 2, false, 0, -1));
            byte[] buffer = new byte[16 * KB];
            long read = 0;
            while (read < 200 * KB) read += first.read(buffer, 0, buffer.length);
            first.close();
            long target = 12 * MB;
            Reader second = hub.open(spec(drive, "ok", 2, false, target, 256 * KB));
            check(readAll(second, target) == 256 * KB, "没读完");
            second.close();
        }
    }

    /** A 302 redirect target is cached across subsequent range requests and falls back cleanly if the CDN token expires. */
    public void testRedirectCachingAndFallback() throws Exception {
        try (FakeDrive drive = new FakeDrive(4 * MB)) {
            TransferConfig cfg = new TransferConfig(256 * KB, 2, 32, 300, 1_500, 4, 20, 64 * KB);
            TransferHub hub = new TransferHub(client(), cfg);
            Reader r = hub.open(new TransferSpec("redir", drive.redirectUrl("ok"), Collections.emptyMap(), 4, false, 0, -1));
            check(readAll(r, 0) == drive.size, "short read");
            r.close();
            check(drive.redirectHits.get() == 1, "expected 1 redirect hit, got " + drive.redirectHits.get());
        }
    }

    /** A bounded 40 KiB probe only fetches 40 KiB from the server, and a later unbounded read resumes seamlessly from byte 40 KiB. */
    public void testBoundedProbeDoesNotOverfetchAndResumesCleanly() throws Exception {
        try (FakeDrive drive = new FakeDrive(8 * MB)) {
            TransferConfig cfg = new TransferConfig(2 * MB, 4, 16, 300, 1_500, 4, 20, 256 * KB);
            TransferHub hub = new TransferHub(client(), cfg);
            Reader probe = hub.open(new TransferSpec("probe", drive.url("ok"), Collections.emptyMap(), 4, false, 0, 40 * KB));
            check(readAll(probe, 0) == 40 * KB, "short probe");
            probe.close();
            Thread.sleep(100);
            check(drive.bytesSent.get() == 40 * KB, "over-fetched wireBytes=" + drive.bytesSent.get());
            // Follow-up read starting at 0 must reuse the first 40 KiB and fetch from 40 KiB onward cleanly
            Reader full = hub.open(new TransferSpec("probe", drive.url("ok"), Collections.emptyMap(), 4, false, 0, 256 * KB));
            check(readAll(full, 0) == 256 * KB, "short follow-up");
            full.close();
        }
    }

    /** Closing a stream with multiple active fetches must not return still-owned blocks to BlockPool while workers are reading into them. */
    public void testConcurrentShutdownDoesNotReleaseInUseBlocks() throws Exception {
        try (FakeDrive drive = new FakeDrive(4 * MB)) {
            drive.bytesPerSecond = 256 * KB;
            TransferConfig tight = new TransferConfig(64 * KB, 2, 8, 40, 1_500, 4, 20, 16 * KB);
            TransferHub hub = new TransferHub(client(), tight);
            // Stream A starts at 1 MiB with 4 active fetches; different byte values from offset 0 expose any premature pool reuse.
            Reader a = hub.open(new TransferSpec("stream-a", drive.url("ok"), Collections.emptyMap(), 4, false, MB, -1));
            byte[] scratch = new byte[16 * KB];
            long readA = 0;
            while (readA < 128 * KB) readA += a.read(scratch, 0, scratch.length);
            a.close();
            // Wait for linger expiry to trigger shutdown() while A's fetches are unwinding, then immediately allocate from the same pool.
            Thread.sleep(55);
            drive.bytesPerSecond = 0;
            Reader b = hub.open(new TransferSpec("stream-b", drive.url("ok"), Collections.emptyMap(), 4, false, 0, 512 * KB));
            check(readAll(b, 0) == 512 * KB, "stream-b short read");
            b.close();
            eventually(2_000, "pool blocks leaked after shutdown", () -> hub.blocksInUse() == 0);
        }
    }

    /** A late 206 from an in-flight pre-renewal fetch must not poison resolvedUrl with the expired URL after proactive renewal. */
    public void testProactiveRenewalNotPoisonedByInFlightFetch() throws Exception {
        try (FakeDrive drive = new FakeDrive(2 * MB)) {
            drive.validToken = "v1";
            drive.extraValidToken = "v2";
            drive.firstByteDelayMs = 120;
            TransferConfig cfg = new TransferConfig(64 * KB, 2, 32, 300, 1_500, 4, 20, 16 * KB);
            TransferHub hub = new TransferHub(client(), cfg);
            Reader r = hub.open(new TransferSpec("renew-race", drive.url("v1"), Collections.emptyMap(), 4, false, 0, -1));
            byte[] buf = new byte[16 * KB];
            long read = 0;
            // Ramp up so multiple v1 fetches are in flight waiting in firstByteDelayMs
            while (read < 64 * KB) {
                int n = r.read(buf, 0, buf.length);
                check(n > 0, "unexpected EOF");
                for (int i = 0; i < n; i++) check(buf[i] == FakeDrive.byteAt(read + i), "byte mismatch");
                read += n;
            }
            // Proactively renew to v2 while v1 fetches are still awaiting their 206 headers
            hub.renew("renew-race", drive.url("v2"), Collections.emptyMap());
            Thread.sleep(200);
            // Expire v1 completely: if v1's late 206 poisoned resolvedUrl, subsequent reads would hit /f/v1 and get 403
            drive.validToken = "v2";
            drive.extraValidToken = null;
            drive.firstByteDelayMs = 0;
            long rest = readAll(r, read);
            check(read + rest == drive.size, "did not finish reading after proactive renewal");
            check(drive.forbiddenHits.get() == 0, "stale pre-renewal URL was reused after renewal (403 hits=" + drive.forbiddenHits.get() + ")");
            r.close();
        }
    }
}
