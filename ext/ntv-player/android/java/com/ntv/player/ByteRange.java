package com.ntv.player;

/**
 * One byte range of a {@code Range} request header, as the casting proxy serves it: {@code bytes=first-last}, {@code bytes=first-} (to the
 * end) or {@code bytes=-n} (the last n bytes, placed by the file's size: {@link #in}).
 *
 * <p>{@link #parse} gives null for a header the proxy does not serve (several ranges, another unit, a malformed or backwards range, the last
 * 0 bytes): the whole file then goes out with 200, which a server may always answer instead (RFC 9110 §14.2). Plain Java, tested on a
 * desktop JVM by test-disc.mjs.
 */
final class ByteRange {
    /** The first byte; -1 for the last {@link #suffix} bytes, not placed yet. */
    final long first;
    /** The last byte; -1 for the end of the file. */
    final long last;
    /** How many bytes at the end of the file it asks for ({@code bytes=-n}); 0 for a range from {@link #first}. */
    final long suffix;

    private ByteRange(long first, long last, long suffix) {
        this.first = first;
        this.last = last;
        this.suffix = suffix;
    }

    /** The range a {@code Range} header asks for; null for no header, or one the proxy does not serve. */
    static ByteRange parse(String header) {
        if (header == null || !header.regionMatches(true, 0, "bytes=", 0, 6)) return null;
        String spec = header.substring(6);
        int dash = spec.indexOf('-');
        if (dash < 0 || spec.indexOf(',') >= 0) return null;
        String from = spec.substring(0, dash).trim();
        String to = spec.substring(dash + 1).trim();
        if (from.isEmpty()) {
            long suffix = digits(to);
            return suffix > 0 ? new ByteRange(-1, -1, suffix) : null;
        }
        long first = digits(from);
        long last = to.isEmpty() ? -1 : digits(to);
        if (first < 0 || (!to.isEmpty() && last < first)) return null;
        return new ByteRange(first, last, 0);
    }

    /**
     * The range in a file of {@code total} bytes (-1 when unknown): the last {@link #suffix} bytes become the range from their first byte
     * (the whole file when it is shorter), null when they cannot be placed (the size unknown, an empty file); a range from a byte stays
     * as it is.
     */
    ByteRange in(long total) {
        if (suffix == 0) return this;
        if (total <= 0) return null;
        return new ByteRange(Math.max(0, total - suffix), total - 1, 0);
    }

    /** How many bytes from {@link #first}: -1 (Media3's {@code C.LENGTH_UNSET}) for all to the end. */
    long length() {
        return last < 0 ? -1 : last - first + 1;
    }

    /**
     * A number of digits only (Long.parseLong would also take a sign); -1 for anything else, an empty text included. At most 18 digits,
     * so a length computed from two of them cannot overflow; a larger number gives -1 as well.
     */
    private static long digits(String text) {
        if (text.isEmpty() || text.length() > 18) return -1;
        for (int i = 0; i < text.length(); i++) {
            char c = text.charAt(i);
            if (c < '0' || c > '9') return -1;
        }
        return Long.parseLong(text);
    }
}
