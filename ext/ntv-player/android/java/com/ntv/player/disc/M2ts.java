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

    /**
     * Buffered M2TS → 188-byte TS converter: reads bulk 64 KiB chunks (340 source packets) from an upstream source and strips
     * the 4-byte {@code TP_extra_header} of every 192-byte packet in memory, avoiding packet-by-packet upstream reads and lock contention.
     */
    public static final class Stripper {
        /** 340 source packets = 65,280 bytes (just under 64 KiB, an exact multiple of 192 bytes). */
        public static final int RAW_BUFFER = 340 * SOURCE_PACKET;

        @FunctionalInterface
        public interface Source {
            /** Reads up to {@code length} raw M2TS bytes into {@code dst[offset..]}, returning -1 at end of input. */
            int read(byte[] dst, int offset, int length) throws java.io.IOException;
        }

        private final byte[] raw = new byte[RAW_BUFFER];
        private int rawPos;
        private int rawEnd;
        /** Byte offset within the current 192-byte source packet (0..191) corresponding to {@code raw[rawPos]}. */
        private int phase;

        /** Resets the buffer for a new seek position in raw M2TS bytes. */
        public void reset(long sourceOffset) {
            rawPos = 0;
            rawEnd = 0;
            phase = (int) (sourceOffset % SOURCE_PACKET);
        }

        /**
         * Reads up to {@code length} stripped 188-byte TS payload bytes into {@code dst[offset..]}, returning -1 at end of input.
         * Fills as much of {@code length} as the buffered chunk (or one upstream read) supplies without extra upstream calls.
         */
        public int read(Source source, byte[] dst, int offset, int length) throws java.io.IOException {
            if (length == 0) return 0;
            int written = 0;
            while (written == 0) {
                if (rawPos == rawEnd) {
                    int n = source.read(raw, 0, raw.length);
                    if (n <= 0) return -1;
                    rawPos = 0;
                    rawEnd = n;
                }
                while (rawPos < rawEnd && written < length) {
                    if (phase < HEADER) {
                        int skip = Math.min(HEADER - phase, rawEnd - rawPos);
                        rawPos += skip;
                        phase += skip;
                        if (phase < HEADER) break;
                    }
                    int availPacket = SOURCE_PACKET - phase;
                    int availRaw = rawEnd - rawPos;
                    int copy = Math.min(length - written, Math.min(availPacket, availRaw));
                    System.arraycopy(raw, rawPos, dst, offset + written, copy);
                    rawPos += copy;
                    written += copy;
                    phase += copy;
                    if (phase == SOURCE_PACKET) phase = 0;
                }
            }
            return written;
        }
    }
}
