// Packs audited Android `libmpv.so` binaries for arm64-v8a, armeabi-v7a and x86_64 into a deterministic NSH-compatible
// AAR (`ext/ntv-player/android/mpv/ntv-libmpv.aar`) and verifies license compliance, 16 KB page alignment, SONAME,
// DT_NEEDED isolation, and required C API symbols.
//
// Two packaging modes share the exact same AAR layout and binary audit:
//   1. `--from-dir <dir>` (used by `build.mjs` / `.github/workflows/mpv.yml`): reads `<dir>/<abi>/libmpv.so` built from source.
//   2. `--prebuilt [--cache <dir>]`: downloads pinned non-GPL `media-kit/libmpv-android-video-build` `full` JARs, checks
//      their SHA-256 digests, extracts only `lib/<abi>/libmpv.so` (omitting `libmediakitandroidhelper.so`), and audits them.
//   3. `--check`: validates the committed `ntv-libmpv.aar` (all ABIs present, metadata valid, ELF alignment & symbols pass).
//
// Usage:
//   node ext/ntv-player/android/mpv/pack-aar.mjs --prebuilt [--cache <dir>]
//   node ext/ntv-player/android/mpv/pack-aar.mjs --from-dir <dir> [--metadata <json-file>]
//   node ext/ntv-player/android/mpv/pack-aar.mjs --check
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";
import { ABIS, androidSdk, newest } from "../../../../tools/lib/java.mjs";
import { exe, isMain, main, output, repo } from "../../../../tools/lib/run.mjs";
import { unzip, zip } from "../../../../tools/lib/zip.mjs";
import { writeAar } from "../aar.mjs";

/** Directory containing this script (`ext/ntv-player/android/mpv`). */
export const MPV_DIR = path.dirname(fileURLToPath(import.meta.url));
/** Committed Android AAR consumed by `ext/ntv-player/Cargo.toml`. */
export const MPV_AAR = path.join(MPV_DIR, "ntv-libmpv.aar");
/** Embedded AAR entry recording the exact provenance and component versions for `tools/licenses.mjs`. */
export const METADATA_ENTRY = "META-INF/ntv-mpv-metadata.json";

/**
 * Audited non-GPL prebuilt release (`media-kit/libmpv-android-video-build` `full` flavor):
 * - Built with `-Dgpl=false` (mpv LGPL-2.1+) and `--disable-gpl --disable-nonfree --enable-version3` (FFmpeg LGPL-3.0+).
 * - Enables `--enable-decoders --enable-demuxers --enable-parsers` (TrueHD/MLP, DTS/DCA, AC-3/E-AC-3, RealVideo/RMVB,
 *   VC-1/WMV/ASF, ProRes, PGS/VobSub/DVB/ASS, AV1 via dav1d, DASH via libxml2, HTTPS via mbedTLS, MediaCodec hwdec).
 * - Built with `-Wl,-z,max-page-size=16384` (16 KB ELF LOAD alignment across all ABIs).
 * - Only `lib/<abi>/libmpv.so` is extracted; Flutter's `libmediakitandroidhelper.so` is discarded.
 */
export const PREBUILT = {
  repo: "media-kit/libmpv-android-video-build",
  tag: "v1.1.11",
  flavor: "full",
  baseUrl: "https://github.com/media-kit/libmpv-android-video-build/releases/download/v1.1.11",
  artifacts: {
    "arm64-v8a": {
      file: "full-arm64-v8a.jar",
      sha256: "cdb54c5cf24725623ca717bbbd6d991031d625a377460bd128f19c2dffe189bd",
    },
    "armeabi-v7a": {
      file: "full-armeabi-v7a.jar",
      sha256: "b658f2ff91169f8dad0e09e0240ebe200bb3df999da5712f8fab96ad11a4fbec",
    },
    x86_64: {
      file: "full-x86_64.jar",
      sha256: "848936cfd7333077f21759adaca4a9e1a5647891da2e42ab211c5bdc30f4535d",
    },
  },
  metadata: {
    origin: "prebuilt",
    sourceRepo: "https://github.com/media-kit/libmpv-android-video-build/tree/v1.1.11",
    tag: "v1.1.11",
    flavor: "full",
    mpvApiVersion: "2.2",
    components: {
      mpv: { version: "0.36.0-549-g78d43740f5", license: "LGPL-2.1-or-later" },
      ffmpeg: { version: "n6.0", license: "LGPL-3.0-or-later" },
      dav1d: { version: "1.2.0", license: "BSD-2-Clause" },
      libass: { version: "0.17.1", license: "ISC" },
      freetype: { version: "2.13.0", license: "FTL" },
      fribidi: { version: "1.0.12", license: "LGPL-2.1-or-later" },
      harfbuzz: { version: "7.2.0", license: "MIT" },
      libxml2: { version: "2.10.3", license: "MIT" },
      mbedtls: { version: "3.4.0", license: "Apache-2.0" },
    },
    features: {
      libplacebo: false,
      gpuNext: false,
      uchardet: false,
      iconv: false,
      vvc: false,
    },
  },
};

