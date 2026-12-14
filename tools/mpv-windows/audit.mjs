// Pure-Node PE32+ auditor for Windows x86_64 `libmpv-2.dll` (and its release archive
// `ntv-libmpv-windows-x86_64.zip`). Works identically on Linux CI and Windows dev machines
// without external tools (`llvm-readobj` / `dumpbin`).
//
// Verifies:
// - Valid PE32+ x86_64 DLL header.
// - Import table contains ONLY standard Windows system DLLs (zero MinGW runtime DLLs like
//   `libc++.dll`, `libunwind.dll`, `libwinpthread-1.dll`, `libgcc_s_seh-1.dll`, and zero
//   unbundled third-party DLLs like `libspirv-cross-c-shared.dll` or `avcodec-*.dll`).
// - Export table includes every C API symbol `ntv-player` requires from `libmpv-2.dll`.
// - Zero FFmpeg/mpv GPL license markers (`license: GPL`, `--enable-gpl`, `-Dgpl=true`).
//
// Usage:
//   node tools/mpv-windows/audit.mjs <path-to-libmpv-2.dll-or-zip> [--allow-gpl]
import { existsSync, readFileSync } from "node:fs";
import path from "node:path";
import { parseArgs } from "node:util";
import { isMain, main, repo } from "../lib/run.mjs";
import { unzip } from "../lib/zip.mjs";

const IMAGE_FILE_MACHINE_AMD64 = 0x8664;
const IMAGE_FILE_DLL = 0x2000;
const PE32_PLUS_MAGIC = 0x020b;

/** Standard Windows OS DLLs permitted in the import table of a self-contained `libmpv-2.dll`. */
const ALLOWED_SYSTEM_DLLS = new Set([
  "advapi32.dll",
  "avrt.dll",
  "bcrypt.dll",
  "bcryptprimitives.dll",
  "cfgmgr32.dll",
  "comctl32.dll",
  "comdlg32.dll",
  "crypt32.dll",
  "d2d1.dll",
  "d3d11.dll",
  "d3d9.dll",
  "d3dcompiler_47.dll",
  "dwmapi.dll",
  "dwrite.dll",
  "dxgi.dll",
  "dxva2.dll",
  "gdi32.dll",
  "imm32.dll",
  "iphlpapi.dll",
  "kernel32.dll",
  "kernelbase.dll",
  "ksuser.dll",
  "mfplat.dll",
  "msvcrt.dll",
  "ncrypt.dll",
  "ntdll.dll",
  "ole32.dll",
  "oleaut32.dll",
  "opengl32.dll",
  "powrprof.dll",
  "propsys.dll",
  "psapi.dll",
  "rpcrt4.dll",
  "secur32.dll",
  "setupapi.dll",
  "shcore.dll",
  "shell32.dll",
  "shlwapi.dll",
  "ucrtbase.dll",
  "user32.dll",
  "userenv.dll",
  "usp10.dll",
  "uxtheme.dll",
  "version.dll",
  "winmm.dll",
  "ws2_32.dll",
]);

/** Core C symbols `ntv-player` dynamically resolves from `libmpv-2.dll`. */
export const REQUIRED_SYMBOLS = [
  "mpv_client_api_version",
  "mpv_create",
  "mpv_initialize",
  "mpv_error_string",
  "mpv_request_log_messages",
  "mpv_set_option_string",
  "mpv_set_property",
  "mpv_set_property_async",
  "mpv_set_property_string",
  "mpv_get_property",
  "mpv_get_property_string",
  "mpv_observe_property",
  "mpv_command",
  "mpv_command_async",
  "mpv_command_string",
  "mpv_wait_event",
  "mpv_wakeup",
  "mpv_stream_cb_add_ro",
  "mpv_terminate_destroy",
  "mpv_free",
  "mpv_free_node_contents",
  "mpv_render_context_create",
  "mpv_render_context_render",
  "mpv_render_context_free",
];

function isAllowedSystemDll(name) {
  const lower = name.toLowerCase();
  return (
    ALLOWED_SYSTEM_DLLS.has(lower) ||
    lower.startsWith("api-ms-win-crt-") ||
    lower.startsWith("api-ms-win-core-") ||
    lower.startsWith("api-ms-win-shcore-") ||
    lower.startsWith("api-ms-win-security-")
  );
}

function readCString(buf, offset) {
  if (offset < 0 || offset >= buf.length) return "";
  let end = offset;
  while (end < buf.length && buf[end] !== 0) end++;
  return buf.subarray(offset, end).toString("ascii");
}

/**
 * Parses a PE32+ (x86_64) binary buffer and returns `{ machine, isDll, imports, exports }`.
 * Throws a descriptive error if the buffer is not a valid PE32+ image.
 */
