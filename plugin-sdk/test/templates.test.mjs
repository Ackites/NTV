// Every template must give a project that checks clean and passes its own tests, offline: this
// scaffolds each one the way `ntvp new` does and runs `ntvp test` in it — the same thing a plugin
// author does first. The SDK is linked in as node_modules/ntv-plugin-sdk (what a file: dependency
// installs), so no registry is involved. Needs the engine; skipped without it.
import { test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdirSync, readFileSync, readdirSync, symlinkSync } from "node:fs";
import path from "node:path";
import { create } from "../src/commands/new.mjs";
import { engine } from "../src/engine.mjs";
import { CAPABILITIES } from "../src/manifest.mjs";
import { sdkDir, tempDir } from "../src/util.mjs";

let available = true;
try {
  engine();
} catch {
  available = false;
}

const root = tempDir("ntvp-templates");
const ntvp = path.join(sdkDir, "bin", "ntvp.mjs");

test("a scaffolded project depends on the SDK that made it, and keeps no placeholder", { skip: available ? false : "engine not available" }, () => {
  const { target } = create({ name: "Demo Plugin", dir: path.join(root, "placeholders") });
  const manifest = JSON.parse(readFileSync(path.join(target, "package.json"), "utf8"));
  const sdk = JSON.parse(readFileSync(path.join(sdkDir, "package.json"), "utf8"));
  assert.equal(manifest.name, "demo-plugin");
  // The engine is pinned to the SDK's version, so a project must not ask for another major
  assert.equal(manifest.devDependencies["ntv-plugin-sdk"], `^${sdk.version}`);
  // Every placeholder the templates use is one `create` fills in
  const placeholders = (dir) => {
    const found = new Set();
    for (const entry of readdirSync(dir, { recursive: true, withFileTypes: true })) {
      if (entry.isFile()) {
        const text = readFileSync(path.join(entry.parentPath, entry.name), "utf8");
        for (const m of text.matchAll(/__[A-Z_]+__/g)) found.add(m[0]);
      }
    }
    return found;
  };
  const used = placeholders(path.join(sdkDir, "templates"));
  const left = placeholders(target);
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
