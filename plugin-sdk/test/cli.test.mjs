// The command line's own surface: the arguments it parses, and the usage text staying true to what
// the commands actually accept (a promise in --help that the code does not keep is a bug of its own).
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync, readdirSync } from "node:fs";
import path from "node:path";
import { configOf, main, parseArgs } from "../src/cli.mjs";
import { sdkDir } from "../src/util.mjs";

test("options, flags, repeatable lists and positionals", () => {
  const { options, positional } = parseArgs(["./p", "catalog.list", "hot", "--config", "A=1", "--config", "B=2", "--offline", "--out", "d"], {
    flags: ["offline"],
    lists: ["config"],
  });
  assert.deepEqual(positional, ["./p", "catalog.list", "hot"]);
  assert.deepEqual(options, { config: ["A=1", "B=2"], offline: true, out: "d" });
  // --name=value, and a dashed name becoming camelCase
  assert.deepEqual(parseArgs(["--out=dist", "--no-check"], { flags: ["noCheck"] }).options, { out: "dist", noCheck: true });
  // Everything after -- is positional, even when it looks like an option
  assert.deepEqual(parseArgs(["--", "--not-an-option"]).positional, ["--not-an-option"]);
  // An option without its value is a clean failure, not a silent undefined
  assert.throws(() => parseArgs(["--out"]), /--out needs a value/);
});

test("config items are read as name=value", () => {
  assert.deepEqual(configOf(["A=1", "B=x=y"]), { A: "1", B: "x=y" });
  assert.deepEqual(configOf(), {});
  assert.throws(() => configOf(["A"]), /--config takes name=value/);
});

test("--help works before and after a command, and an unknown command fails", async () => {
  const printed = [];
  const log = console.log;
  const error = console.error;
  console.log = (m) => printed.push(String(m));
  console.error = (m) => printed.push(String(m));
  try {
    for (const argv of [[], ["--help"], ["-h"], ["help"], ["build", "--help"], ["run", "-h"]]) {
      printed.length = 0;
      assert.equal(await main(argv), 0, `ntvp ${argv.join(" ")}`);
      assert.match(printed.join("\n"), /Usage: ntvp <command>/, `ntvp ${argv.join(" ")} prints the usage`);
    }
    printed.length = 0;
    assert.equal(await main(["nope"]), 2);
    assert.match(printed.join("\n"), /unknown command: nope/);
    printed.length = 0;
    assert.equal(await main(["--version"]), 0);
    const pkg = JSON.parse(readFileSync(path.join(sdkDir, "package.json"), "utf8"));
    assert.equal(printed.join(""), `${pkg.version} (plugin API ${pkg.ntvApi})`);
  } finally {
    console.log = log;
    console.error = error;
  }
});

test("the usage names every command, and every flag it names is parsed", async () => {
  const printed = [];
  const log = console.log;
  console.log = (m) => printed.push(String(m));
  try {
    await main(["--help"]);
  } finally {
    console.log = log;
  }
  const usage = printed.join("\n");

  // Every command module is in the usage, and nothing is in the usage that does not exist
  const commands = readdirSync(path.join(sdkDir, "src", "commands"))
    .filter((f) => f.endsWith(".mjs"))
    .map((f) => path.basename(f, ".mjs"));
  // run.mjs serves both run and record
  const expected = [...commands.filter((c) => c !== "run"), "run", "record"].sort();
  const named = [...usage.matchAll(/^  (\w+)[ <[]/gm)].map((m) => m[1]).filter((c) => !["h", "v"].includes(c));
  assert.deepEqual([...new Set(named)].sort(), expected, usage);

  // Every --option the usage mentions is one the commands really accept
  const mentioned = [...new Set([...usage.matchAll(/--([a-z][a-z-]*)/g)].map((m) => m[1]))];
  const sources = commands.map((c) => readFileSync(path.join(sdkDir, "src", "commands", `${c}.mjs`), "utf8")).join("\n");
  const camel = (name) => name.replace(/-([a-z])/g, (_, c) => c.toUpperCase());
  for (const option of mentioned) {
    if (["help", "version", "capability"].includes(option)) continue; // handled in cli.mjs / new.mjs positionally
    const key = camel(option.replace(/^no-/, "no-"));
    assert.ok(
      sources.includes(`options.${key}`) || sources.includes(`"${key}"`),
      `--${option} is in the usage but no command reads it`,
    );
  }
});
