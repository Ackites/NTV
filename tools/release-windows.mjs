// Builds the Windows x86_64 portable release archive (`build/NTV-<version>-windows-x86_64.zip`),
// bundles the audited LGPL `libmpv-2.dll` beside `<name>.exe`, generates `SHA256SUMS`, and writes
// the `nsh/updater` manifest (`latest.json`, optional `latest.json.sig`, and `notes.zh.md`).
//
// `build/` is emptied first and `.nsh/release/windows` staging is removed in finally (Rust caches stay).
// Release builds NEVER allow a GPL `libmpv-2.dll`: `auditWindowsLibmpv` runs strictly before packing.
// When `nsh.json` defines `updater.publicKey`, the updater signing key is read from `--updater-key`,
// `NSH_UPDATER_KEY` (secret contents, written to a temp file and removed on exit), or `keys/ntv-updater.secret`.
//
// Usage: node tools/release-windows.mjs [--mpv <dll-or-zip>] [--fetch-mpv] [--tag <vX.Y.Z>]
//                                       [--updater-key <secret-file>] [--out <dir>] [--skip-notices]
import { createHash } from "node:crypto";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import os from "node:os";
import path from "node:path";
import { parseArgs } from "node:util";
import { nsh } from "./lib/nsh.mjs";
import { main, repo, run, windows } from "./lib/run.mjs";
import { unzip, zip } from "./lib/zip.mjs";
import { writeNotices } from "./licenses.mjs";
import { auditWindowsLibmpv, readDllOrArchive } from "./mpv-windows/audit.mjs";
import { ensureWindowsLibmpv, WINDOWS_MPV_CACHE_DLL } from "./mpv-windows/fetch.mjs";
import { splitReleaseNotes } from "./release-notes.mjs";
import { checkLock } from "./rust-lock.mjs";

/** Recursively collects `{ name, data, deflate }` entries under `rootDir` prefixed by `prefix/`. */
function collectZipEntries(rootDir, prefix) {
  const entries = [];
  const walk = (dir, relPrefix) => {
    const names = readdirSync(dir).sort((a, b) => a.localeCompare(b, "en"));
    for (const name of names) {
      const full = path.join(dir, name);
      const rel = `${relPrefix}/${name}`;
      const st = statSync(full);
      if (st.isDirectory()) {
        walk(full, rel);
      } else if (st.isFile()) {
        entries.push({ name: rel, data: readFileSync(full), deflate: true });
      }
    }
  };
  walk(rootDir, prefix);
  return entries;
}

/** Verifies the portable zip layout expected by users and `nsh/updater`'s `Installation::stage`. */
function verifyPortableArchive(zipPath, appName, hasUpdater) {
  const entries = unzip(zipPath);
  const topLevels = new Set(entries.map((e) => e.name.split("/")[0]));
  if (topLevels.size !== 1 || !topLevels.has(appName)) {
    throw new Error(`${path.basename(zipPath)} must contain a single top-level directory "${appName}/" (found ${[...topLevels].join(", ")})`);
  }
  const names = new Set(entries.map((e) => e.name));
  const required = [`${appName}/${appName}.exe`, `${appName}/libmpv-2.dll`, `${appName}/nsh/app.json`];
  if (hasUpdater) required.push(`${appName}/nsh/assets/nsh-updater.json`);
  for (const item of required) {
    if (!names.has(item)) throw new Error(`${path.basename(zipPath)} is missing required entry ${item}`);
  }
  return entries.length;
}

/** Resolves the audited LGPL `libmpv-2.dll` buffer (strictly non-GPL; fails if missing). */
async function resolveReleaseLibmpv(values) {
  const explicit = values.mpv || process.env.NTV_LIBMPV_WINDOWS || null;
  if (explicit) {
    const { dll } = readDllOrArchive(path.resolve(explicit));
    const report = auditWindowsLibmpv(dll, { allowGpl: false });
    return { dll, report, source: explicit };
  }
  if (values["fetch-mpv"]) {
    const res = await ensureWindowsLibmpv({ allowGpl: false, syncDev: false });
    return { dll: readFileSync(res.dllPath), report: res.report, source: res.dllPath };
  }
  if (existsSync(WINDOWS_MPV_CACHE_DLL)) {
    const dll = readFileSync(WINDOWS_MPV_CACHE_DLL);
    const report = auditWindowsLibmpv(dll, { allowGpl: false });
    return { dll, report, source: WINDOWS_MPV_CACHE_DLL };
  }
  throw new Error(
    `Windows LGPL libmpv-2.dll not found (${path.relative(repo, WINDOWS_MPV_CACHE_DLL)}): ` +
      "run `node tools/mpv-windows/fetch.mjs`, pass `--mpv <dll-or-zip>`, or pass `--fetch-mpv`",
  );
}

