// `ntvp test`: checks the project then runs `test/**/*.test.{mjs,js,ts,mts}` under `node --test` or `bun test`.
import { spawn } from "node:child_process";
import { existsSync, readdirSync, statSync } from "node:fs";
import path from "node:path";
import { check } from "./check.mjs";
import { engine } from "../engine.mjs";
import { project } from "../project.mjs";
import { color, fail, log } from "../util.mjs";

/** Whether this process runs on Bun. */
export const onBun = Boolean(process.versions.bun);

/** Runs a command inheriting stdio and resolves to its exit code. */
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
  const testDir = path.join(root, "test");
  const files = existsSync(testDir)
    ? readdirSync(testDir, { recursive: true })
        .filter((f) => /\.test\.(mjs|js|ts|mts)$/.test(f) && statSync(path.join(testDir, f)).isFile())
        .map((f) => path.join(testDir, f))
        .sort()
    : [];
  if (files.length === 0) fail(`no tests in ${testDir} (files named *.test.mjs)`);

  if (!options.noCheck) await check({ target: positional[0] });
  // Resolve engine before spawning test runner so any cargo build output does not interleave
  engine();

  log.step(`${files.length} test file${files.length === 1 ? "" : "s"} ${color.dim(onBun ? "(bun test)" : "(node --test)")}`);
  const relative = files.map((f) => path.relative(root, f));
  return spawnInherit(
    process.execPath,
    onBun ? ["test", ...relative.map((f) => "./" + f.replaceAll("\\", "/"))] : ["--test", ...relative],
    root,
  );
}
