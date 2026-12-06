// The ntvp command line: `ntvp <command> [options]`.
//
// Runs on Node 22+ and on Bun (only standard node: APIs and plain ESM are used).
import { CliError, color, log } from "./util.mjs";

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

/**
 * Parses a command's arguments. Every option a command takes is named here, so a mistyped one fails
 * with the ones there are, rather than being taken for an option with a value and silently eating
 * the argument after it (`--ofline --quiet` would otherwise lose `--quiet`).
 * @param {string[]} argv
 * @param {{ flags?: string[], values?: string[], lists?: string[] }} spec `flags` take no value,
 *   `values` take one, `lists` take one and may repeat; camelCase (`noCheck` is `--no-check`)
 */
export function parseArgs(argv, { flags = [], values = [], lists = [] } = {}) {
  const options = {};
  const positional = [];
  const dashed = (key) => `--${key.replace(/[A-Z]/g, (c) => `-${c.toLowerCase()}`)}`;
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === "--") {
      positional.push(...argv.slice(i + 1));
      break;
    }
    if (!arg.startsWith("-")) {
      positional.push(arg);
      continue;
    }
    const [name, inline] = arg.replace(/^--?/, "").split(/=(.*)/s);
    const key = name.replace(/-([a-z])/g, (_, c) => c.toUpperCase());
    if (flags.includes(key)) {
      if (inline !== undefined) throw new CliError(`--${name} takes no value`);
      options[key] = true;
      continue;
    }
    if (!values.includes(key) && !lists.includes(key)) {
      const known = [...flags, ...values, ...lists].map(dashed);
      throw new CliError(`unknown option --${name}${known.length ? ` (this command takes ${known.join(", ")})` : " (this command takes none)"}`);
    }
    const value = inline ?? argv[++i];
    if (value === undefined || (inline === undefined && value.startsWith("--"))) {
      throw new CliError(`--${name} needs a value`);
    }
    if (lists.includes(key)) (options[key] ??= []).push(value);
    else options[key] = value;
  }
  return { options, positional };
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
    const { readFileSync } = await import("node:fs");
    const path = await import("node:path");
    const { sdkDir } = await import("./util.mjs");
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