/** Android NDK system shared libraries permitted in `DT_NEEDED` of `libmpv.so`. */
const ALLOWED_SYSTEM_LIBS = new Set([
  "libm.so",
  "libandroid.so",
  "libOpenSLES.so",
  "libEGL.so",
  "libGLESv2.so",
  "libGLESv3.so",
  "libdl.so",
  "libc.so",
  "liblog.so",
  "libz.so",
  "libmediandk.so",
  "libaaudio.so",
]);

/** Core C symbols `ntv-player` requires from `libmpv.so`. */
const REQUIRED_SYMBOLS = [
  "mpv_client_api_version",
  "mpv_create",
  "mpv_initialize",
  "mpv_set_option_string",
  "mpv_set_property",
  "mpv_set_property_string",
  "mpv_get_property",
  "mpv_get_property_string",
  "mpv_observe_property",
  "mpv_command",
  "mpv_command_async",
  "mpv_wait_event",
  "mpv_wakeup",
  "mpv_stream_cb_add_ro",
  "mpv_terminate_destroy",
  "mpv_free",
  "mpv_free_node_contents",
  "av_jni_set_java_vm",
  "mpv_lavc_set_java_vm",
];

/** Reads the embedded metadata JSON from `aarPath` (or returns null if absent). */
export function readAarMetadata(aarPath = MPV_AAR) {
  if (!existsSync(aarPath)) return null;
  const entry = unzip(aarPath).find((e) => e.name === METADATA_ENTRY);
  return entry ? JSON.parse(entry.read().toString("utf8")) : null;
}

/**
 * Resolves NDK LLVM inspection binaries (`llvm-readelf`, `llvm-nm`, `llvm-strings`), or returns null when
 * no Android NDK is installed on the host.
 */
export function ndkLlvmTools() {
  let sdk;
  try {
    sdk = androidSdk();
  } catch {
    return null;
  }
  const hasPrebuilt = (dir) => existsSync(path.join(dir, "toolchains", "llvm", "prebuilt"));
  const ndk = process.env.ANDROID_NDK_HOME || newest(path.join(sdk, "ndk"), hasPrebuilt);
  if (!ndk || !hasPrebuilt(ndk)) return null;
  const prebuilt = path.join(ndk, "toolchains", "llvm", "prebuilt");
  const host = readdirSync(prebuilt).find((n) => /^(linux|darwin|windows)-/.test(n));
  if (!host) return null;
  const bin = path.join(prebuilt, host, "bin");
  const tools = {
    readelf: path.join(bin, exe("llvm-readelf")),
    nm: path.join(bin, exe("llvm-nm")),
    strings: path.join(bin, exe("llvm-strings")),
  };
  return Object.values(tools).every((p) => existsSync(p)) ? tools : null;
}

/**
 * Audits one `libmpv.so` binary on disk using NDK LLVM tools:
 * - Every `PT_LOAD` segment has 16 KB alignment (`>= 0x4000`).
 * - `SONAME` is `libmpv.so` and `DT_NEEDED` contains only Android NDK system libraries.
 * - Zero FFmpeg/mpv GPL license strings (`GPL version` without leading `L`).
 * - Every symbol in `REQUIRED_SYMBOLS` is dynamically exported (`T`).
 */
