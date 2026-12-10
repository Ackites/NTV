// `ntvp check`: static verification without executing the plugin — types, manifest, lint, and size.
import { execFile } from "node:child_process";
import { createRequire } from "node:module";
import { existsSync } from "node:fs";
import path from "node:path";
import { promisify } from "node:util";
import { withBuiltPlugin } from "./build.mjs";
import { lint } from "../lint.mjs";
import { manifestLanguages, parseManifest } from "../manifest.mjs";
import { project } from "../project.mjs";
import { color, fail, log, sdkDir } from "../util.mjs";

const run = promisify(execFile);

/**
 * Resolves the TypeScript compiler from the SDK's dependencies via createRequire rather than a
 * fixed node_modules path: npm hoists dependencies to the top of the tree in installed projects.
 */
function tsc() {
  const require = createRequire(path.join(sdkDir, "package.json"));
  try {
    const bin = path.join(path.dirname(require.resolve("typescript/package.json")), "bin", "tsc");
    return existsSync(bin) ? bin : null;
  } catch {
    return null;
  }
}

/** Runs `tsc --noEmit` over the project, or returns null when no tsconfig/jsconfig exists. */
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
 * Checks a plugin project and returns the built bundle metadata on success; throws on failure.
 * @param {{ target?: string, strict?: boolean }} options `strict` treats warnings as failures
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

  // Build into a temporary directory so checking leaves no dist/ behind (single-file plugins have none)
  const built = await withBuiltPlugin("ntvp-check", { entry, sourcemap: false });
  log.ok(`manifest   ${color.dim(`${built.manifest.id} v${built.manifest.version}, api ${built.manifest.api}`)}`);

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
  return built;
}

/** The options the command takes (src/cli.mjs parseArgs; the usage names every one). */
export const OPTIONS = { flags: ["strict"] };

/** `ntvp check [target]`. */
export async function cli(argv) {
  const { parseArgs } = await import("../cli.mjs");
  const { options, positional } = parseArgs(argv, OPTIONS);
  await check({ target: positional[0], strict: Boolean(options.strict) });
  return 0;
}
