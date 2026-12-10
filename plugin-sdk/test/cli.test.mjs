// The command line's own surface: the arguments it parses, and the usage text staying true to what
// the commands actually accept (a promise in --help that the code does not keep is a bug of its own).
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync, readdirSync, writeFileSync } from "node:fs";
import path from "node:path";
import { configOf, main, parseArgs } from "../src/cli.mjs";
import { sdkDir, tempDir } from "../src/util.mjs";

test("options, flags, repeatable lists and positionals", () => {
  const { options, positional } = parseArgs(["./p", "catalog.list", "hot", "--config", "A=1", "--config", "B=2", "--offline", "--out", "d"], {
    flags: ["offline"],
    values: ["out"],
    lists: ["config"],
  });
  assert.deepEqual(positional, ["./p", "catalog.list", "hot"]);
  assert.deepEqual(options, { config: ["A=1", "B=2"], offline: true, out: "d" });
  // --name=value, and a dashed name becoming camelCase
  assert.deepEqual(parseArgs(["--out=dist", "--no-check"], { flags: ["noCheck"], values: ["out"] }).options, { out: "dist", noCheck: true });
  // Everything after -- is positional, even when it looks like an option
  assert.deepEqual(parseArgs(["--", "--not-an-option"]).positional, ["--not-an-option"]);
  // An option without its value is a clean failure, not a silent undefined
  assert.throws(() => parseArgs(["--out"], { values: ["out"] }), /--out needs a value/);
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

  // Every --option the usage mentions is one that command really takes, and every option a command
  // takes is in the usage: each command declares its OPTIONS, which is what parseArgs enforces
  const mentioned = new Set([...usage.matchAll(/--([a-z][a-z-]*)/g)].map((m) => m[1]));
  const declared = new Set(["help", "version"]); // handled by main(), not by a command
  for (const command of commands) {
    const { OPTIONS } = await import(`../src/commands/${command}.mjs`);
    assert.ok(OPTIONS, `${command} declares no OPTIONS`);
    for (const key of [...(OPTIONS.flags ?? []), ...(OPTIONS.values ?? []), ...(OPTIONS.lists ?? [])]) {
      declared.add(key.replace(/[A-Z]/g, (c) => `-${c.toLowerCase()}`));
    }
  }
  assert.deepEqual([...mentioned].filter((o) => !declared.has(o)), [], "in the usage but no command takes it");
  assert.deepEqual([...declared].filter((o) => !mentioned.has(o)), [], "a command takes it but the usage is silent");
});

test("a mistyped option fails instead of swallowing the argument after it", () => {
  const spec = { flags: ["offline", "quiet"], values: ["language"], lists: ["config"] };
  // The bug this guards: --ofline took "--quiet" for its value, so --quiet was silently lost
  assert.throws(() => parseArgs(["--ofline", "--quiet"], spec), /unknown option --ofline.*--offline/s);
  assert.throws(() => parseArgs(["--minfiy", "./project"], { flags: ["minify"] }), /unknown option --minfiy/);
  assert.throws(() => parseArgs(["-x", "./project"], { flags: ["minify"] }), /unknown option -x.*--minify/);
  assert.throws(() => parseArgs(["--language", "--quiet"], spec), /--language needs a value/);
  assert.throws(() => parseArgs(["--quiet=yes"], spec), /--quiet takes no value/);
  assert.throws(() => parseArgs(["--x"], {}), /this command takes none/);
  // What is declared still works, including a value that looks like one when it is given with =
  assert.deepEqual(parseArgs(["--language=--odd", "--offline"], spec).options, { language: "--odd", offline: true });
  assert.deepEqual(parseArgs(["--", "--not-an-option"], spec).positional, ["--not-an-option"]);
});

test("run and record tell a target from a call", async () => {
  const { isTarget } = await import("../src/commands/run.mjs");
  // A call first: the project in the current directory
  for (const call of ["catalog.home", "source.search", "resolver.resolve", "theme.get", "login.start", "login.poll", "validate", "manifest"]) {
    assert.equal(isTarget([call]), false, call);
    assert.equal(isTarget([call, "arg"]), false, call);
  }
  // Paths hold dots too, and are targets all the same (the check that broke `ntvp run ./p ...`)
  for (const target of ["./p", "p.js", "../plugins/x.js", "dir", String.raw`C:\plugins\x.js`]) {
    assert.equal(isTarget([target, "catalog.home"]), true, target);
  }
  // A bare file name shaped like a call (`theme.js` in the current directory) is the target only
  // when it exists and a call follows it
  const dir = tempDir("ntvp-target");
  writeFileSync(path.join(dir, "theme.js"), "");
  const cwd = process.cwd();
  process.chdir(dir);
  try {
    assert.equal(isTarget(["theme.js", "theme.get"]), true, "it exists, and a call follows");
    assert.equal(isTarget(["theme.js"]), false, "no call follows: it is the call");
    assert.equal(isTarget(["source.js", "source.search"]), false, "it does not exist: it is the call");
  } finally {
    process.chdir(cwd);
  }
  assert.equal(isTarget([]), false);
});
