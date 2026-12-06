// A theme needs no network, so no fixtures: the host normalizes and validates what it returns
// (colors by format, radii by range, a shader by compiling it).
import { test } from "node:test";
import assert from "node:assert/strict";
import { plugin } from "ntv-plugin-sdk/harness";

const theme = await plugin({ offline: true });

test("the theme gives a valid light palette", async () => {
  const spec = await theme.call("theme.get");
  assert.equal(spec.appearance, "light");
  for (const [token, value] of Object.entries(spec.colors)) {
    assert.match(value, /^#[0-9a-fA-F]{3,8}$/, `${token} is a hex color`);
  }
});