export function auditSharedLibrary(soPath, abi, tools = ndkLlvmTools()) {
  if (!tools) {
    console.warn(`warn: Android NDK LLVM tools not found; skipping ELF audit for ${abi}`);
    return null;
  }
  const phdrs = output(tools.readelf, ["-l", soPath], { maxBuffer: 8 * 1024 * 1024 });
  const loads = phdrs.split(/\r?\n/).filter((line) => /^\s*LOAD\s+/.test(line));
  if (!loads.length) throw new Error(`${abi}: no PT_LOAD segments found in ${soPath}`);
  for (const line of loads) {
    const alignHex = line.trim().split(/\s+/).at(-1);
    const align = Number.parseInt(alignHex ?? "", 16);
    if (!Number.isFinite(align) || align < 0x4000) {
      throw new Error(`${abi}: PT_LOAD alignment ${alignHex} < 0x4000 (16 KB page size requirement failed)`);
    }
  }

  const dyn = output(tools.readelf, ["-d", soPath], { maxBuffer: 8 * 1024 * 1024 });
  const soname = dyn.match(/\(SONAME\)\s+Library soname:\s+\[([^\]]+)\]/)?.[1];
  if (soname !== "libmpv.so") {
    throw new Error(`${abi}: unexpected SONAME "${soname ?? "none"}" (expected "libmpv.so")`);
  }
  const needed = [...dyn.matchAll(/\(NEEDED\)\s+Shared library:\s+\[([^\]]+)\]/g)].map((m) => m[1]);
  const unexpected = needed.filter((lib) => !ALLOWED_SYSTEM_LIBS.has(lib));
  if (unexpected.length) {
    throw new Error(`${abi}: disallowed DT_NEEDED libraries: ${unexpected.join(", ")}`);
  }

  const symsOut = output(tools.nm, ["-D", "--defined-only", soPath], { maxBuffer: 32 * 1024 * 1024 });
  const exported = new Set();
  for (const line of symsOut.split(/\r?\n/)) {
    const parts = line.trim().split(/\s+/);
    if (parts.length >= 3 && parts[1] === "T") exported.add(parts[2]);
  }
  const missingSyms = REQUIRED_SYMBOLS.filter((s) => !exported.has(s));
  if (missingSyms.length) {
    throw new Error(`${abi}: missing required exported symbols: ${missingSyms.join(", ")}`);
  }

  const allStrings = output(tools.strings, [soPath], { maxBuffer: 64 * 1024 * 1024 });
  // Match FFmpeg's `libav* license: GPL version ...` while allowing `LGPL version ...`.
  const gplHits = allStrings
    .split(/\r?\n/)
    .filter((s) => /license:\s*GPL\b/i.test(s) || /--enable-gpl\b/.test(s) || /-Dgpl=true\b/.test(s));
  if (gplHits.length) {
    throw new Error(`${abi}: GPL license marker detected in binary: ${gplHits[0]}`);
  }
  const licenses = [...new Set(allStrings.split(/\r?\n/).filter((s) => /^lib(?:av|sw)\w+ license:/i.test(s)))];
  return { abi, sizeBytes: readFileSync(soPath).length, loadSegments: loads.length, needed, licenses };
}

/** Packs `<fromDir>/<abi>/libmpv.so` (or explicit `abiBuffers`) into a deterministic NSH AAR. */
export function packAar({ abiBuffers, metadata, out = MPV_AAR, verify = true }) {
  const work = mkdtempSync(path.join(os.tmpdir(), "ntv-mpv-pack-"));
  try {
    const tools = verify ? ndkLlvmTools() : null;
    const extra = [
      {
        name: METADATA_ENTRY,
        data: Buffer.from(`${JSON.stringify(metadata, null, 2)}\n`, "utf8"),
      },
    ];
    const reports = [];
    for (const abi of ABIS) {
      const data = abiBuffers[abi];
      if (!data) throw new Error(`missing libmpv.so for required ABI ${abi}`);
      if (verify) {
        const tmpSo = path.join(work, `${abi}-libmpv.so`);
        writeFileSync(tmpSo, data);
        const r = auditSharedLibrary(tmpSo, abi, tools);
        if (r) reports.push(r);
      }
      extra.push({ name: `jni/${abi}/libmpv.so`, data });
    }
    const bytes = writeAar({
      out,
      manifest: path.join(MPV_DIR, "AndroidManifest.xml"),
      classes: zip([]),
      extra,
      deflate: true,
    });
    return { out, bytes, reports };
  } finally {
    rmSync(work, { recursive: true, force: true });
  }
}

/** Downloads one pinned `media-kit` JAR into `cacheDir` and verifies its SHA-256 checksum. */
async function fetchVerifiedJar(cacheDir, { file, sha256 }) {
  mkdirSync(cacheDir, { recursive: true });
  const dest = path.join(cacheDir, file);
  if (existsSync(dest)) {
    const existing = sha256Hex(readFileSync(dest));
    if (existing === sha256) return dest;
    rmSync(dest, { force: true });
  }
  const url = `${PREBUILT.baseUrl}/${file}`;
  console.log(`==> downloading ${file}`);
  const response = await fetch(url, { headers: { "User-Agent": "NTV-mpv-packager" } });
  if (!response.ok) throw new Error(`failed to download ${url}: HTTP ${response.status}`);
  const bytes = Buffer.from(await response.arrayBuffer());
  const actual = sha256Hex(bytes);
  if (actual !== sha256) {
    throw new Error(`SHA-256 mismatch for ${file}: expected ${sha256}, got ${actual}`);
  }
  writeFileSync(`${dest}.part`, bytes);
  renameSync(`${dest}.part`, dest);
  return dest;
}

/** Extracts `lib/<abi>/libmpv.so` from a downloaded `media-kit` JAR. */
function extractLibmpv(jarPath, abi) {
  const target = `lib/${abi}/libmpv.so`;
  const entry = unzip(jarPath).find((e) => e.name === target);
  if (!entry) throw new Error(`${path.basename(jarPath)} does not contain ${target}`);
  return entry.read();
}

