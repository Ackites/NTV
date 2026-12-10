// Builds signed Android release APKs (one per ABI) into build/ with SHA256SUMS and update.json.
// `build/` is emptied first and `.nsh/release/<abi>` staging is removed in finally (Rust caches stay).
// The keystore password reaches `nsh package` solely via NSH_KEYSTORE_PASSWORD and is never printed;
// every APK's release certificate (not debug) and patched classes.dex runtime are verified before finish.
//
// Usage: node tools/release-android.mjs [--abi arm64-v8a --abi x86_64] [--keystore <file>]
//                                       [--password-file <file>] [--alias <alias>] [--install [--serial <device>]]
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs";
import path from "node:path";
import { parseArgs } from "node:util";
import { buildGlue } from "../ext/ntv-player/android/build-glue.mjs";
import { ABIS, adb, apksigner } from "./lib/java.mjs";
import { nsh } from "./lib/nsh.mjs";
import { writeNotices } from "./licenses.mjs";
import { unzip } from "./lib/zip.mjs";
import { main, output, repo, run, windows } from "./lib/run.mjs";
import { patchedRuntime } from "./nsh-runtime.mjs";
import { writeManifest } from "./update-manifest.mjs";
import { checkLock } from "./rust-lock.mjs";

main(() => {
  const { values } = parseArgs({
    options: {
      abi: { type: "string", multiple: true, default: ABIS },
      keystore: { type: "string", default: path.join(repo, "keys", "ntv-release.p12") },
      "password-file": { type: "string", default: path.join(repo, "keys", "ntv-release.password") },
      alias: { type: "string", default: process.env.NTV_KEY_ALIAS || "ntv" },
      install: { type: "boolean", default: false },
      serial: { type: "string" },
    },
  });
  const unknown = values.abi.filter((a) => !ABIS.includes(a));
  if (unknown.length) throw new Error(`unknown ABI ${unknown.join(", ")} (one of ${ABIS.join(", ")})`);
  const keystore = path.resolve(values.keystore);
  if (!existsSync(keystore)) throw new Error(`${keystore} not found: keys/ is never committed, put the key back from its backup (docs/release.md)`);
  const password = process.env.NSH_KEYSTORE_PASSWORD || readPassword(values["password-file"]);

  const app = JSON.parse(readFileSync(path.join(repo, "nsh.json"), "utf8"));
  const cli = nsh();
  const env = { ...process.env, NSH_KEYSTORE_PASSWORD: password };
  // Default LLVM path on Windows for QuickJS's bindgen (other platforms locate libclang automatically)
  const llvm = windows && path.join(process.env.ProgramFiles ?? "C:/Program Files", "LLVM", "bin");
  if (!env.LIBCLANG_PATH && llvm && existsSync(llvm)) env.LIBCLANG_PATH = llvm;

  console.log(`${checkLock()} Rust dependencies at the versions of Cargo.lock`);
  buildGlue();
  console.log(`${writeNotices()} third-party components in the notices`);
  const runtime = patchedRuntime();
  env.NSH_RUNTIME = runtime;

  const build = path.join(repo, "build");
  const staging = path.join(repo, ".nsh", "release");
  rmSync(build, { recursive: true, force: true });
  rmSync(staging, { recursive: true, force: true });
  mkdirSync(build);
  const apks = [];
  try {
    for (const abi of values.abi) {
      const out = path.join(staging, abi);
      run(cli.bin, ["package", "--target", "android", "--abi", abi, "--out", out, "--keystore", keystore, "--key-alias", values.alias], { cwd: repo, env });
      const apk = path.join(build, `${app.name}-${app.version}-${abi}.apk`);
      renameSync(path.join(out, `${app.name}.apk`), apk);
      checkSigned(apk);
      checkRuntime(apk, runtime);
      apks.push(apk);
    }
  } finally {
    rmSync(staging, { recursive: true, force: true });
  }
  checkLock();
  const sums = apks.map((apk) => `${createHash("sha256").update(readFileSync(apk)).digest("hex")}  ${path.basename(apk)}`);
  writeFileSync(path.join(build, "SHA256SUMS"), `${sums.join("\n")}\n`);
  const manifest = writeManifest(build);
  console.log("release packages:");
  for (const apk of apks) console.log(`  ${path.relative(repo, apk)} (${(statSync(apk).size / 1024 / 1024).toFixed(1)} MB)`);
  console.log(`  build/update.json (${manifest.version}, build ${manifest.build}, ${Object.keys(manifest.apks).join(", ")})`);
  if (values.install) install(app, apks, values.abi, values.serial);
});

function readPassword(file) {
  if (!existsSync(file)) throw new Error(`set NSH_KEYSTORE_PASSWORD or put the password file at ${file} (docs/release.md)`);
  return readFileSync(file, "utf8").trim();
}

/** Verifies the APK signature is not the debug key and prints its certificate summary. */
function checkSigned(apk) {
  const certs = apksigner(["verify", "--print-certs", apk]);
  if (certs.includes("CN=Android Debug")) throw new Error(`${path.basename(apk)} is signed with the debug key`);
  for (const line of certs.split(/\r?\n/).filter((l) => /DN:|SHA-256/.test(l)).slice(0, 2)) console.log(`  ${line.trim()}`);
}

/** Verifies the APK carries the patched nsh runtime classes.dex byte for byte. */
function checkRuntime(apk, runtime) {
  const expected = readFileSync(path.join(runtime, "android", "release", "classes.dex"));
  const packed = unzip(apk).find((entry) => entry.name === "classes.dex");
  if (!packed || !packed.read().equals(expected)) {
    throw new Error(`${path.basename(apk)} does not carry the patched nsh runtime (tools/nsh-patches/): delete .nsh/rust-describe/android-release and build again`);
  }
  console.log("  the patched nsh runtime");
}

/** Installs the APK matching the device's preferred ABI. */
function install(app, apks, abis, serial) {
  const target = serial ? ["-s", serial] : [];
  const supported = output(adb(), [...target, "shell", "getprop", "ro.product.cpu.abilist"]).split(",");
  const abi = supported.find((a) => abis.includes(a));
  if (!abi) throw new Error(`no APK fits the device (it supports ${supported.join(", ")})`);
  const apk = apks.find((a) => a.endsWith(`-${abi}.apk`));
  try {
    run(adb(), [...target, "install", "-r", apk]);
  } catch (error) {
    throw new Error(`${error.message}; with a debug build installed run adb uninstall ${app.id} first`);
  }
  console.log(`installed ${path.relative(repo, apk)}`);
}
