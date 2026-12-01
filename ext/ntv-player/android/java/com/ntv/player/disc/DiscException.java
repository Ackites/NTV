package com.ntv.player.disc;

import java.io.IOException;

/** Why a disc format (M2TS, Blu-ray ISO) cannot be read: the message is Chinese for the user (a DVD ISO, an encrypted disc, a damaged image and so on). */
public final class DiscException extends IOException {
    public DiscException(String message) {
        super(message);
    }

    /** Walks the cause chain for why the disc format cannot be read; null without one. The player's error event (reason) and the load retry (no retry) use it. */
    public static String reasonOf(Throwable error) {
        for (Throwable t = error; t != null; t = t.getCause()) {
            if (t instanceof DiscException) return t.getMessage();
        }
        return null;
    }
}