/** Runs `nsh update-manifest` to write `latest.json`, optional `latest.json.sig`, and `notes.zh.md`. */
function writeDesktopUpdaterManifest({ cli, app, archivePath, buildDir, tag, updaterKeyPath, env }) {
  const githubRepo = app.updater?.github;
  if (!githubRepo && !app.updater?.url) return [];

  const tmp = mkdtempSync(path.join(os.tmpdir(), "ntv-updater-manifest-"));
  try {
    const args = ["update-manifest", "--entry", repo, "--out", buildDir];
    if (githubRepo) {
      const releaseTag = tag || `v${app.version}`;
      args.push("--base-url", `https://github.com/${githubRepo}/releases/download/${releaseTag}`);
    }

    const notes = splitReleaseNotes(app.version);
    const defaultNote = notes.en ?? notes.zh ?? null;
    if (defaultNote) {
      const enFile = path.join(tmp, "notes.en.md");
      writeFileSync(enFile, `${defaultNote}\n`, "utf8");
      args.push("--notes", enFile);
      if (notes.en && notes.zh) {
        const zhFile = path.join(tmp, "notes.zh.md");
        writeFileSync(zhFile, `${notes.zh}\n`, "utf8");
        args.push("--notes", `zh=${zhFile}`);
      }
    }

    if (app.updater?.publicKey) {
      let secretFile = null;
      if (process.env.NSH_UPDATER_KEY) {
        secretFile = path.join(tmp, "updater.secret");
        writeFileSync(secretFile, `${process.env.NSH_UPDATER_KEY.trim()}\n`, { mode: 0o600 });
      } else if (updaterKeyPath && existsSync(path.resolve(updaterKeyPath))) {
        secretFile = path.resolve(updaterKeyPath);
      } else {
        throw new Error(
          "nsh.json defines updater.publicKey, so latest.json must be signed: set NSH_UPDATER_KEY or pass --updater-key <secret-file> (docs/release.md)",
        );
      }
      args.push("--key", secretFile);
    }

    args.push(archivePath);
    run(cli.bin, args, { cwd: repo, env });

    const written = ["latest.json", "latest.json.sig", "notes.zh.md"].filter((f) => existsSync(path.join(buildDir, f)));
    if (app.updater?.publicKey && !written.includes("latest.json.sig")) {
      throw new Error("nsh update-manifest did not emit latest.json.sig");
    }
    return written;
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
}

main(async () => {
  if (!windows) {
    throw new Error("nsh package --target windows must run on Windows (run in CI on windows-latest or on a Windows host)");
  }
  const { values } = parseArgs({
    options: {
      mpv: { type: "string" },
      "fetch-mpv": { type: "boolean", default: false },
      tag: { type: "string" },
      "updater-key": { type: "string", default: path.join(repo, "keys", "ntv-updater.secret") },
      out: { type: "string", default: path.join(repo, "build") },
      "skip-notices": { type: "boolean", default: false },
    },
  });

  const app = JSON.parse(readFileSync(path.join(repo, "nsh.json"), "utf8"));
  if (!app.name || !app.version) throw new Error("nsh.json needs name and version");
  const cli = nsh();
  const env = { ...process.env };
  // Default LLVM path on Windows for QuickJS's bindgen when not already set
  const llvm = path.join(process.env.ProgramFiles ?? "C:/Program Files", "LLVM", "bin");
  if (!env.LIBCLANG_PATH && existsSync(llvm)) env.LIBCLANG_PATH = llvm;

  console.log(`${checkLock()} Rust dependencies at the versions of Cargo.lock`);
  const mpv = await resolveReleaseLibmpv(values);
  console.log(
    `verified LGPL libmpv-2.dll (${(mpv.report.sizeBytes / 1024 / 1024).toFixed(2)} MB, ${mpv.report.exportCount} exports from ${mpv.source})`,
  );

  if (!values["skip-notices"]) {
    console.log(`${writeNotices()} third-party components in the notices`);
  }

  const buildDir = path.resolve(values.out);
  const staging = path.join(repo, ".nsh", "release", "windows");
  rmSync(buildDir, { recursive: true, force: true });
  rmSync(staging, { recursive: true, force: true });
  mkdirSync(buildDir, { recursive: true });

  const archiveName = `${app.name}-${app.version}-windows-x86_64.zip`;
  const archivePath = path.join(buildDir, archiveName);
  try {
    run(cli.bin, ["package", "--target", "windows", "--out", staging], { cwd: repo, env });

    const packagedDir = path.join(staging, app.name);
    const exePath = path.join(packagedDir, `${app.name}.exe`);
    if (!existsSync(exePath)) {
      throw new Error(`nsh package --target windows did not produce ${path.relative(repo, exePath)}`);
    }

    // Place the audited LGPL libmpv-2.dll directly beside <name>.exe and re-zip deterministically.
    const bundledDll = path.join(packagedDir, "libmpv-2.dll");
    writeFileSync(bundledDll, mpv.dll);
    const entries = collectZipEntries(packagedDir, app.name);
    writeFileSync(archivePath, zip(entries));

    const entryCount = verifyPortableArchive(archivePath, app.name, Boolean(app.updater?.github || app.updater?.url));
    console.log(`packed ${archiveName} (${entryCount} files, libmpv-2.dll beside ${app.name}.exe)`);
  } finally {
    rmSync(staging, { recursive: true, force: true });
  }

  checkLock();

  const sha = createHash("sha256").update(readFileSync(archivePath)).digest("hex");
  writeFileSync(path.join(buildDir, "SHA256SUMS"), `${sha}  ${archiveName}\n`);

  const manifestFiles = writeDesktopUpdaterManifest({
    cli,
    app,
    archivePath,
    buildDir,
    tag: values.tag || process.env.TAG || null,
    updaterKeyPath: values["updater-key"],
    env,
  });

  console.log("windows release packages:");
  console.log(`  ${path.relative(repo, archivePath) || archivePath} (${(statSync(archivePath).size / 1024 / 1024).toFixed(1)} MB)`);
  console.log(`  ${path.relative(repo, path.join(buildDir, "SHA256SUMS")) || "SHA256SUMS"}`);
  for (const file of manifestFiles) {
    console.log(`  ${path.relative(repo, path.join(buildDir, file)) || file}`);
  }
});