function sha256Hex(buffer) {
  return createHash("sha256").update(buffer).digest("hex");
}

/** Audits the committed `ntv-libmpv.aar` on disk. */
function checkAar(aarPath = MPV_AAR) {
  if (!existsSync(aarPath)) {
    throw new Error(`${path.relative(repo, aarPath)} not found`);
  }
  const entries = unzip(aarPath);
  const byName = new Map(entries.map((e) => [e.name, e]));
  for (const required of ["AndroidManifest.xml", "R.txt", "classes.jar", METADATA_ENTRY]) {
    if (!byName.has(required)) throw new Error(`${path.basename(aarPath)} missing ${required}`);
  }
  const metadata = JSON.parse(byName.get(METADATA_ENTRY).read().toString("utf8"));
  const work = mkdtempSync(path.join(os.tmpdir(), "ntv-mpv-check-"));
  const tools = ndkLlvmTools();
  try {
    console.log(
      `checking ${path.relative(repo, aarPath)} (${(readFileSync(aarPath).length / 1024 / 1024).toFixed(2)} MB, origin=${metadata.origin}, mpv=${metadata.components?.mpv?.version}, ffmpeg=${metadata.components?.ffmpeg?.version})`,
    );
    for (const abi of ABIS) {
      const name = `jni/${abi}/libmpv.so`;
      const entry = byName.get(name);
      if (!entry) throw new Error(`${path.basename(aarPath)} missing ${name}`);
      const data = entry.read();
      const tmpSo = path.join(work, `${abi}-libmpv.so`);
      writeFileSync(tmpSo, data);
      const report = auditSharedLibrary(tmpSo, abi, tools);
      const mb = (data.length / 1024 / 1024).toFixed(2);
      if (report) {
        console.log(
          `  ${abi}: ${mb} MB | 16KB align OK (${report.loadSegments} LOAD) | NEEDED=[${report.needed.join(", ")}] | ${report.licenses[0] ?? "LGPL"}`,
        );
      } else {
        console.log(`  ${abi}: ${mb} MB (ELF audit skipped: no NDK)`);
      }
    }
  } finally {
    rmSync(work, { recursive: true, force: true });
  }
}

const runCli = async () => {
  const { values } = parseArgs({
    options: {
      prebuilt: { type: "boolean", default: false },
      check: { type: "boolean", default: false },
      "from-dir": { type: "string" },
      metadata: { type: "string" },
      cache: { type: "string", default: path.join(repo, ".nsh", "mpv-prebuilt") },
      out: { type: "string", default: MPV_AAR },
    },
  });

  if (values.check) {
    checkAar(values.out);
    return;
  }

  if (values.prebuilt) {
    const abiBuffers = {};
    for (const abi of ABIS) {
      const jar = await fetchVerifiedJar(values.cache, PREBUILT.artifacts[abi]);
      abiBuffers[abi] = extractLibmpv(jar, abi);
    }
    const { out, bytes, reports } = packAar({ abiBuffers, metadata: PREBUILT.metadata, out: values.out, verify: true });
    console.log(`packed ${path.relative(repo, out)} (${(bytes.length / 1024 / 1024).toFixed(2)} MB, prebuilt ${PREBUILT.repo}@${PREBUILT.tag} ${PREBUILT.flavor})`);
    for (const r of reports) {
      console.log(`  ${r.abi}: ${(r.sizeBytes / 1024 / 1024).toFixed(2)} MB | 16KB align OK | NEEDED=[${r.needed.join(", ")}]`);
    }
    return;
  }

  if (values["from-dir"]) {
    const dir = path.resolve(values["from-dir"]);
    const abiBuffers = {};
    for (const abi of ABIS) {
      const so = path.join(dir, abi, "libmpv.so");
      if (!existsSync(so)) throw new Error(`missing ${so}`);
      abiBuffers[abi] = readFileSync(so);
    }
    const metadata = values.metadata
      ? JSON.parse(readFileSync(path.resolve(values.metadata), "utf8"))
      : { origin: "self-build", components: {} };
    const { out, bytes, reports } = packAar({ abiBuffers, metadata, out: values.out, verify: true });
    console.log(`packed ${path.relative(repo, out)} (${(bytes.length / 1024 / 1024).toFixed(2)} MB, from ${dir})`);
    for (const r of reports) {
      console.log(`  ${r.abi}: ${(r.sizeBytes / 1024 / 1024).toFixed(2)} MB | 16KB align OK | NEEDED=[${r.needed.join(", ")}]`);
    }
    return;
  }

  throw new Error("specify one of --prebuilt, --from-dir <dir>, or --check");
};

if (isMain(import.meta.url)) main(runCli);
