package com.ntv.player.disc;

import com.ntv.player.Texts;

import java.io.IOException;

/** A file that can be read by position (over ranges on the network, a local file in tests), used to detect the format and parse the UDF. */
public interface Bytes {
    /** Reads `length` bytes from `position` into `buffer`, returning what was really read when the file ends first. */
    int read(long position, byte[] buffer, int offset, int length) throws IOException;

    /** The file length; -1 when unknown. */
    long length();

    /** Reads a stretch and fails when it comes up short (the UDF descriptors are all in the file, so a short read means an incomplete file). */
    default byte[] readFully(long position, int length) throws IOException {
        byte[] buffer = new byte[length];
        int n = read(position, buffer, 0, length);
        if (n < length) throw new DiscException(Texts.get("disc.incomplete", "position", position, "length", length));
        return buffer;
    }
}
