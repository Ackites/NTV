package com.ntv.player.transfer;

import java.io.IOException;
import java.util.ArrayDeque;
import java.util.HashMap;
import java.util.LinkedHashMap;
import java.util.List;
import java.util.Map;
import java.util.Set;
import java.util.concurrent.ConcurrentHashMap;
import java.util.concurrent.CopyOnWriteArrayList;
import java.util.concurrent.ExecutorService;
import java.util.concurrent.Executors;
import java.util.concurrent.ScheduledExecutorService;
import java.util.concurrent.ThreadFactory;
import java.util.concurrent.TimeUnit;
import java.util.concurrent.atomic.AtomicInteger;
import okhttp3.HttpUrl;
import okhttp3.OkHttpClient;

/**
 * Concurrent range transfer: a big file is cut into blocks, several connections pull neighbouring ranges at once and the readers get them in order.
 * It exists for cloud drives that throttle per connection (measured on Quark: about 10 Mbps over one connection and about 300 Mbps over 4 connections pulling contiguous ranges), and playback, downloads and the casting relay share it.
 *
 * <ul>
 *   <li>The reads of one file ({@link TransferSpec#key}) share one {@link Stream}: each block is fetched once and anyone can read it;
 *   <li>the memory is accounted against a budget ({@link TransferConfig#capacityBlocks}) that all streams together stay within (off-heap buffers);
 *   <li>a server without range support (answering 200) is recorded ({@link #supports}) and the caller switches to plain reads;
 *   <li>an expired link notifies the {@link RenewListener} and after the app resolves a new URL it calls {@link #renew} so the readers carry on. Opening the same file
 *       with the old URL afterwards (the casting proxy or the downloader still holding it) switches to the latest ({@link #current}), so an expired URL never turns a renewed stream back.
 * </ul>
 *
 * It does not depend on Android, using only OkHttp and the JDK, so it can be tested on a desktop JVM (see android/test). The entry point in the app is
 * `com.ntv.player.Http`, which sets the budget from the device's memory and connects reads to Media3's data source.
 */
public final class TransferHub {
    /** The callback for an expired link needing a new URL (called on the hub's worker threads). */
    public interface RenewListener {
        void renewNeeded(String key);
    }

    final OkHttpClient client;
    final TransferConfig config;
    final BlockPool pool;

    private final ExecutorService workers;
    private final ScheduledExecutorService timer;
    private final Map<String, Stream> streams = new HashMap<>();
    /** The sites without range support (scheme + host + port). */
    private final Set<String> unsupported = ConcurrentHashMap.newKeySet();
    private final List<RenewListener> renewListeners = new CopyOnWriteArrayList<>();
    /** The renewed files: the latest URL and headers plus the old URLs replaced (the most recent {@link #MAX_RENEWED} files, dropping the least recently used). */
    private final Map<String, Renewed> renewed = new LinkedHashMap<String, Renewed>(16, 0.75f, true) {
        @Override
        protected boolean removeEldestEntry(Map.Entry<String, Renewed> eldest) {
            return size() > MAX_RENEWED;
        }
    };

    private static final int MAX_RENEWED = 32;
    /** This many replaced URLs are remembered per file. */
    private static final int MAX_STALE = 16;

    private static final class Renewed {
        String url;
        Map<String, String> headers;
        final ArrayDeque<String> stale = new ArrayDeque<>();

        void replace(String old) {
            if (old == null || old.equals(url) || stale.contains(old)) return;
            stale.addLast(old);
            if (stale.size() > MAX_STALE) stale.removeFirst();
        }
    }

    /**
     * @param client the client requests go through, which should use HTTP/1.1 only: HTTP/2 merges several requests into one connection, which would make concurrency pointless on a site throttling per connection
     */
    public TransferHub(OkHttpClient client, TransferConfig config) {
        this.client = client;
        this.config = config;
        this.pool = new BlockPool(config.blockSize, config.capacityBlocks);
        this.workers = Executors.newCachedThreadPool(daemon("ntv-transfer"));
        this.timer = Executors.newSingleThreadScheduledExecutor(daemon("ntv-transfer-timer"));
    }

