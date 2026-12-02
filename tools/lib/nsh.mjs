// Where the nsh CLI keeps its runtimes and downloads, found the same way on every host.
import { existsSync, readdirSync, realpathSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { byVersion, output, which, windows } from "./run.mjs";

/**
 * The nsh CLI on the PATH: its path, its version and its distribution directory (the CLI lives in `<dist>/bin` and the runtimes in
 * `<dist>/runtime`, also when the CLI on the PATH is a symlink, as the install scripts make it).
 */
export function nsh() {
  const bin = which("nsh");
  if (!bin) throw new Error("nsh not found on the PATH: install it (docs/development.md)");
  const version = output(bin, ["--version"]).split(/\s+/)[1];
  if (!version) throw new Error("cannot read the nsh version");
  return { bin, version, dist: path.dirname(path.dirname(realpathSync(bin))) };
}

/** The directories nsh may keep its downloads in (the TypeScript compiler `nsh check` fetches): NSH_CACHE, else this host's cache places. */
export function cacheDirs() {
  const home = os.homedir();
  const dirs = [
    process.env.NSH_CACHE,
    windows && process.env.LOCALAPPDATA && path.join(process.env.LOCALAPPDATA, "nsh"),
    process.platform === "darwin" && path.join(home, "Library", "Caches", "nsh"),
    process.env.XDG_CACHE_HOME && path.join(process.env.XDG_CACHE_HOME, "nsh"),
    path.join(home, ".cache", "nsh"),
    path.join(home, ".nsh"),
  ];
  return [...new Set(dirs.filter((d) => d && existsSync(d)))];
}

/** The newest TypeScript compiler nsh downloaded (`typescript-<version>-<platform>/package/lib/tsc`), or null. */
export function typescriptCompiler() {
  const found = [];
  for (const dir of cacheDirs()) {
    for (const name of readdirSync(dir).filter((n) => n.startsWith("typescript-"))) {
      for (const file of ["tsc.exe", "tsc"]) {
        const tsc = path.join(dir, name, "package", "lib", file);
        if (existsSync(tsc)) found.push({ name, tsc });
      }
    }
  }
  found.sort((a, b) => byVersion(a.name, b.name));
  return found.at(-1)?.tsc ?? null;
}
