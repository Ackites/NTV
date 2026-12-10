// The ntvp command line: `ntvp <command> [options]`.
// Runs on Node 22+ and on Bun using standard node: APIs and plain ESM.
import { readFileSync } from "node:fs";
import path from "node:path";
import { parseArgs as nodeParseArgs } from "node:util";
import { CliError, color, log, sdkDir } from "./util.mjs";

const USAGE = `${color.bold("ntvp")} — the NTV plugin SDK

Usage: ntvp <command> [target] [options]

Commands:
  new <name>        a new plugin project (TypeScript)
                      --capability catalog|source|resolver|theme   (default catalog)
                      --dir <dir>   where to create it (default ./<name>)
                      --sdk <path>  depend on an SDK checked out there instead of the registry's
  build [target]    bundle the project into one plugin file (dist/<id>.js)
                      --out <dir>   where to write it (default <project>/dist)
                      --version <n> the @version to build with
                      --minify      minify the bundle
  check [target]    types, manifest, lint and size, without running the plugin
                      --strict      warnings fail too
  test [target]     build, check, then run the project's tests in the real sandbox
                      --no-check    skip the check before the tests
  run [target] <call> [args...]     one call of the plugin in the real sandbox
  record [target] <call> [args...]  the same, saving the responses as fixtures
                      --config k=v  a config item (repeatable)
                      --fixtures <index.json>   answer from a recorded fixture set
                      --offline     fail any request not in the fixtures
                      --language <tag>   run in this language (en, zh)
                      --raw         the plugin's result before the host tidies it
                      --quiet       print the result alone, not the plugin's log
                      --storage <dir>   keep the plugin's storage there between runs
                      --into <dir>  where record writes the fixtures (default <project>/fixtures)
  dev [target]      rebuild on change and serve the plugin to a device over adb
                      --port <n>    the server's port (default 8092)
                      --minify      minify the bundle
  publish [target]  the checks before publishing, then the confirmation the app will show
                      --index <dir> instead: write a plugin repository index.json over <dir>
                      --name <text>, --description <text>   the index's own name and description
                      --strict      warnings fail the check

  -h, --help        this text (after a command too: ntvp build --help)
  -v, --version     the SDK's version`;

const dashed = (key) => key.replace(/[A-Z]/g, (c) => `-${c.toLowerCase()}`);

/**
 * Parses a command's arguments using Node's built-in `node:util` `parseArgs`, enforcing declared
 * options (so a mistyped flag fails naming the valid ones instead of eating the next argument) and
 * translating kebab-case option names to camelCase keys (`--no-check` -> `noCheck`).
 * @param {string[]} argv
 * @param {{ flags?: string[], values?: string[], lists?: string[] }} spec
 */
export function parseArgs(argv, { flags = [], values = [], lists = [] } = {}) {
  const byDash = new Map();
  const spec = {};
  for (const [keys, def] of [
    [flags, { type: "boolean" }],
    [values, { type: "string" }],
    [lists, { type: "string", multiple: true }],
  ]) {
    for (const key of keys) {
      const name = dashed(key);
      byDash.set(name, key);
      spec[name] = def;
    }
  }
  try {
    const parsed = nodeParseArgs({ args: argv, options: spec, allowPositionals: true });
    const options = Object.fromEntries(Object.entries(parsed.values).map(([k, v]) => [byDash.get(k), v]));
    return { options, positional: parsed.positionals };
  } catch (e) {
    const name = /'(-{1,2}[^']+)'/.exec(e.message)?.[1]?.split(" ")[0];
    if (e.code === "ERR_PARSE_ARGS_UNKNOWN_OPTION" && name) {
      const known = [...byDash.keys()].map((k) => `--${k}`);
      const hint = known.length ? `(this command takes ${known.join(", ")})` : "(this command takes none)";
      throw new CliError(`unknown option ${name} ${hint}`);
    }
    if (e.code === "ERR_PARSE_ARGS_INVALID_OPTION_VALUE" && name) {
      throw new CliError(e.message.includes("does not take") ? `${name} takes no value` : `${name} needs a value`);
    }
    throw new CliError(e.message);
  }
}

/** Config items given as `--config name=value` into an object. */
export function configOf(list = []) {
  return Object.fromEntries(
    list.map((pair) => {
      const at = pair.indexOf("=");
      if (at < 0) throw new CliError(`--config takes name=value: ${pair}`);
      return [pair.slice(0, at), pair.slice(at + 1)];
    }),
  );
}

const COMMANDS = {
  new: () => import("./commands/new.mjs"),
  build: () => import("./commands/build.mjs"),
  check: () => import("./commands/check.mjs"),
  test: () => import("./commands/test.mjs"),
  run: () => import("./commands/run.mjs"),
  record: () => import("./commands/run.mjs"),
  dev: () => import("./commands/dev.mjs"),
  publish: () => import("./commands/publish.mjs"),
};

export async function main(argv) {
  const [command, ...rest] = argv;
  if (!command || command === "-h" || command === "--help" || command === "help") {
    console.log(USAGE);
    return 0;
  }
  if (command === "-v" || command === "--version") {
    const pkg = JSON.parse(readFileSync(path.join(sdkDir, "package.json"), "utf8"));
    console.log(`${pkg.version} (plugin API ${pkg.ntvApi})`);
    return 0;
  }
  const load = COMMANDS[command];
  if (!load) {
    log.error(`unknown command: ${command}`);
    console.error(`\n${USAGE}`);
    return 2;
  }
  // --help after a command prints the usage too, rather than being parsed as that command's option
  if (rest.includes("-h") || rest.includes("--help")) {
    console.log(USAGE);
    return 0;
  }
  const module = await load();
  return (await module.cli(rest, command)) ?? 0;
}
