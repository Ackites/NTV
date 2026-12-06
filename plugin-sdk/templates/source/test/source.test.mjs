// The instance's `@field api` is given as config, exactly as a user fills it in when adding the
// playback source. Offline: every request is answered from fixtures/.
import { test } from "node:test";
import assert from "node:assert/strict";
import { plugin } from "ntv-plugin-sdk/harness";

const site = await plugin({
  offline: true,
  fixtures: "fixtures/index.json",
  config: { api: "https://cms.example.com/api/" },
});

test("search finds the film by title", async () => {
  const page = await site.call("source.search", ["Farewell", 1]);
  assert.equal(page.items[0].title, "Farewell My Concubine");
  assert.equal(page.hasMore, false);
});

test("detail lists every line with its episodes", async () => {
  const film = await site.call("source.detail", ["42"]);
  assert.equal(film.lines.length, 2);
  assert.equal(film.lines[0].episodes[0].url, "https://media.example.com/42/index.m3u8");
});

test("without the API address it says what to fill in", async () => {
  const r = await site.tryCall("source.search", ["Farewell", 1], { config: {} });
  assert.equal(r.ok, false);
  assert.match(r.error, /API address/);
});
