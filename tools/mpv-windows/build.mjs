// Cross-compiles NTV's self-built LGPL-2.1-or-later Windows x86_64 `libmpv-2.dll` on Linux
// using `llvm-mingw` (UCRT), audits the PE imports/exports/license markers, and packs a
// deterministic archive (`ntv-libmpv-windows-x86_64.zip`) + `SHA256SUMS`.
//
// Sources and toolchain are cached under `.nsh/mpv-windows/` so repeated runs skip downloads.
// Used by `.github/workflows/mpv-windows.yml` (runs on Ubuntu 24.04; on Windows use WSL or CI).
//
// Usage:
//   node tools/mpv-windows/build.mjs [--out <dir>] [--toolchain <llvm-mingw-dir>]
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";
import { isMain, main, repo, run, which, windows } from "../lib/run.mjs";
import { zip } from "../lib/zip.mjs";
import { auditWindowsLibmpv } from "./audit.mjs";
import { LIBICONV, LLVM_MINGW, WINDOWS_BUILD_DEPS, WINDOWS_MPV_ARCHIVE, windowsBuildMetadata } from "./deps.mjs";

const HERE = path.dirname(fileURLToPath(import.meta.url));

function sha256Hex(buffer) {
  return createHash("sha256").update(buffer).digest("hex");
}

/** Downloads and SHA-256-verifies llvm-mingw UCRT into `cacheDir`, returning its root directory. */
async function ensureToolchain(cacheDir, override) {
  if (override) {
    const dir = path.resolve(override);
    if (!existsSync(path.join(dir, "bin", "x86_64-w64-mingw32-clang"))) {
      throw new Error(`llvm-mingw toolchain not found in ${dir}`);
    }
    return dir;
  }
  const dest = path.join(cacheDir, `llvm-mingw-${LLVM_MINGW.version}`);
  if (existsSync(path.join(dest, "bin", "x86_64-w64-mingw32-clang"))) return dest;

  mkdirSync(cacheDir, { recursive: true });
  const archive = path.join(cacheDir, LLVM_MINGW.asset);
  if (!existsSync(archive) || sha256Hex(readFileSync(archive)) !== LLVM_MINGW.sha256) {
    console.log(`==> downloading ${LLVM_MINGW.asset}`);
    const response = await fetch(LLVM_MINGW.url, { headers: { "User-Agent": "NTV-mpv-windows-builder" } });
    if (!response.ok) throw new Error(`failed to download ${LLVM_MINGW.url}: HTTP ${response.status}`);
    const bytes = Buffer.from(await response.arrayBuffer());
    const actual = sha256Hex(bytes);
    if (actual !== LLVM_MINGW.sha256) {
      throw new Error(`SHA-256 mismatch for ${LLVM_MINGW.asset}: expected ${LLVM_MINGW.sha256}, got ${actual}`);
    }
    writeFileSync(`${archive}.part`, bytes);
    renameSync(`${archive}.part`, archive);
  }
  rmSync(dest, { recursive: true, force: true });
  mkdirSync(dest, { recursive: true });
  run("tar", ["-xJf", archive, "-C", dest, "--strip-components=1"]);
  return dest;
}

/** Clones a pinned tag or commit revision into `srcDir/<name>` when not already cached. */
function clonePinned(name, dep, srcDir) {
  const dest = path.join(srcDir, name);
  if (existsSync(dest)) return;
  if (dep.tag) {
    console.log(`==> cloning ${name} (${dep.tag})`);
    const args = ["-c", "core.autocrlf=false", "clone", "--quiet", "--depth", "1", "--branch", dep.tag];
    if (dep.submodules) args.push("--recurse-submodules", "--shallow-submodules");
    args.push(dep.repo, dest);
    run("git", args);
    return;
  }
  console.log(`==> cloning ${name} (${dep.rev.slice(0, 12)})`);
  mkdirSync(dest, { recursive: true });
  run("git", ["-C", dest, "init", "--quiet"]);
  run("git", ["-C", dest, "remote", "add", "origin", dep.repo]);
  run("git", ["-C", dest, "fetch", "--quiet", "--depth", "1", "origin", dep.rev]);
  run("git", ["-C", dest, "-c", "core.autocrlf=false", "checkout", "--quiet", "FETCH_HEAD"]);
}

/** Pinned SHA-256 of GNU libiconv 1.18 tarball (verified against mirrors.kernel.org). */
const LIBICONV_SHA256 = "3b08f5f4f9b4eb82f151a7040bfd6fe6c6fb922efe4b1659c66ea933276965e8";

