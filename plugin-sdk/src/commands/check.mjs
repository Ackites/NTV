// `ntvp check`: everything that can be told about a plugin without running it.
//
//   1. types   — tsc --noEmit over the project (skipped for a single JS file without a tsconfig)
//   2. manifest — the declaration block, by the host's own rules (src/manifest.mjs)
//   3. lint    — the manifest against the code: @hosts coverage, @provides vs the exports (src/lint.mjs)
//   4. size    — the built bundle against the 512 KB the app accepts
//
// Errors fail the command; warnings are printed and do not. Building happens first, since the
// bundle is what the app runs and therefore what is linted.
import { execFile } from "node:child_process";
import { createRequire } from "node:module";
import { existsSync, mkdtempSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import { build } from "./build.mjs";
import { lint } from "../lint.mjs";
import { manifestLanguages, parseManifest } from "../manifest.mjs";
import { project } from "../project.mjs";
import { color, fail, log, sdkDir } from "../util.mjs";

const run = promisify(execFile);

/**
 * The TypeScript compiler of the SDK's dependencies, resolved the way Node resolves them rather
 * than guessed at a path: npm hoists dependencies to the top of the tree, so the SDK's own
 * node_modules/ often does not hold them (it does only inside this repository).
 */
function tsc() {
  const require = createRequire(path.join(sdkDir, "package.json"));
  try {
    // The package.json is always resolvable; the launcher sits beside it, as its bin names
    const pkg = require.resolve("typescript/package.json");
    const bin = path.join(path.dirname(pkg), "bin", "tsc");
    return existsSync(bin) ? bin : null;
  } catch {
    return null;
  }
}

/** Runs tsc over the project and returns its output, or null when there is nothing to type check. */
async function typeCheck(root) {
  const config = ["tsconfig.json", "jsconfig.json"].map((f) => path.join(root, f)).find((f) => existsSync(f));
  if (!config) return null;
  const bin = tsc();
  if (!bin) return { ok: false, output: "the TypeScript compiler is missing: reinstall the SDK's dependencies" };
  try {
    await run(process.execPath, [bin, "-p", config, "--noEmit"], { cwd: root, encoding: "utf8" });
    return { ok: true, output: "" };
  } catch (e) {
    return { ok: false, output: [e.stdout, e.stderr].filter(Boolean).join("\n").trim() };
  }
}

/**
 * Checks a plugin project.
 * @param {{ target?: string, strict?: boolean }} options `strict` makes warnings fail too
 * @returns {Promise<number>} the exit code
 */
export async function check({ target, strict = false } = {}) {
  const { root, entry } = project(target);
  let failed = false;
  let warned = false;

  const types = await typeCheck(root);
  if (types === null) log.info(color.dim("› types     skipped (no tsconfig.json)"));
  else if (types.ok) log.ok("types");
  else {
    log.error("types");
    console.error(types.output);
    failed = true;
  }

  // Building validates the manifest and gives the bundle the rest of the checks read
  // Into a temporary directory: checking leaves nothing behind (a single plugin file has no dist/)
  const outDir = mkdtempSync(path.join(os.tmpdir(), "ntvp-check-"));
  let built;
  try {
    built = await build({ entry, outDir, sourcemap: false, quiet: true });
  } finally {
    rmSync(outDir, { recursive: true, force: true });
  }
  log.ok(`manifest   ${color.dim(`${built.manifest.id} v${built.manifest.version}, api ${built.manifest.api}`)}`);

  // Each language its suffixed lines name must also parse and name items that exist
  const languages = manifestLanguages(built.code);
  for (const language of languages) parseManifest(built.code, language);
  if (languages.length > 0) log.ok(`languages  ${color.dim(languages.join(", "))}`);

  const findings = lint(built.manifest, built.code);
  for (const f of findings) {
    if (f.level === "error") {
      log.error(f.message);
      failed = true;
    } else {
      log.warn(f.message);
      warned = true;
    }
  }
  if (findings.length === 0) log.ok("lint");

  log.ok(`size       ${color.dim(`${(built.size / 1024).toFixed(1)} KB of the 512 KB limit`)}`);

  if (failed) fail("check failed");
  if (warned && strict) fail("check failed (warnings, --strict)");
  return 0;
}

/** The options the command takes (src/cli.mjs parseArgs; the usage names every one). */
export const OPTIONS = { flags: ["strict"] };

/** `ntvp check [target]`. */
export async function cli(argv) {
  const { parseArgs } = await import("../cli.mjs");
  const { options, positional } = parseArgs(argv, OPTIONS);
  return await check({ target: positional[0], strict: Boolean(options.strict) });
}
