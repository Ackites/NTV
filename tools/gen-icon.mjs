// Usage: node tools/gen-icon.mjs
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { deflateSync } from "node:zlib";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");
const SIZE = 432;
const DP = SIZE / 108;

const TRIANGLE = [
  [44.6, 36],
  [44.6, 72],
  [75.8, 54],
];
const CORNER = 3;


function primaryColor() {
  const theme = JSON.parse(readFileSync(join(ROOT, "theme.json"), "utf8"));
  const value = theme.cssVars.light.primary;
  const m = /^oklch\(\s*([\d.]+)\s+([\d.]+)\s+([\d.]+)\s*\)$/.exec(value);
  if (!m) throw new Error(`无法解析 primary：${value}`);
  return m.slice(1).map(Number);
}

function oklchToHex([L, C, H]) {
  const a = C * Math.cos((H * Math.PI) / 180);
  const b = C * Math.sin((H * Math.PI) / 180);
  const l = (L + 0.3963377774 * a + 0.2158037573 * b) ** 3;
  const m = (L - 0.1055613458 * a - 0.0638541728 * b) ** 3;
  const s = (L - 0.0894841775 * a - 1.291485548 * b) ** 3;
  const linear = [
    4.0767416621 * l - 3.3077115913 * m + 0.2309699292 * s,
    -1.2684380046 * l + 2.6097574011 * m - 0.3413193965 * s,
    -0.0041960863 * l - 0.7034186147 * m + 1.707614701 * s,
  ];
  const encode = (x) => {
    const v = Math.min(1, Math.max(0, x));
    const g = v <= 0.0031308 ? 12.92 * v : 1.055 * v ** (1 / 2.4) - 0.055;
    return Math.round(g * 255);
  };
  return "#" + linear.map((x) => encode(x).toString(16).padStart(2, "0")).join("");
}


const sub = (p, q) => [p[0] - q[0], p[1] - q[1]];
const dot = (p, q) => p[0] * q[0] + p[1] * q[1];
const clamp01 = (x) => Math.min(1, Math.max(0, x));

function sdTriangle(p, [p0, p1, p2]) {
  const edges = [sub(p1, p0), sub(p2, p1), sub(p0, p2)];
  const verts = [p0, p1, p2];
  const orient = Math.sign(edges[0][0] * edges[2][1] - edges[0][1] * edges[2][0]);
  let dist2 = Infinity;
  let side = Infinity;
  for (let i = 0; i < 3; i++) {
    const e = edges[i];
    const v = sub(p, verts[i]);
    const t = clamp01(dot(v, e) / dot(e, e));
    const pq = [v[0] - e[0] * t, v[1] - e[1] * t];
    dist2 = Math.min(dist2, dot(pq, pq));
    side = Math.min(side, orient * (v[0] * e[1] - v[1] * e[0]));
  }
  return -Math.sqrt(dist2) * Math.sign(side);
}

function coverage(x, y) {
  const p = [(x + 0.5) / DP, (y + 0.5) / DP];
  const d = (sdTriangle(p, TRIANGLE) - CORNER) * DP;
  return clamp01(0.5 - d);
}


const CRC_TABLE = Array.from({ length: 256 }, (_, n) => {
  let c = n;
  for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
  return c >>> 0;
});

function crc32(buf) {
  let c = 0xffffffff;
  for (const byte of buf) c = CRC_TABLE[(c ^ byte) & 0xff] ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
}

function chunk(type, data) {
  const head = Buffer.alloc(8);
  head.writeUInt32BE(data.length, 0);
  head.write(type, 4, "ascii");
  const crc = Buffer.alloc(4);
  crc.writeUInt32BE(crc32(Buffer.concat([head.subarray(4), data])), 0);
  return Buffer.concat([head, data, crc]);
}

function encodePng(rgba, size) {
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(size, 0);
  ihdr.writeUInt32BE(size, 4);
  ihdr.set([8, 6, 0, 0, 0], 8); // 8 位、RGBA、默认压缩/过滤/不隔行
  const raw = Buffer.alloc((size * 4 + 1) * size);
  for (let y = 0; y < size; y++) {
    raw[y * (size * 4 + 1)] = 0; // 过滤类型 None
    rgba.copy(raw, y * (size * 4 + 1) + 1, y * size * 4, (y + 1) * size * 4);
  }
  const signature = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
  return Buffer.concat([
    signature,
    chunk("IHDR", ihdr),
    chunk("IDAT", deflateSync(raw, { level: 9 })),
    chunk("IEND", Buffer.alloc(0)),
  ]);
}


const background = oklchToHex(primaryColor());
const [br, bg, bb] = [1, 3, 5].map((i) => parseInt(background.slice(i, i + 2), 16));

const foreground = Buffer.alloc(SIZE * SIZE * 4);
const preview = Buffer.alloc(SIZE * SIZE * 4);
const maskRadius = 36 * DP;
for (let y = 0; y < SIZE; y++) {
  for (let x = 0; x < SIZE; x++) {
    const i = (y * SIZE + x) * 4;
    const a = coverage(x, y);
    foreground.set([255, 255, 255, Math.round(a * 255)], i);
    const dx = x + 0.5 - SIZE / 2;
    const dy = y + 0.5 - SIZE / 2;
    const mask = clamp01(maskRadius - Math.hypot(dx, dy) + 0.5);
    const mix = (c) => Math.round(c * (1 - a) + 255 * a);
    preview.set([mix(br), mix(bg), mix(bb), Math.round(mask * 255)], i);
  }
}

mkdirSync(join(ROOT, "assets/icon"), { recursive: true });
writeFileSync(join(ROOT, "assets/icon/foreground.png"), encodePng(foreground, SIZE));
mkdirSync(join(ROOT, ".nsh"), { recursive: true });
writeFileSync(join(ROOT, ".nsh/icon-preview.png"), encodePng(preview, SIZE));
console.log(`assets/icon/foreground.png（${SIZE}×${SIZE}）`);
console.log(`background: ${background}`);
