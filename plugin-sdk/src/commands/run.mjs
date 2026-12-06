// `ntvp run` and `ntvp record`: one call of the plugin in the real sandbox (the engine), printing
// what the host normalized — exactly the data the app would get.
//
// `record` is the same run with the responses saved into a fixture directory, so the next runs (and
// the project's tests) need no network: `ntvp run ... --offline --fixtures fixtures/index.json`.
// The fixtures go to <project>/fixtures, or the directory `--into` names; a second recording adds to them.
import path from "node:path";
import { mkdtempSync } from "node:fs";
import os from "node:os";
import { build } from "./build.mjs";
import { call } from "../engine.mjs";
import { stackMapper } from "../stack.mjs";
import { project } from "../project.mjs";
import { color, fail, log } from "../util.mjs";

/** `ntvp run [target] <call> [args...]`, `ntvp record [target] <call> [args...]`. */
export async function cli(argv, command) {
  const { parseArgs, configOf } = await import("../cli.mjs");
  const { options, positional } = parseArgs(argv, {
    flags: ["offline", "raw", "quiet"],
    lists: ["config", "fixtures"],
  });
  // The target is the first positional only when it is not a call name (calls hold a dot, or are
  // "validate" / "manifest"), so both `ntvp run catalog.home` and `ntvp run ./p catalog.home` work
  const isCall = (a) => a !== undefined && (a.includes(".") || a === "validate" || a === "manifest");
  const target = isCall(positional[0]) ? undefined : positional.shift();
  const [name, ...args] = positional;
  if (!name) fail(`${command} needs a call, such as catalog.home or source.search`);

  const { root, entry } = project(target);
  const outDir = mkdtempSync(path.join(os.tmpdir(), "ntvp-run-"));
  const built = await build({ entry, outDir, sourcemap: true, quiet: true });

  const record = command === "record" ? path.resolve(options.into ?? path.join(root, "fixtures")) : undefined;
  const result = await call(built.file, name, args, {
    config: configOf(options.config),
    fixtures: (options.fixtures ?? []).map((f) => path.resolve(f)),
    offline: Boolean(options.offline),
    storage: options.storage ? path.resolve(options.storage) : undefined,
    raw: Boolean(options.raw),
    language: options.language,
    record,
  });

  // The sandbox names lines of the bundle: shown as the project's own files and lines
  const toSource = (built.map && stackMapper(built.map, root)) || ((t) => t);
  if (!options.quiet) process.stderr.write(toSource(result.log));
  if (!result.ok) {
    log.error(toSource(result.error));
    return 1;
  }
  console.log(JSON.stringify(result.value, null, 2));
  if (record) log.ok(`fixtures in ${color.dim(path.relative(process.cwd(), record))}`);
  return 0;
}
