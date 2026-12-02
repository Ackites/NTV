package com.ntv.player;

import java.util.Collections;
import java.util.Map;

/**
 * The texts the player's Java side shows (notifications, codec, channel and track names, the reasons of disc and decoder failures) in
 * the language the app shows. They live with the app's other texts in locales/: ntv-player hands its texts over in the app's language
 * whenever that changes ({@link NtvInit#texts}), which also keeps them for processes started without the app's UI (a download job).
 * Without them (the desktop tests, which run without the app) the key with its arguments stands for the text.
 *
 * <p>Plain Java on purpose: the disc and transfer code is tested on a desktop JVM without Android.
 */
public final class Texts {
    private static volatile Map<String, String> texts = Collections.emptyMap();

    private Texts() {}

    /** Uses {@code next} (each key with its text, %{name}s unfilled) from now on. */
    static void use(Map<String, String> next) {
        texts = next;
    }

    /** The text of {@code key} with each %{name} filled in: {@code nameValues} alternate a name and its value. */
    public static String get(String key, Object... nameValues) {
        String text = texts.get(key);
        if (text == null) return standIn(key, nameValues);
        StringBuilder out = new StringBuilder(text.length() + 16);
        int at = 0;
        while (true) {
            int start = text.indexOf("%{", at);
            int end = start < 0 ? -1 : text.indexOf('}', start);
            if (end < 0) break;
            out.append(text, at, start);
            String value = valueOf(text.substring(start + 2, end), nameValues);
            out.append(value != null ? value : text.substring(start, end + 1));
            at = end + 1;
        }
        return out.append(text, at, text.length()).toString();
    }

    /** The value given for {@code name}, or null. */
    private static String valueOf(String name, Object[] nameValues) {
        for (int i = 0; i + 1 < nameValues.length; i += 2) {
            if (name.equals(nameValues[i])) return String.valueOf(nameValues[i + 1]);
        }
        return null;
    }

    /** Without texts: {@code key} or {@code key(name=value, …)}. */
    private static String standIn(String key, Object[] nameValues) {
        if (nameValues.length < 2) return key;
        StringBuilder out = new StringBuilder(key).append('(');
        for (int i = 0; i + 1 < nameValues.length; i += 2) {
            if (i > 0) out.append(", ");
            out.append(nameValues[i]).append('=').append(nameValues[i + 1]);
        }
        return out.append(')').toString();
    }
}
