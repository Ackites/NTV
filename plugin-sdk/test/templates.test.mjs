// Every template must give a project that checks clean and passes its own tests, offline: this
// scaffolds each one the way `ntvp new` does and runs `ntvp test` in it — the same thing a plugin
// author does first. The SDK is linked in as node_modules/ntv-plugin-sdk (what a file: dependency
// installs), so no registry is involved. Needs the engine; skipped without it.
import { test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, readdirSync, symlinkSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { create } from "../src/commands/new.mjs";
import { engine } from "../src/engine.mjs";
import { CAPABILITIES } from "../src/manifest.mjs";
import { sdkDir } from "../src/util.mjs";

let available = true;
try {
  engine();
} catch {
  available = false;
}

const root = mkdtempSync(path.join(os.tmpdir(), "ntvp-templates-"));
const ntvp = path.join(sdkDir, "bin", "ntvp.mjs");

test("a scaffolded project depends on the SDK that made it, and keeps no placeholder", { skip: available ? false : "engine not available" }, () => {
  const { target } = create({ name: "Demo Plugin", dir: path.join(root, "placeholders") });
  const manifest = JSON.parse(readFileSync(path.join(target, "package.json"), "utf8"));
  const sdk = JSON.parse(readFileSync(path.join(sdkDir, "package.json"), "utf8"));
  assert.equal(manifest.name, "demo-plugin");
  // The engine is pinned to the SDK's version, so a project must not ask for another major
  assert.equal(manifest.devDependencies["ntv-plugin-sdk"], `^${sdk.version}`);
  // Every placeholder the templates use is one `create` fills in
  const templates = path.join(sdkDir, "templates");
  const used = new Set();
  const walk = (dir) => {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) walk(full);
      else for (const m of readFileSync(full, "utf8").matchAll(/__[A-Z_]+__/g)) used.add(m[0]);
    }
  };
  walk(templates);
  const left = new Set();
  const scan = (dir) => {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) scan(full);
      else for (const m of readFileSync(full, "utf8").matchAll(/__[A-Z_]+__/g)) left.add(m[0]);
    }
  };
  scan(target);
  assert.ok(used.size > 0, "the templates do use placeholders");
  assert.deepEqual([...left], [], `placeholders left unfilled (the templates use ${[...used].join(", ")})`);
});

for (const capability of CAPABILITIES) {
  test(`the ${capability} template checks clean and passes its tests`, { skip: available ? false : "engine not available" }, () => {
    const { target } = create({ name: `demo ${capability}`, capability, dir: path.join(root, capability) });
    mkdirSync(path.join(target, "node_modules"), { recursive: true });
    // A junction on Windows needs no privilege, unlike a directory symlink
    symlinkSync(sdkDir, path.join(target, "node_modules", "ntv-plugin-sdk"), "junction");

    const r = spawnSync(process.execPath, process.versions.bun ? [ntvp, "test"] : [ntvp, "test"], {
      cwd: target,
      encoding: "utf8",
      env: { ...process.env, NO_COLOR: "1" },
    });
    const output = `${r.stdout}\n${r.stderr}`;
    assert.equal(r.status, 0, output);
    // A clean template: no lint finding at all, not even a warning
    assert.doesNotMatch(output, /^[!✗] /m, output);
  });
}
