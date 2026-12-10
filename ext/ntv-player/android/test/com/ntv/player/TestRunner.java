package com.ntv.player;

import java.lang.reflect.InvocationTargetException;
import java.lang.reflect.Method;
import java.util.ArrayList;
import java.util.Arrays;
import java.util.List;

/** Minimal reflection test runner for desktop JVM tests (no JUnit dependency). */
public final class TestRunner {
    private TestRunner() {}

    public static void run(Class<?> suite, boolean timed, String... filter) throws Exception {
        int failed = 0;
        List<String> only = Arrays.asList(filter);
        List<Method> tests = new ArrayList<>();
        for (Method m : suite.getDeclaredMethods()) {
            if (m.getName().startsWith("test") && (only.isEmpty() || only.contains(m.getName()))) tests.add(m);
        }
        tests.sort((a, b) -> a.getName().compareTo(b.getName()));
        for (Method m : tests) {
            long began = System.nanoTime();
            try {
                m.invoke(suite.getDeclaredConstructor().newInstance());
                if (timed) System.out.printf("ok    %s (%d ms)%n", m.getName(), (System.nanoTime() - began) / 1_000_000);
                else System.out.printf("ok    %s%n", m.getName());
            } catch (InvocationTargetException e) {
                failed++;
                System.out.printf("FAIL  %s%n", m.getName());
                e.getCause().printStackTrace(System.out);
            }
        }
        System.out.printf("%d tests, %d failed%n", tests.size(), failed);
        System.exit(failed == 0 ? 0 : 1);
    }

    public static void check(boolean condition, String message) {
        if (!condition) throw new AssertionError(message);
    }
}
