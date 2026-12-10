// Small ZIP reader and deterministic ZIP writer (jar/aar) with no npm dependency.
// Entries are dated 1980-01-02 00:00 with no extra fields or OS attributes so outputs are byte-reproducible.
import { readFileSync } from "node:fs";
import { crc32, deflateRawSync, inflateRawSync } from "node:zlib";

const DOS_DATE = (1 << 5) | 2;
const DOS_TIME = 0;
const UTF8 = 0x0800;

/** Writes `{ name, data, deflate? }[]` into a deterministic ZIP Buffer (non-ZIP64, <4 GB). */
export function zip(entries) {
  const parts = [];
  const central = [];
  let offset = 0;
  for (const { name, data, deflate = false } of entries) {
    const nameBytes = Buffer.from(name, "utf8");
    const body = deflate ? deflateRawSync(data, { level: 9 }) : data;
    const local = Buffer.alloc(30);
    local.writeUInt32LE(0x04034b50, 0);
    local.writeUInt16LE(20, 4);
    local.writeUInt16LE(UTF8, 6);
    local.writeUInt16LE(deflate ? 8 : 0, 8);
    local.writeUInt16LE(DOS_TIME, 10);
    local.writeUInt16LE(DOS_DATE, 12);
    local.writeUInt32LE(crc32(data), 14);
    local.writeUInt32LE(body.length, 18);
    local.writeUInt32LE(data.length, 22);
    local.writeUInt16LE(nameBytes.length, 26);
    parts.push(local, nameBytes, body);

    // Bytes 4..28 of the local header are identical to bytes 6..30 of the central header
    const header = Buffer.alloc(46);
    header.writeUInt32LE(0x02014b50, 0);
    header.writeUInt16LE(20, 4);
    local.copy(header, 6, 4, 28);
    header.writeUInt32LE(offset, 42);
    central.push(header, nameBytes);
    offset += local.length + nameBytes.length + body.length;
  }
  const size = central.reduce((n, b) => n + b.length, 0);
  const end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50, 0);
  end.writeUInt16LE(entries.length, 8);
  end.writeUInt16LE(entries.length, 10);
  end.writeUInt32LE(size, 12);
  end.writeUInt32LE(offset, 16);
  return Buffer.concat([...parts, ...central, end]);
}

/** Reads entries of a ZIP path or Buffer as `{ name, read() }[]`. */
export function unzip(file) {
  const bytes = Buffer.isBuffer(file) ? file : readFileSync(file);
  const endAt = bytes.lastIndexOf(Buffer.from([0x50, 0x4b, 0x05, 0x06]));
  if (endAt < 0) throw new Error("not a ZIP archive");
  const count = bytes.readUInt16LE(endAt + 10);
  let at = bytes.readUInt32LE(endAt + 16);
  const entries = [];
  for (let i = 0; i < count; i++) {
    const method = bytes.readUInt16LE(at + 10);
    const compressed = bytes.readUInt32LE(at + 20);
    const nameLen = bytes.readUInt16LE(at + 28);
    const skip = nameLen + bytes.readUInt16LE(at + 30) + bytes.readUInt16LE(at + 32);
    const name = bytes.toString("utf8", at + 46, at + 46 + nameLen);
    const local = bytes.readUInt32LE(at + 42);
    entries.push({
      name,
      read() {
        const start = local + 30 + bytes.readUInt16LE(local + 26) + bytes.readUInt16LE(local + 28);
        const body = bytes.subarray(start, start + compressed);
        if (method === 0) return Buffer.from(body);
        if (method === 8) return inflateRawSync(body);
        throw new Error(`${name}: compression method ${method} is not supported`);
      },
    });
    at += 46 + skip;
  }
  return entries;
}
