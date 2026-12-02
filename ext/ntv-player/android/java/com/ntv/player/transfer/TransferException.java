package com.ntv.player.transfer;

import java.io.IOException;

/**
 * Why a transfer failed: an HTTP status code ({@link #status} above 0) or a server without range support ({@link #unsupported},
 * where the caller switches to plain single connection reads). Retries exhausted on a network error give a plain {@link IOException}.
 */
public final class TransferException extends IOException {
    /** The HTTP status code; 0 when a status code is not the cause. */
    public final int status;
    /** The server does not accept Range (it answers 200 or sends no Content-Range): this site cannot be fetched in concurrent ranges. */
    public final boolean unsupported;

    private TransferException(String message, int status, boolean unsupported) {
        super(message);
        this.status = status;
        this.unsupported = unsupported;
    }

    static TransferException status(int status) {
        return new TransferException("the server returned HTTP " + status, status, false);
    }

    static TransferException unsupported() {
        return new TransferException("the server does not support ranged reads", 0, true);
    }

    /** The status codes of an expired link: a renewable stream meeting one first waits for a new URL. */
    static boolean isExpiry(int status) {
        return status == 401 || status == 403 || status == 410;
    }

    /** The server is throttling or temporarily failing: retried after a backoff with one connection fewer. */
    static boolean isThrottle(int status) {
        return status == 429 || status >= 500;
    }
}
