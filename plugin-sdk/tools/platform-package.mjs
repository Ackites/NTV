// Makes the engine's platform packages: one npm package per platform, each carrying the
// `ntv-plugin` binary for it, the way esbuild and biome ship theirs.
//
//   node tools/platform-package.mjs <platform> <binary> [--out <dir>]   one platform's package
//   node tools/platform-package.mjs --dependencies                      add them to the SDK's package.json
//
// `os` and `cpu` in the package.json make npm install only the one matching the machine; the SDK
// lists them all as optionalDependencies, so the others are skipped without failing the install
// (and an unpublished platform does not break it either). The SDK finds the binary by resolving
// the package (plugin-sdk/src/engine.mjs `fromPackage`).
//
// The optionalDependencies are added only when publishing (--dependencies), never committed. The
// SDK's package-lock.json cannot hold them before they are published, and `npm ci` refuses a
// package.json that lists what its lock does not; and since each release pins the engine to the
// version being released, a committed list would always point at packages not published yet.
// esbuild publishes its platform packages the same way.
//
// The release workflow runs this once per platform, publishes each directory, then publishes the SDK.
import { chmodSync, copyFileSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { packageName } from "../src/engine.mjs";

const sdk = path.dirname(path.dirname(fileURLToPath(import.meta.url)));

/** The platforms a package is published for, and how npm names their os/cpu. */
export const TARGETS = {
  "linux-x64": { os: "linux", cpu: "x64" },
  "linux-arm64": { os: "linux", cpu: "arm64" },
  "darwin-arm64": { os: "darwin", cpu: "arm64" },
  "darwin-x64": { os: "darwin", cpu: "x64" },
  "win32-x64": { os: "win32", cpu: "x64" },
};

/**
 * Writes the platform package for `platform` into `outDir`, with `binary` copied in.
 * @returns {{ dir: string, name: string, version: string }}
 */
export function platformPackage(platform, binary, outDir) {
  const target = TARGETS[platform];
  if (!target) throw new Error(`unknown platform ${platform} (there are: ${Object.keys(TARGETS).join(", ")})`);
  const sdkPackage = JSON.parse(readFileSync(path.join(sdk, "package.json"), "utf8"));
  const name = packageName(platform);
  const exe = target.os === "win32" ? ".exe" : "";
  const dir = path.join(outDir, name);
  mkdirSync(path.join(dir, "bin"), { recursive: true });

  const manifest = {
    name,
    version: sdkPackage.version,
    description: `The NTV plugin engine for ${platform}: the sandbox ntv-plugin-sdk runs plugins in.`,
    license: sdkPackage.license,
    repository: sdkPackage.repository,
    homepage: sdkPackage.homepage,
    os: [target.os],
    cpu: [target.cpu],
    // Yarn's Plug'n'Play would otherwise keep the package zipped, and a binary cannot be run from
    // inside a zip: this has it unpacked to disk (as esbuild's platform packages do)
    preferUnplugged: true,
    // No bin: the SDK resolves the file itself rather than putting it on the PATH, and marks it
    // executable when needed (src/engine.mjs ensureExecutable)
    // The license copy Apache-2.0 asks distributions to carry
    files: ["bin", "LICENSE"],
    publishConfig: { access: "public" },
  };
  writeFileSync(path.join(dir, "package.json"), JSON.stringify(manifest, null, 2) + "\n");
  copyFileSync(path.join(sdk, "LICENSE"), path.join(dir, "LICENSE"));
  writeFileSync(
    path.join(dir, "README.md"),
    [
      `# ${name}`,
      "",
      `The NTV plugin engine (\`ntv-plugin\`) for ${platform}.`,
      "",
      "Not meant to be installed directly: [ntv-plugin-sdk](https://www.npmjs.com/package/ntv-plugin-sdk)",
      "lists every platform's package as an optional dependency, and npm installs the one that matches.",
      "",
      `Documentation: ${sdkPackage.homepage}`,
      "",
    ].join("\n"),
  );
  const into = path.join(dir, "bin", `ntv-plugin${exe}`);
  copyFileSync(binary, into);
  // Executable for everyone: npm keeps the mode of files in a package
  if (exe === "") chmodSync(into, 0o755);
  return { dir, name, version: manifest.version };
}

/** The SDK's optionalDependencies on every engine package, pinned to the SDK's own version. */
export function engineDependencies(version) {
  return Object.fromEntries(Object.keys(TARGETS).map((platform) => [packageName(platform), version]));
}

/** Adds the engine packages to the SDK's package.json as optionalDependencies, for publishing. */
export function addEngineDependencies(file = path.join(sdk, "package.json")) {
  const manifest = JSON.parse(readFileSync(file, "utf8"));
  manifest.optionalDependencies = engineDependencies(manifest.version);
  writeFileSync(file, JSON.stringify(manifest, null, 2) + "\n");
  return manifest.optionalDependencies;
}

if (process.argv[1] && import.meta.url.endsWith(path.basename(process.argv[1]))) {
  if (process.argv[2] === "--dependencies") {
    const added = addEngineDependencies();
    console.log(`optionalDependencies: ${Object.entries(added).map(([n, v]) => `${n}@${v}`).join(", ")}`);
    process.exit(0);
  }
  const args = process.argv.slice(2).filter((a) => a !== "--out");
  const [platform, binary, out = path.join(sdk, "packages")] = args;
  if (!platform || !binary) {
    console.error("Usage: node tools/platform-package.mjs <platform> <binary> [--out <dir>]");
    process.exit(2);
  }
  const { dir, name, version } = platformPackage(platform, binary, out);
  console.log(`${name}@${version} in ${dir}`);
}