export function parsePe64(buf) {
  if (buf.length < 0x40 || buf.readUInt16LE(0) !== 0x5a4d) {
    throw new Error("not a valid PE file (missing MZ header)");
  }
  const peOffset = buf.readUInt32LE(0x3c);
  if (peOffset + 24 > buf.length || buf.readUInt32LE(peOffset) !== 0x00004550) {
    throw new Error("not a valid PE file (missing PE signature)");
  }
  const coff = peOffset + 4;
  const machine = buf.readUInt16LE(coff);
  const sectionCount = buf.readUInt16LE(coff + 2);
  const optHeaderSize = buf.readUInt16LE(coff + 16);
  const characteristics = buf.readUInt16LE(coff + 18);
  const opt = coff + 20;
  if (opt + optHeaderSize > buf.length || optHeaderSize < 120) {
    throw new Error("truncated PE optional header");
  }
  const magic = buf.readUInt16LE(opt);
  if (magic !== PE32_PLUS_MAGIC) {
    throw new Error(`expected PE32+ (0x20b), got 0x${magic.toString(16)}`);
  }

  const numDataDirs = buf.readUInt32LE(opt + 108);
  const dataDirs = opt + 112;
  const sectionsOffset = opt + optHeaderSize;
  const sections = [];
  for (let i = 0; i < sectionCount; i++) {
    const s = sectionsOffset + i * 40;
    if (s + 40 > buf.length) throw new Error("truncated PE section table");
    sections.push({
      virtualSize: buf.readUInt32LE(s + 8),
      virtualAddress: buf.readUInt32LE(s + 12),
      rawSize: buf.readUInt32LE(s + 16),
      rawAddress: buf.readUInt32LE(s + 20),
    });
  }

  const rvaToOffset = (rva) => {
    if (rva === 0) return -1;
    for (const sec of sections) {
      const delta = rva - sec.virtualAddress;
      if (delta >= 0 && delta < sec.rawSize) {
        const off = sec.rawAddress + delta;
        return off < buf.length ? off : -1;
      }
    }
    return -1;
  };

  // Data Directory 0: Export Table
  const exports = [];
  if (numDataDirs > 0) {
    const exportRva = buf.readUInt32LE(dataDirs);
    const exportSize = buf.readUInt32LE(dataDirs + 4);
    if (exportRva && exportSize) {
      const off = rvaToOffset(exportRva);
      if (off >= 0 && off + 40 <= buf.length) {
        const numNames = buf.readUInt32LE(off + 24);
        const namesRva = buf.readUInt32LE(off + 32);
        const namesOff = rvaToOffset(namesRva);
        if (namesOff >= 0) {
          for (let i = 0; i < numNames; i++) {
            if (namesOff + i * 4 + 4 > buf.length) break;
            const nameRva = buf.readUInt32LE(namesOff + i * 4);
            const nameOff = rvaToOffset(nameRva);
            if (nameOff >= 0) exports.push(readCString(buf, nameOff));
          }
        }
      }
    }
  }

  // Data Directory 1: Import Table
  const imports = [];
  if (numDataDirs > 1) {
    const importRva = buf.readUInt32LE(dataDirs + 8);
    const importSize = buf.readUInt32LE(dataDirs + 12);
    if (importRva && importSize) {
      let off = rvaToOffset(importRva);
      while (off >= 0 && off + 20 <= buf.length) {
        const origFirstThunk = buf.readUInt32LE(off);
        const nameRva = buf.readUInt32LE(off + 12);
        const firstThunk = buf.readUInt32LE(off + 16);
        if (origFirstThunk === 0 && nameRva === 0 && firstThunk === 0) break;
        const nameOff = rvaToOffset(nameRva);
        if (nameOff >= 0) {
          const dll = readCString(buf, nameOff);
          if (dll) imports.push(dll);
        }
        off += 20;
      }
    }
  }

  // Data Directory 13: Delay-Load Import Table
  if (numDataDirs > 13) {
    const delayRva = buf.readUInt32LE(dataDirs + 13 * 8);
    const delaySize = buf.readUInt32LE(dataDirs + 13 * 8 + 4);
    if (delayRva && delaySize) {
      let off = rvaToOffset(delayRva);
      while (off >= 0 && off + 32 <= buf.length) {
        const attrs = buf.readUInt32LE(off);
        const nameRva = buf.readUInt32LE(off + 4);
        if (attrs === 0 && nameRva === 0) break;
        const nameOff = rvaToOffset(nameRva);
        if (nameOff >= 0) {
          const dll = readCString(buf, nameOff);
          if (dll) imports.push(dll);
        }
        off += 32;
      }
    }
  }

  return {
    machine,
    isDll: (characteristics & IMAGE_FILE_DLL) !== 0,
    imports: [...new Set(imports)].sort((a, b) => a.toLowerCase().localeCompare(b.toLowerCase())),
    exports,
  };
}

