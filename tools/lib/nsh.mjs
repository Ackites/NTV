// Locates the nsh CLI, its distribution directory, and cached downloads (e.g. TypeScript).
import { existsSync, readdirSync, realpathSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { byVersion, output, which, windows } from "./run.mjs";

/** Resolves the `nsh` binary, version, and distribution root on PATH. */
export function nsh() {
  const bin = which("nsh");
  if (!bin) throw new Error("nsh not found on the PATH: install it (docs/development.md)");
  const version = output(bin, ["--version"]).split(/\s+/)[1];
  if (!version) throw new Error("cannot read the nsh version");
  return { bin, version, dist: path.dirname(path.dirname(realpathSync(bin))) };
}

/** Existing nsh cache directories for this host. */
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

/** Newest TypeScript compiler downloaded by nsh, or null. */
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
  return found.sort((a, b) => byVersion(a.name, b.name)).at(-1)?.tsc ?? null;
}
