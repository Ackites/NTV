// `ntvp run` and `ntvp record`: runs one call of a plugin in the host engine sandbox,
// printing the normalized result and optionally recording network responses as offline fixtures.
import { existsSync } from "node:fs";
import path from "node:path";
import { withBuiltPlugin } from "./build.mjs";
import { call } from "../engine.mjs";
import { checkConfig } from "../config.mjs";
import { stackMapper } from "../stack.mjs";
import { project } from "../project.mjs";
import { color, fail, log } from "../util.mjs";

/**
 * Call shape (`<capability>.<fn>`, `login.start|poll`, `validate`, `manifest`). Paths never match
 * this except a file named after a capability (e.g. `theme.js`), disambiguated via `existsSync`.
 */
const CALL = /^(?:(?:catalog|source|resolver|theme|login)\.[A-Za-z_$][\w$]*|validate|manifest)$/;

/** Whether the first positional is a target path rather than a call name. */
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
  const target = isTarget(positional) ? positional.shift() : undefined;
  const [name, ...words] = positional;
  if (!name) fail(`${command} needs a call, such as catalog.home or source.search`);

  // Arguments that parse as JSON are passed as JSON values; all others stay strings
  const args = words.map((word) => {
    try {
      return JSON.parse(word);
    } catch {
      return word;
    }
  });

  const { root, entry } = project(target);
  return withBuiltPlugin("ntvp-run", { entry, sourcemap: true }, async (built) => {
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

    const toSource = (built.map && stackMapper(built.map, root)) || ((t) => t);
    if (!options.quiet) process.stderr.write(toSource(result.log));
    if (!result.ok) {
      log.error(toSource(result.error));
      return 1;
    }
    console.log(JSON.stringify(result.value, null, 2));
    if (record) log.ok(`fixtures in ${color.dim(path.relative(process.cwd(), record))}`);
    return 0;
  });
}