/** Extracts printable ASCII runs (length >= 8) matching license/config patterns from raw bytes. */
function scanLicenseStrings(buf) {
  const latin1 = buf.toString("latin1");
  const gplHits = [];
  const lgplLines = new Set();

  // Check FFmpeg's `libav* license: GPL ...` while permitting `LGPL ...`, plus build config flags.
  const gplPatterns = [
    /lib(?:av|sw)\w+\s+license:\s*GPL\b[^\0\r\n]*/gi,
    /--enable-gpl\b/gi,
    /-Dgpl=true\b/gi,
  ];
  for (const re of gplPatterns) {
    for (const m of latin1.matchAll(re)) gplHits.push(m[0]);
  }
  for (const m of latin1.matchAll(/lib(?:av|sw)\w+\s+license:\s*LGPL[^\0\r\n]*/gi)) {
    lgplLines.add(m[0]);
  }
  return { gplHits, licenses: [...lgplLines].sort() };
}

/**
 * Audits a `libmpv-2.dll` Buffer for x86_64 PE validity, system-only imports, required C API
 * exports, and strict non-GPL compliance.
 */
export function auditWindowsLibmpv(dllBuffer, { allowGpl = false } = {}) {
  const pe = parsePe64(dllBuffer);
  if (pe.machine !== IMAGE_FILE_MACHINE_AMD64) {
    throw new Error(`libmpv-2.dll is not x86_64 (machine=0x${pe.machine.toString(16)})`);
  }
  if (!pe.isDll) {
    throw new Error("libmpv-2.dll does not have IMAGE_FILE_DLL characteristic");
  }

  const disallowed = pe.imports.filter((dll) => !isAllowedSystemDll(dll));
  if (disallowed.length) {
    throw new Error(`libmpv-2.dll imports non-system DLLs: ${disallowed.join(", ")}`);
  }

  const exported = new Set(pe.exports);
  const missing = REQUIRED_SYMBOLS.filter((sym) => !exported.has(sym));
  if (missing.length) {
    throw new Error(`libmpv-2.dll is missing required exported symbols: ${missing.join(", ")}`);
  }

  const { gplHits, licenses } = scanLicenseStrings(dllBuffer);
  if (!allowGpl && gplHits.length) {
    throw new Error(`libmpv-2.dll contains GPL license marker: ${gplHits[0]}`);
  }

  return {
    sizeBytes: dllBuffer.length,
    imports: pe.imports,
    exportCount: pe.exports.length,
    licenses,
    gplHits,
  };
}

/** Reads `libmpv-2.dll` (and optional `ntv-mpv-metadata.json`) from a `.dll` file or `.zip` archive. */
export function readDllOrArchive(filePath) {
  if (!existsSync(filePath)) throw new Error(`${filePath} not found`);
  const raw = readFileSync(filePath);
  if (filePath.toLowerCase().endsWith(".zip")) {
    const entries = unzip(raw);
    const dllEntry = entries.find((e) => path.posix.basename(e.name).toLowerCase() === "libmpv-2.dll");
    if (!dllEntry) throw new Error(`${path.basename(filePath)} does not contain libmpv-2.dll`);
    const metaEntry = entries.find((e) => path.posix.basename(e.name) === "ntv-mpv-metadata.json");
    return {
      dll: dllEntry.read(),
      metadata: metaEntry ? JSON.parse(metaEntry.read().toString("utf8")) : null,
    };
  }
  return { dll: raw, metadata: null };
}

if (isMain(import.meta.url)) {
  main(() => {
    const { values, positionals } = parseArgs({
      allowPositionals: true,
      options: { "allow-gpl": { type: "boolean", default: false } },
    });
    const target = positionals[0];
    if (!target) throw new Error("usage: node tools/mpv-windows/audit.mjs <libmpv-2.dll | archive.zip> [--allow-gpl]");
    const resolved = path.resolve(target);
    const { dll, metadata } = readDllOrArchive(resolved);
    const report = auditWindowsLibmpv(dll, { allowGpl: values["allow-gpl"] });
    const mb = (report.sizeBytes / 1024 / 1024).toFixed(2);
    const metaLabel = metadata
      ? `, origin=${metadata.origin}, mpv=${metadata.components?.mpv?.version}, ffmpeg=${metadata.components?.ffmpeg?.version}`
      : "";
    console.log(`verified ${path.relative(repo, resolved) || resolved} (${mb} MB, ${report.exportCount} exports${metaLabel})`);
    console.log(`  imports (${report.imports.length}): ${report.imports.join(", ")}`);
    if (report.licenses.length) console.log(`  ${report.licenses[0]}`);
    if (values["allow-gpl"] && report.gplHits.length) {
      console.warn(`  warn: GPL build (${report.gplHits[0]}) — dev-only, never ship`);
    }
  });
}
