package com.ntv.player.transfer;

import java.util.Collections;
import java.util.HashMap;
import java.util.Map;

/** One read: which file (identity and URL), with which headers, over how many connections and how much from where. */
public final class TransferSpec {
    /**
     * The file's stable identity: a signed direct link differs every time while the identity stays (taken from the episode URL). Reads with one identity share a stream
     * (the blocks fetched and the requests in flight), and opening the same identity with a new URL is a renewal.
     */
    public final String key;
    /** The URL in use now (http / https). */
    public final String url;
    /** The headers every request carries (the User-Agent included). */
    public final Map<String, String> headers;
    /** How many connections at once (from 1). */
    public final int connections;
    /** Whether a new URL can be resolved when this one expires (401 / 403 / 410): a renewable one waits for the renewal while an unrenewable one errors at once. */
    public final boolean renewable;
    /** The byte to start reading at. */
    public final long position;
    /** How many bytes to read; -1 up to the end of the file. */
    public final long length;

    public TransferSpec(String key, String url, Map<String, String> headers, int connections, boolean renewable,
                        long position, long length) {
        this.key = key;
        this.url = url;
        this.headers = Collections.unmodifiableMap(new HashMap<>(headers));
        this.connections = Math.max(1, connections);
        this.renewable = renewable;
        this.position = Math.max(0, position);
        this.length = length < 0 ? -1 : length;
    }
}
