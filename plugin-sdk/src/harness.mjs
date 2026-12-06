// The test harness plugin authors import: `import { plugin } from "ntv-plugin-sdk/harness"`.
//
// It builds the project once and calls its exports in the real sandbox (the engine), so a test
// asserts on exactly the data the app would get — the host's normalized result, not a mock. Pair it
// with recorded fixtures (`ntvp record`) and `offline` so tests need no network.
//
//   import { test } from "node:test";
//   import assert from "node:assert/strict";
//   import { plugin } from "ntv-plugin-sdk/harness";
//
//   const site = await plugin({ offline: true, fixtures: "fixtures/index.json", config: { api: "https://x/" } });
//
//   test("search finds the film", async () => {
//     const page = await site.call("source.search", ["霸王别姬"]);
//     assert.equal(page.items[0].title, "霸王别姬");
//   });
import path from "node:path";
import { build } from "./commands/build.mjs";
import { call as engineCall } from "./engine.mjs";
import { stackMapper } from "./stack.mjs";
import { project } from "./project.mjs";
import { tempDir } from "./util.mjs";
import { checkConfig } from "./config.mjs";

/**
 * Builds a plugin project and returns a handle that runs its calls in the sandbox.
 * @param {{ target?: string, config?: Record<string, string | boolean>, fixtures?: string,
 *   offline?: boolean, storage?: string, language?: string }} [options]
 *   `language` ("en" or "zh") is the language the call runs in, as the page making it would give:
 *   the plugin's `i18n.language` / `i18n.pick` and the host's own messages follow it
 */
export async function plugin(options = {}) {
  const { root, entry } = project(options.target);
  // The bundle has to outlive this function (every call runs it), so it goes when the process does
  const outDir = tempDir("ntvp-harness");
  const built = await build({ entry, outDir, sourcemap: true, quiet: true });
  const base = {
    config: options.config,
    fixtures: options.fixtures ? [path.resolve(options.fixtures)] : undefined,
    offline: options.offline,
    storage: options.storage ? path.resolve(options.storage) : undefined,
    language: options.language,
  };
  // A failure's stack names lines of the bundle: rewritten to the project's own files and lines
  const toSource = (built.map && stackMapper(built.map, root)) || ((t) => t);
  checkConfig(built.manifest, base.config);
  /** Per-call options over the base ones, with a fixture set given as one path. */
  const merged = (overrides) => {
    const o = { ...base, ...overrides };
    checkConfig(built.manifest, o.config);
    if (typeof o.fixtures === "string") o.fixtures = [path.resolve(o.fixtures)];
    return o;
  };

  return {
    manifest: built.manifest,
    file: built.file,
    /**
     * Runs one call and returns the host's normalized result; throws with the reason the app shows
     * when the plugin fails. Per-call options override the ones given to `plugin()`.
     */
    async call(name, args = [], overrides = {}) {
      const result = await engineCall(built.file, name, args, merged(overrides));
      if (!result.ok) throw Object.assign(new Error(result.error), { log: toSource(result.log) });
      return result.value;
    },
    /**
     * Runs one call and returns `{ ok, value }` or `{ ok, error }` without throwing, to assert on a
     * failure; both carry `log`, the engine's log (the plugin's console, every request) with a
     * failure's stack mapped back to the sources. A failing `call` throws an Error carrying it too.
     */
    async tryCall(name, args = [], overrides = {}) {
      const result = await engineCall(built.file, name, args, merged(overrides));
      return { ...result, log: toSource(result.log) };
    },
  };
}
