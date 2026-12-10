// Creates per-platform npm packages carrying the `ntv-plugin` binary and wires them as
// optionalDependencies into the SDK's package.json at publish time.
// optionalDependencies are never committed: `package-lock.json` cannot hold unpublished packages
// (`npm ci` rejects them), and each release pins engine packages to the version being published.
//
//   node tools/platform-package.mjs <platform> <binary> [--out <dir>]
//   node tools/platform-package.mjs --dependencies
import { chmodSync, copyFileSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { PLATFORMS, packageName } from "../src/engine.mjs";

const sdk = path.dirname(path.dirname(fileURLToPath(import.meta.url)));

/** Supported platforms mapped to npm `os`/`cpu` metadata, derived directly from PLATFORMS. */
export const TARGETS = Object.fromEntries(
  PLATFORMS.map((platform) => {
    const [os, cpu] = platform.split("-");
    return [platform, { os, cpu }];
  }),
);

/**
 * Writes the platform package for `platform` into `outDir` with `binary` copied in.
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
    // Prevent Yarn Plug'n'Play from keeping the binary zipped (binaries cannot execute from a zip);
    // no `bin` entry because the SDK resolves the binary directly and repairs mode bits if needed
    preferUnplugged: true,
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
  if (exe === "") chmodSync(into, 0o755);
  return { dir, name, version: manifest.version };
}

/** Optional dependency map pinning every platform engine package to `version`. */
export function engineDependencies(version) {
  return Object.fromEntries(PLATFORMS.map((platform) => [packageName(platform), version]));
}

/** Adds platform engine packages to the SDK's package.json as optionalDependencies for publishing. */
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
  const [platform, binary, out = path.join(sdk, "packages")] = process.argv.slice(2).filter((a) => a !== "--out");
  if (!platform || !binary) {
    console.error("Usage: node tools/platform-package.mjs <platform> <binary> [--out <dir>]");
    process.exit(2);
  }
  const { dir, name, version } = platformPackage(platform, binary, out);
  console.log(`${name}@${version} in ${dir}`);
}
