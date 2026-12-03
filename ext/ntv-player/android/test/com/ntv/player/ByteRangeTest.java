package com.ntv.player;

import java.lang.reflect.Method;
import java.util.ArrayList;
import java.util.List;

/** ByteRange on a desktop JVM: the Range headers the casting proxy serves, and those it answers with the whole file. Run by test-disc.mjs. */
public final class ByteRangeTest {
    public static void main(String[] args) throws Exception {
        int failed = 0;
        List<Method> tests = new ArrayList<>();
        for (Method m : ByteRangeTest.class.getDeclaredMethods()) if (m.getName().startsWith("test")) tests.add(m);
        tests.sort((a, b) -> a.getName().compareTo(b.getName()));
        for (Method m : tests) {
            try {
                m.invoke(new ByteRangeTest());
                System.out.printf("ok    %s%n", m.getName());
            } catch (java.lang.reflect.InvocationTargetException e) {
                failed++;
                System.out.printf("FAIL  %s%n", m.getName());
                e.getCause().printStackTrace(System.out);
            }
        }
        System.out.printf("%d tests, %d failed%n", tests.size(), failed);
        System.exit(failed == 0 ? 0 : 1);
    }

    private static void check(boolean condition, String message) {
        if (!condition) throw new AssertionError(message);
    }

    private static String show(ByteRange range) {
        return range == null ? "null" : "first " + range.first + ", last " + range.last + ", suffix " + range.suffix;
    }

    /** From a byte to the end, or between two bytes; the unit in any case and spaces around the numbers are read too. */
    public void testRangesFromAByte() {
        ByteRange open = ByteRange.parse("bytes=100-");
        check(open.first == 100 && open.length() == -1, show(open));
        ByteRange closed = ByteRange.parse("bytes=100-199");
        check(closed.first == 100 && closed.last == 199 && closed.length() == 100, show(closed));
        ByteRange one = ByteRange.parse("Bytes= 0 - 0 ");
        check(one != null && one.first == 0 && one.length() == 1, show(one));
        ByteRange large = ByteRange.parse("bytes=0-999999999999999999");
        check(large != null && large.length() == 1_000_000_000_000_000_000L, show(large));
        // Its place does not depend on the file's size
        check(closed.in(50) == closed, show(closed.in(50)));
    }

    /** The last n bytes are placed once the size is known: the whole file when it is shorter, nothing without a size or in an empty file. */
    public void testTheLastBytes() {
        ByteRange last = ByteRange.parse("bytes=-500");
        check(last != null && last.first == -1 && last.suffix == 500, show(last));
        ByteRange placed = last.in(2000);
        check(placed.first == 1500 && placed.last == 1999 && placed.length() == 500, show(placed));
        ByteRange whole = last.in(300);
        check(whole.first == 0 && whole.last == 299 && whole.length() == 300, show(whole));
        check(last.in(-1) == null, show(last.in(-1)));
        check(last.in(0) == null, show(last.in(0)));
    }

    /** A header the proxy does not serve gives no range, so the whole file goes out with 200. */
    public void testHeadersNotServedGiveNoRange() {
        String[] headers = {
            null, "", "bytes=", "bytes=-", "bytes=-0", "bytes=abc", "bytes=5-3", "bytes=0-1,5-6", "items=0-1",
            "bytes=+5-9", "bytes=-+5", "bytes=5--3", "bytes=0-99999999999999999999",
        };
        for (String header : headers) check(ByteRange.parse(header) == null, header + " gave " + show(ByteRange.parse(header)));
    }
}