    /**
     * Opens one read, returning once the first response (and with it the file length) has arrived.
     *
     * @throws TransferException a bad status code, or a server without range support ({@link TransferException#unsupported}, where plain reads are used instead)
     * @throws IOException network errors with the retries exhausted
     */
    public Reader open(TransferSpec requested) throws IOException {
        TransferSpec spec = current(requested);
        while (true) {
            Stream stream;
            synchronized (this) {
                stream = streams.get(spec.key);
                if (stream == null) {
                    stream = new Stream(this, spec);
                    streams.put(spec.key, stream);
                }
            }
            String before = stream.url();
            Reader reader = stream.attach(spec);
            // Opening the same file with a new URL is a renewal too, so later opens with its previous URLs switch to this one
            if (reader != null && before != null && !before.equals(spec.url)) superseded(spec, before);
            if (reader == null) {
                // The stream was just closed: it is removed and a new one built
                synchronized (this) {
                    if (streams.get(spec.key) == stream) streams.remove(spec.key);
                }
                continue;
            }
            try {
                reader.awaitOpen();
            } catch (IOException e) {
                reader.close();
                throw e;
            }
            return reader;
        }
    }

    /** The same file with a new URL (a renewal): the waiting readers carry on, and it is recorded so later opens with the old URL switch to it. */
    public void renew(String key, String url, Map<String, String> headers) {
        Map<String, String> copy = new HashMap<>(headers);
        Stream stream;
        synchronized (this) {
            stream = streams.get(key);
            Renewed r = renewed.get(key);
            if (r == null) {
                r = new Renewed();
                renewed.put(key, r);
            }
            r.replace(r.url);
            r.url = url;
            r.headers = copy;
            r.stale.remove(url);
        }
        if (stream != null) {
            String old = stream.renew(url, copy);
            synchronized (this) {
                Renewed r = renewed.get(key);
                if (r != null) r.replace(old);
            }
        }
    }

    private synchronized void superseded(TransferSpec spec, String old) {
        Renewed r = renewed.get(spec.key);
        if (r == null) {
            r = new Renewed();
            renewed.put(spec.key, r);
        }
        r.replace(r.url);
        r.url = spec.url;
        r.headers = new HashMap<>(spec.headers);
        r.replace(old);
        r.stale.remove(spec.url);
    }

    /** Opening with a URL a renewal replaced switches to the latest URL and headers while everything else stays (the new URL is news in itself). */
    private synchronized TransferSpec current(TransferSpec spec) {
        Renewed r = renewed.get(spec.key);
        if (r == null || r.url == null || !r.stale.contains(spec.url)) return spec;
        return new TransferSpec(spec.key, r.url, r.headers, spec.connections, spec.renewable, spec.position, spec.length);
    }

    /** Whether the site of this URL supports ranges (it is not recorded as unsupported). */
    public boolean supports(String url) {
        if (unsupported.isEmpty()) return true;
        String origin = originOf(url);
        return origin == null || !unsupported.contains(origin);
    }

    public void addRenewListener(RenewListener listener) {
        renewListeners.add(listener);
    }

    public void removeRenewListener(RenewListener listener) {
        renewListeners.remove(listener);
    }

    // ---------------------------------------------------------------- Used by the streams

    long now() {
        return System.nanoTime() / 1_000_000;
    }

    void execute(Runnable task) {
        workers.execute(task);
    }

    void scheduleLinger(Stream stream, long delayMs) {
        timer.schedule(stream::lingerCheck, Math.max(1, delayMs) + 20, TimeUnit.MILLISECONDS);
    }

    void removeStream(Stream stream) {
        boolean empty;
        synchronized (this) {
            if (streams.get(stream.key) == stream) streams.remove(stream.key);
            empty = streams.isEmpty();
        }
        if (empty) pool.trim();
    }

    void markUnsupported(String url) {
        String origin = originOf(url);
        if (origin != null) unsupported.add(origin);
    }

    void requestRenew(String key) {
        workers.execute(() -> {
            for (RenewListener l : renewListeners) l.renewNeeded(key);
        });
    }

    static String originOf(String url) {
        HttpUrl parsed = HttpUrl.parse(url);
        return parsed == null ? null : parsed.scheme() + "://" + parsed.host() + ":" + parsed.port();
    }

    private static ThreadFactory daemon(String name) {
        AtomicInteger count = new AtomicInteger();
        return r -> {
            Thread t = new Thread(r, name + "-" + count.incrementAndGet());
            t.setDaemon(true);
            return t;
        };
    }

    // ---------------------------------------------------------------- For tests

    /** The blocks in use. */
    int blocksInUse() {
        return pool.inUse();
    }

    /** The number of live streams. */
    synchronized int streamCount() {
        return streams.size();
    }

    /** The requests in flight for one stream (0 without that stream). */
    int fetchCount(String key) {
        Stream stream;
        synchronized (this) {
            stream = streams.get(key);
        }
        return stream == null ? 0 : stream.fetchCount();
    }
}
