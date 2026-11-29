package com.ntv.player.disc;

/**
 * Blu-ray M2TS (BDAV MPEG-2 TS): every 192 byte source packet is a 4 byte TP_extra_header (an arrival timestamp) plus one standard 188 byte TS packet.
 * Media3's TS parser only understands 188 byte packets, so the headers are removed and standard TS presented:
 * byte p of the TS is byte {@code 4 + p % 188} of source packet {@code p / 188} of the M2TS.
 */
public final class M2ts {
    public static final int SOURCE_PACKET = 192;
    public static final int TS_PACKET = 188;
    public static final int HEADER = 4;
    private static final byte SYNC = 0x47;
    /** At least this many consecutive source packets are inspected to recognize an M2TS. */
    private static final int SNIFF_PACKETS = 8;

    private M2ts() {}

    /** Whether the head looks like an M2TS: the 5th byte of several consecutive source packets is the TS sync byte 0x47 (in ordinary TS the sync byte is at the start of every 188 bytes). */
    public static boolean looksLike(byte[] head, int length) {
        int packets = Math.min(SNIFF_PACKETS, length / SOURCE_PACKET);
        if (packets < 2) return false;
        for (int i = 0; i < packets; i++) {
            if (head[i * SOURCE_PACKET + HEADER] != SYNC) return false;
        }
        return true;
    }

    /** Whether this source packet's TS packet starts with the sync byte (an encrypted AACS stretch does not: it reads as garbage before decryption). */
    public static boolean startsWithSync(byte[] packet) {
        return packet.length >= HEADER + 1 && packet[HEADER] == SYNC;
    }

    /** A TS position → the M2TS position. */
    public static long sourceOffset(long tsPosition) {
        return tsPosition / TS_PACKET * SOURCE_PACKET + HEADER + tsPosition % TS_PACKET;
    }

    /** The M2TS length → the TS length after the headers are removed (an incomplete last source packet is dropped). */
    public static long tsLength(long sourceLength) {
        return sourceLength / SOURCE_PACKET * TS_PACKET;
    }
}
