package com.ntv.player;

import java.lang.reflect.Method;
import java.util.ArrayList;
import java.util.Collections;
import java.util.HashMap;
import java.util.List;
import java.util.Map;

/** Texts on a desktop JVM (plain Java, no Android): filling %{name}s from the texts handed over, and the stand-in without them. Run by test-disc.mjs. */
public final class TextsTest {
    public static void main(String[] args) throws Exception {
        int failed = 0;
        List<Method> tests = new ArrayList<>();
        for (Method m : TextsTest.class.getDeclaredMethods()) if (m.getName().startsWith("test")) tests.add(m);
        tests.sort((a, b) -> a.getName().compareTo(b.getName()));
        for (Method m : tests) {
            try {
                m.invoke(new TextsTest());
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

    /** Without texts the key, with its arguments, stands for the text. */
    public void testWithoutTextsTheKeyStandsIn() {
        Texts.use(Collections.emptyMap());
        check("disc.dvd".equals(Texts.get("disc.dvd")), Texts.get("disc.dvd"));
        String text = Texts.get("disc.incomplete", "position", 10, "length", 4);
        check("disc.incomplete(position=10, length=4)".equals(text), text);
    }

    /** With texts each %{name} is filled, a name without a value stays and a key the texts lack stands in. */
    public void testTextsFillTheirArguments() {
        Map<String, String> texts = new HashMap<>();
        texts.put("notice.casting_to", "Casting to %{device}");
        texts.put("disc.incomplete", "Cannot read %{length} bytes at %{position} %{unknown}");
        texts.put("notice.cut", "Broken %{name");
        Texts.use(texts);
        try {
            check("Casting to Living room".equals(Texts.get("notice.casting_to", "device", "Living room")), "one argument");
            String text = Texts.get("disc.incomplete", "position", 10, "length", 4);
            check("Cannot read 4 bytes at 10 %{unknown}".equals(text), text);
            check("Broken %{name".equals(Texts.get("notice.cut", "name", "x")), "an unclosed pattern stays");
            check("notice.missing".equals(Texts.get("notice.missing")), "a key the texts lack");
        } finally {
            Texts.use(Collections.emptyMap());
        }
    }
}