/** Downloads, SHA-256-verifies, and unpacks GNU libiconv tarball into `srcDir/libiconv`. */
async function fetchLibiconv(srcDir) {
  const dest = path.join(srcDir, "libiconv");
  if (existsSync(dest)) return;
  console.log(`==> downloading libiconv ${LIBICONV.version}`);
  const tarball = path.join(srcDir, `libiconv-${LIBICONV.version}.tar.gz`);
  const urls = [
    `https://mirrors.kernel.org/gnu/libiconv/libiconv-${LIBICONV.version}.tar.gz`,
    `https://ftpmirror.gnu.org/libiconv/libiconv-${LIBICONV.version}.tar.gz`,
    LIBICONV.url,
  ];
  let bytes = null;
  let lastError = null;
  for (const url of urls) {
    try {
      const response = await fetch(url, { headers: { "User-Agent": "NTV-mpv-windows-builder" } });
      if (!response.ok) throw new Error(`HTTP ${response.status}`);
      const candidate = Buffer.from(await response.arrayBuffer());
      const actual = sha256Hex(candidate);
      if (actual !== LIBICONV_SHA256) {
        throw new Error(`SHA-256 mismatch: expected ${LIBICONV_SHA256}, got ${actual}`);
      }
      bytes = candidate;
      break;
    } catch (e) {
      lastError = `${url}: ${e instanceof Error ? e.message : String(e)}`;
      console.warn(`  mirror failed (${lastError})`);
    }
  }
  if (!bytes) throw new Error(`failed to download libiconv ${LIBICONV.version}: ${lastError}`);
  writeFileSync(tarball, bytes);
  mkdirSync(dest, { recursive: true });
  run("tar", ["-xzf", tarball, "-C", dest, "--strip-components=1"]);
  rmSync(tarball, { force: true });
}

function hostTools() {
  const cmake = which("cmake");
  const ninja = which("ninja");
  if (!cmake || !ninja) throw new Error("cmake and ninja are required on PATH");
  for (const tool of ["bash", "meson", "pkg-config", "make", "nasm", "autoconf", "automake", "libtoolize", "tar", "xz"]) {
    if (!which(tool)) throw new Error(`missing required Linux build tool: ${tool}`);
  }
  return { cmake, ninja };
}

const buildWindowsMpv = async () => {
  if (windows) {
    throw new Error(
      "Cross-compiling libmpv-2.dll from source requires Linux (ubuntu-24.04 / WSL / `.github/workflows/mpv-windows.yml`). " +
        "On Windows, fetch the built DLL with `node tools/mpv-windows/fetch.mjs`.",
    );
  }
  const { values } = parseArgs({
    options: {
      out: { type: "string", default: path.join(repo, ".nsh", "mpv-windows", "out") },
      toolchain: { type: "string" },
    },
  });
  const tools = hostTools();

  const cache = path.join(repo, ".nsh", "mpv-windows");
  const srcDir = path.join(cache, "src");
  const workDir = path.join(cache, "work");
  const outDir = path.resolve(values.out);
  mkdirSync(srcDir, { recursive: true });
  rmSync(outDir, { recursive: true, force: true });
  mkdirSync(outDir, { recursive: true });

  const toolchainDir = await ensureToolchain(path.join(cache, "toolchain"), values.toolchain);
  for (const [name, dep] of Object.entries(WINDOWS_BUILD_DEPS)) {
    clonePinned(name, dep, srcDir);
  }
  await fetchLibiconv(srcDir);

  run("bash", [
    path.join(HERE, "build-mpv.sh"),
    workDir,
    srcDir,
    outDir,
    toolchainDir,
    tools.cmake,
    tools.ninja,
  ]);

  const dllPath = path.join(outDir, "libmpv-2.dll");
  const dllBytes = readFileSync(dllPath);
  const report = auditWindowsLibmpv(dllBytes);
  const metadata = {
    ...windowsBuildMetadata(),
    sha256: sha256Hex(dllBytes),
    sizeBytes: dllBytes.length,
    imports: report.imports,
  };
  const metaJson = `${JSON.stringify(metadata, null, 2)}\n`;
  writeFileSync(path.join(outDir, "ntv-mpv-metadata.json"), metaJson);

  const archiveBytes = zip([
    { name: "libmpv-2.dll", data: dllBytes, deflate: true },
    { name: "ntv-mpv-metadata.json", data: Buffer.from(metaJson, "utf8"), deflate: true },
  ]);
  const archivePath = path.join(outDir, WINDOWS_MPV_ARCHIVE);
  writeFileSync(archivePath, archiveBytes);
  writeFileSync(path.join(outDir, "SHA256SUMS"), `${sha256Hex(archiveBytes)}  ${WINDOWS_MPV_ARCHIVE}\n`);

  console.log(
    `built ${path.relative(repo, archivePath) || archivePath} (${(archiveBytes.length / 1024 / 1024).toFixed(2)} MB zip, ${(dllBytes.length / 1024 / 1024).toFixed(2)} MB DLL, ${report.exportCount} exports)`,
  );
  console.log(`  imports (${report.imports.length}): ${report.imports.join(", ")}`);
  if (report.licenses.length) console.log(`  ${report.licenses[0]}`);
  const produced = readdirSync(outDir).sort().join(", ");
  console.log(`  output files: ${produced}`);
};

if (isMain(import.meta.url)) main(buildWindowsMpv);
