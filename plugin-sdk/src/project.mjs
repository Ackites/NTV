// Where a plugin project's entry is. A project is a directory with src/index.ts (or .js) — what
// `ntvp new` makes — or a single plugin file given directly (the built-in plugins are such files).
import { existsSync, statSync } from "node:fs";
import path from "node:path";
import { fail } from "./util.mjs";

const ENTRIES = ["src/index.ts", "src/index.js", "index.ts", "index.js"];

/**
 * The project at `target` (a directory or a plugin file; the current directory by default).
 * @returns {{ root: string, entry: string, single: boolean }} `single` when a file was given
 */
export function project(target = ".") {
  const at = path.resolve(target);
  if (!existsSync(at)) fail(`${target} does not exist`);
  if (statSync(at).isFile()) return { root: path.dirname(at), entry: at, single: true };
  const entry = ENTRIES.map((e) => path.join(at, e)).find((e) => existsSync(e));
  if (!entry) fail(`${target} holds no plugin: expected one of ${ENTRIES.join(", ")} (or give a plugin file)`);
  return { root: at, entry, single: false };
}
