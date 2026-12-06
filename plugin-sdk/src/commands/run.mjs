// `ntvp run` and `ntvp record`: one call of the plugin in the real sandbox (the engine), printing
// what the host normalized — exactly the data the app would get.
//
// `record` is the same run with the responses saved into a fixture directory, so the next runs (and
// the project's tests) need no network: `ntvp run ... --offline --fixtures fixtures/index.json`.
// The fixtures go to <project>/fixtures, or the directory `--into` names; a second recording adds to them.
import path from "node:path";
import { existsSync } from "node:fs";
import { build } from "./build.mjs";
import { call } from "../engine.mjs";
import { checkConfig } from "../config.mjs";
import { stackMapper } from "../stack.mjs";
import { project } from "../project.mjs";
import { color, dropTempDir, fail, log, tempDir } from "../util.mjs";

/**
 * A call name as the engine takes it: `<extension point>.<function>`, the QR sign-in's `login.start`
 * and `login.poll`, the plugin-level `validate`, or `manifest`. Paths never have this shape (`./p`, `p.js`, `../plugins/x.js`), except a plugin
 * file named after one, such as `theme.js`; that case is settled by what exists on disk.
 */
const CALL = /^(?:(?:catalog|source|resolver|theme|login)\.[A-Za-z_$][\w$]*|validate|manifest)$/;

/** Whether the first positional is the target (a project directory or a plugin file), not the call. */
export function isTarget(positional) {
  const [first] = positional;
  if (first === undefined) return false;
  if (!CALL.test(first)) return true;
  return positional.length > 1 && existsSync(first);
}

/** The options the command takes (src/cli.mjs parseArgs; the usage names every one). */
export const OPTIONS = {
  flags: ["offline", "raw", "quiet"],
  values: ["storage", "language", "into"],
  lists: ["config", "fixtures"],
};

/** `ntvp run [target] <call> [args...]`, `ntvp record [target] <call> [args...]`. */
export async function cli(argv, command) {
  const { parseArgs, configOf } = await import("../cli.mjs");
  const { options, positional } = parseArgs(argv, OPTIONS);
  // Both `ntvp run catalog.home` (the project in the current directory) and
  // `ntvp run ./p catalog.home` / `ntvp run plugin.js catalog.home` work
  const target = isTarget(positional) ? positional.shift() : undefined;
  const [name, ...words] = positional;
  if (!name) fail(`${command} needs a call, such as catalog.home or source.search`);
  // Typed on a command line, an argument is JSON when it parses as JSON (`2` a number, `{"a":1}` an
  // object) and text otherwise, the engine's own rule; quote it as JSON (`'"1988"'`) for text that
  // would parse
  const args = words.map((word) => {
    try {
      return JSON.parse(word);
    } catch {
      return word;
    }
  });

  const { root, entry } = project(target);
  const outDir = tempDir("ntvp-run");
  try {
    const built = await build({ entry, outDir, sourcemap: true, quiet: true });
    const config = configOf(options.config);
    checkConfig(built.manifest, config);

    const record = command === "record" ? path.resolve(options.into ?? path.join(root, "fixtures")) : undefined;
    const result = await call(built.file, name, args, {
      config,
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
  } finally {
    // The bundle and its map are read by now; nothing waits on them past here
    dropTempDir(outDir);
  }
}
