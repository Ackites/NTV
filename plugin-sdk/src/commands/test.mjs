// `ntvp test`: runs the project's tests (test/**/*.test.{mjs,js,ts}) with the runtime's own test
// runner — `bun test` under Bun, `node --test` under Node. Tests use the node:test API, which both
// runners speak, and reach the plugin through the harness (src/harness.mjs), which builds it and
// runs it in the real sandbox.
//
// The project is checked first (types, manifest, lint): a test run on a plugin the app would
// refuse proves nothing.
import { spawn } from "node:child_process";
import { existsSync, readdirSync } from "node:fs";
import path from "node:path";
import { check } from "./check.mjs";
import { engine } from "../engine.mjs";
import { project } from "../project.mjs";
import { color, fail, log } from "../util.mjs";

/** Whether this process runs on Bun. */
export const onBun = Boolean(process.versions.bun);

/** The test files under `dir`, recursively. */
function testFiles(dir) {
  if (!existsSync(dir)) return [];
  const found = [];
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) found.push(...testFiles(full));
    else if (/\.test\.(mjs|js|ts|mts)$/.test(entry.name)) found.push(full);
  }
  return found.sort();
}

/** Runs a command, inheriting the terminal, and resolves to its exit code. */
function spawnInherit(command, args, cwd) {
  return new Promise((resolve, reject) => {
    const child = spawn(command, args, { cwd, stdio: "inherit" });
    child.on("error", reject);
    child.on("exit", (code) => resolve(code ?? 1));
  });
}

/** The options the command takes (src/cli.mjs parseArgs; the usage names every one). */
export const OPTIONS = { flags: ["noCheck"] };

/** `ntvp test [target] [--no-check]`. */
export async function cli(argv) {
  const { parseArgs } = await import("../cli.mjs");
  const { options, positional } = parseArgs(argv, OPTIONS);
  const { root } = project(positional[0]);
  const files = testFiles(path.join(root, "test"));
  if (files.length === 0) fail(`no tests in ${path.join(root, "test")} (files named *.test.mjs)`);

  if (!options.noCheck) await check({ target: positional[0] });
  // Resolved before the runner starts, so a cargo build's output does not interleave with the
  // test output
  engine();

  log.step(`${files.length} test file${files.length === 1 ? "" : "s"} ${color.dim(onBun ? "(bun test)" : "(node --test)")}`);
  const relative = files.map((f) => path.relative(root, f));
  const code = onBun
    ? await spawnInherit(process.execPath, ["test", ...relative.map((f) => "./" + f.replaceAll("\\", "/"))], root)
    : await spawnInherit(process.execPath, ["--test", ...relative], root);
  return code;
}
