// Fetches (or imports) Windows x86_64 `libmpv-2.dll` into the gitignored `.nsh/mpv-windows/`
// directory, audits its PE imports/exports/LGPL compliance, and optionally syncs it beside built
// NSH Windows dev host executables so `nsh run` finds it automatically.
//
// Sources (in priority order):
//   1. `--file <path>`: local `libmpv-2.dll` or `ntv-libmpv-windows-x86_64.zip` archive.
//   2. `--url <url>`: explicit HTTPS URL to a `.zip` archive or raw `.dll` (`--sha256` optional).
//   3. Default: downloads `ntv-libmpv-windows-x86_64.zip` and `SHA256SUMS` from the repository's
//      rolling `mpv-windows` prerelease (`https://github.com/<repo>/releases/download/<tag>/`).
//
// Usage:
//   node tools/mpv-windows/fetch.mjs [--tag mpv-windows] [--repo Ackites/NTV]
//   node tools/mpv-windows/fetch.mjs --file <path-to-zip-or-dll> [--allow-gpl]
//   node tools/mpv-windows/fetch.mjs --url <https-url> [--sha256 <hex>]
//   node tools/mpv-windows/fetch.mjs --check
//   node tools/mpv-windows/fetch.mjs --no-sync-dev
import { createHash } from "node:crypto";
import { copyFileSync, existsSync, mkdirSync, readdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import path from "node:path";
import { parseArgs } from "node:util";
import { isMain, main, repo } from "../lib/run.mjs";
import { unzip } from "../lib/zip.mjs";
import { auditWindowsLibmpv, readDllOrArchive } from "./audit.mjs";
import { WINDOWS_MPV_ARCHIVE } from "./deps.mjs";

const DEFAULT_REPO = "Ackites/NTV";
const DEFAULT_TAG = "mpv-windows";

/** Canonical gitignored directory holding the fetched Windows `libmpv-2.dll` and its metadata. */
export const WINDOWS_MPV_CACHE_DIR = path.join(repo, ".nsh", "mpv-windows");
/** Canonical gitignored path to `libmpv-2.dll` used by dev runs and `tools/release-windows.mjs`. */
export const WINDOWS_MPV_CACHE_DLL = path.join(WINDOWS_MPV_CACHE_DIR, "libmpv-2.dll");
/** Metadata JSON written beside `libmpv-2.dll` when unpacked from an audited build archive. */
export const WINDOWS_MPV_CACHE_META = path.join(WINDOWS_MPV_CACHE_DIR, "ntv-mpv-metadata.json");

function sha256Hex(buffer) {
  return createHash("sha256").update(buffer).digest("hex");
}

function parseSha256Sums(text, filename) {
  for (const line of text.split(/\r?\n/)) {
    const match = /^\s*([0-9a-fA-F]{64})\s+\*?(.+?)\s*$/.exec(line);
    if (match && path.posix.basename(match[2]) === filename) return match[1].toLowerCase();
  }
  return null;
}

async function downloadBuffer(url) {
  const response = await fetch(url, { headers: { "User-Agent": "NTV-mpv-windows-fetch" } });
  if (!response.ok) throw new Error(`failed to download ${url}: HTTP ${response.status}`);
  return Buffer.from(await response.arrayBuffer());
}

/** Extracts `libmpv-2.dll` and optional `ntv-mpv-metadata.json` from a buffer (zip or raw PE). */
function unpackBuffer(bytes, label) {
  const isZip = bytes.length >= 4 && bytes[0] === 0x50 && bytes[1] === 0x4b && bytes[2] === 0x03 && bytes[3] === 0x04;
  if (!isZip) return { dll: bytes, metadata: null };
  const entries = unzip(bytes);
  const dllEntry = entries.find((e) => path.posix.basename(e.name).toLowerCase() === "libmpv-2.dll");
  if (!dllEntry) throw new Error(`${label} does not contain libmpv-2.dll`);
  const metaEntry = entries.find((e) => path.posix.basename(e.name) === "ntv-mpv-metadata.json");
  return {
    dll: dllEntry.read(),
    metadata: metaEntry ? JSON.parse(metaEntry.read().toString("utf8")) : null,
  };
}

/** Writes `dll` atomically into `.nsh/mpv-windows/libmpv-2.dll` (and metadata when present). */
function writeCache(dll, metadata) {
  mkdirSync(WINDOWS_MPV_CACHE_DIR, { recursive: true });
  const part = `${WINDOWS_MPV_CACHE_DLL}.part`;
  writeFileSync(part, dll);
  renameSync(part, WINDOWS_MPV_CACHE_DLL);
  if (metadata) {
    writeFileSync(WINDOWS_MPV_CACHE_META, `${JSON.stringify(metadata, null, 2)}\n`);
  }
}

/**
 * Copies `libmpv-2.dll` beside any already-built `nsh-app-*-windows-host.exe` in Cargo's target
 * directories (`CARGO_TARGET_DIR` and `target/`) so `nsh run` finds it in the executable directory.
 */
export function syncDevHosts(dllPath = WINDOWS_MPV_CACHE_DLL) {
  const targetRoots = [
    ...new Set([process.env.CARGO_TARGET_DIR, path.join(repo, "target"), path.join(repo, ".nsh", "rust", "target")].filter(Boolean)),
  ];
  const copied = [];
  for (const root of targetRoots) {
    for (const profile of ["debug", "release"]) {
      const dir = path.join(root, profile);
      if (!existsSync(dir)) continue;
      const hasHost = readdirSync(dir).some((name) => /^nsh-app-.*-windows-host\.exe$/i.test(name));
      if (!hasHost) continue;
      const dest = path.join(dir, "libmpv-2.dll");
      copyFileSync(dllPath, dest);
      copied.push(dest);
    }
  }
  return copied;
}

/**
 * Ensures an audited `libmpv-2.dll` is installed in `.nsh/mpv-windows/libmpv-2.dll` and returns
 * `{ dllPath, metadata, report }`.
 */
export async function ensureWindowsLibmpv({
  file = null,
  url = null,
  sha256 = null,
  githubRepo = DEFAULT_REPO,
  tag = DEFAULT_TAG,
  allowGpl = false,
  syncDev = true,
  force = false,
} = {}) {
  if (!file && !url && !force && existsSync(WINDOWS_MPV_CACHE_DLL)) {
    const dll = readFileSync(WINDOWS_MPV_CACHE_DLL);
    const report = auditWindowsLibmpv(dll, { allowGpl });
    const metadata = existsSync(WINDOWS_MPV_CACHE_META) ? JSON.parse(readFileSync(WINDOWS_MPV_CACHE_META, "utf8")) : null;
    const synced = syncDev ? syncDevHosts(WINDOWS_MPV_CACHE_DLL) : [];
    return { dllPath: WINDOWS_MPV_CACHE_DLL, metadata, report, synced, cached: true };
  }

  let dll;
  let metadata = null;
  if (file) {
    const resolved = path.resolve(file);
    ({ dll, metadata } = readDllOrArchive(resolved));
  } else {
    const archiveUrl = url ?? `https://github.com/${githubRepo}/releases/download/${tag}/${WINDOWS_MPV_ARCHIVE}`;
    let expectedHash = sha256 ? sha256.toLowerCase() : null;
    if (!url && !expectedHash) {
      const sumsUrl = `https://github.com/${githubRepo}/releases/download/${tag}/SHA256SUMS`;
      const sumsRes = await fetch(sumsUrl, { headers: { "User-Agent": "NTV-mpv-windows-fetch" } });
      if (!sumsRes.ok) {
        throw new Error(`failed to fetch checksum manifest ${sumsUrl}: HTTP ${sumsRes.status}`);
      }
      expectedHash = parseSha256Sums(await sumsRes.text(), WINDOWS_MPV_ARCHIVE);
      if (!expectedHash) {
        throw new Error(`${sumsUrl} does not contain a SHA-256 entry for ${WINDOWS_MPV_ARCHIVE}`);
      }
    }
    console.log(`==> downloading ${archiveUrl}`);
    const raw = await downloadBuffer(archiveUrl);
    if (expectedHash) {
      const actual = sha256Hex(raw);
      if (actual !== expectedHash) {
        throw new Error(`SHA-256 mismatch for ${archiveUrl}: expected ${expectedHash}, got ${actual}`);
      }
    }
    ({ dll, metadata } = unpackBuffer(raw, archiveUrl));
  }

  const report = auditWindowsLibmpv(dll, { allowGpl });
  writeCache(dll, metadata);
  const synced = syncDev ? syncDevHosts(WINDOWS_MPV_CACHE_DLL) : [];
  return { dllPath: WINDOWS_MPV_CACHE_DLL, metadata, report, synced, cached: false };
}

if (isMain(import.meta.url)) {
  main(async () => {
    const { values } = parseArgs({
      options: {
        file: { type: "string" },
        url: { type: "string" },
        sha256: { type: "string" },
        repo: { type: "string", default: DEFAULT_REPO },
        tag: { type: "string", default: DEFAULT_TAG },
        check: { type: "boolean", default: false },
        force: { type: "boolean", default: false },
        "allow-gpl": { type: "boolean", default: false },
        "no-sync-dev": { type: "boolean", default: false },
      },
    });

    if (values.check) {
      if (!existsSync(WINDOWS_MPV_CACHE_DLL)) {
        throw new Error(`${path.relative(repo, WINDOWS_MPV_CACHE_DLL)} not found: run node tools/mpv-windows/fetch.mjs`);
      }
      const report = auditWindowsLibmpv(readFileSync(WINDOWS_MPV_CACHE_DLL), { allowGpl: values["allow-gpl"] });
      console.log(
        `ok: ${path.relative(repo, WINDOWS_MPV_CACHE_DLL)} (${(report.sizeBytes / 1024 / 1024).toFixed(2)} MB, ${report.exportCount} exports)`,
      );
      return;
    }

    const result = await ensureWindowsLibmpv({
      file: values.file ?? null,
      url: values.url ?? null,
      sha256: values.sha256 ?? null,
      githubRepo: values.repo,
      tag: values.tag,
      allowGpl: values["allow-gpl"],
      syncDev: !values["no-sync-dev"],
      force: values.force,
    });
    const mb = (result.report.sizeBytes / 1024 / 1024).toFixed(2);
    console.log(
      `${result.cached ? "cached" : "installed"} ${path.relative(repo, result.dllPath)} (${mb} MB, ${result.report.exportCount} exports)`,
    );
    for (const dest of result.synced) {
      console.log(`  synced -> ${dest}`);
    }
    if (values["allow-gpl"] && result.report.gplHits.length) {
      console.warn(`warn: GPL build (${result.report.gplHits[0]}) — local dev only; never ship`);
    }
  });
}
