package com.ntv.player.disc;

import java.io.IOException;
import java.util.Arrays;
import java.util.LinkedHashMap;
import java.util.Map;

/**
 * Bounded LRU aligned-window cache (256 KiB windows, up to 2 MiB RAM) for disc metadata parsing.
 * Collapses dozens to hundreds of serial 2 KiB descriptor/ICB/directory/MPLS reads across HTTP/SMB
 * into a handful of bulk range reads without ever issuing a past-EOF request.
 */
final class SectorCache implements Bytes {
    private static final int WINDOW = 256 * 1024;
    private static final int MAX_WINDOWS = 8;

    private final Bytes inner;
    private final Map<Long, byte[]> pages = new LinkedHashMap<Long, byte[]>(16, 0.75f, true) {
        @Override
        protected boolean removeEldestEntry(Map.Entry<Long, byte[]> eldest) {
            return size() > MAX_WINDOWS;
        }
    };

    private SectorCache(Bytes inner) {
        this.inner = inner;
    }

    /** Wraps {@code bytes} in a sector cache unless it is already cached. */
    static Bytes wrap(Bytes bytes) {
        return bytes instanceof SectorCache ? bytes : new SectorCache(bytes);
    }

    @Override
    public int read(long position, byte[] buffer, int offset, int length) throws IOException {
        if (position < 0 || length <= 0) return 0;
        int total = 0;
        long pos = position;
        while (total < length) {
            long index = pos / WINDOW;
            byte[] page = pages.get(index);
            if (page == null) {
                page = fetch(index * WINDOW);
                pages.put(index, page);
            }
            int inPage = (int) (pos - index * WINDOW);
            if (inPage >= page.length) break;
            int copy = Math.min(length - total, page.length - inPage);
            System.arraycopy(page, inPage, buffer, offset + total, copy);
            pos += copy;
            total += copy;
            if (page.length < WINDOW) break;
        }
        return total;
    }

    private byte[] fetch(long start) throws IOException {
        long len = inner.length();
        int want = WINDOW;
        if (len >= 0) {
            if (start >= len) return new byte[0];
            want = (int) Math.min(WINDOW, len - start);
        }
        byte[] buf = new byte[want];
        // Bytes.read fills up to `want` or EOF in one call, so never issue a second past-EOF request.
        int n = inner.read(start, buf, 0, want);
        if (n <= 0) return new byte[0];
        return n == want ? buf : Arrays.copyOf(buf, n);
    }

    @Override
    public long length() {
        return inner.length();
    }
}
