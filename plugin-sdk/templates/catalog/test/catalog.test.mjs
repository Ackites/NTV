// Tests run in the real sandbox through the harness: the plugin is built and its exports are called
// the way the app calls them, and the result is what the host normalized.
//
// They are offline: every request is answered from fixtures/ (recorded with `ntvp record`), so the
// tests need no network and no live API. To record against the real API once:
//
//   ntvp record catalog.list trending
//
// This uses the node:test API, which both `node --test` and `bun test` understand.
import { test } from "node:test";
import assert from "node:assert/strict";
import { plugin } from "ntv-plugin-sdk/harness";

const site = await plugin({ offline: true, fixtures: "fixtures/index.json" });

test("home lists its sections without going online", async () => {
  const sections = await site.call("catalog.home");
  assert.ok(sections.length >= 1);
  assert.equal(sections[0].list, "trending");
});

test("list returns a page of media", async () => {
  const page = await site.call("catalog.list", ["trending", 1]);
  assert.ok(Array.isArray(page.items));
  for (const item of page.items) {
    assert.ok(item.id && item.title, "every item has an id and a title");
    assert.ok(item.kind === "movie" || item.kind === "tv");
  }
});

// The app shows English or Chinese, and a call runs in the language of the page that made it:
// `language` runs it the same way, so each language's texts are checked (i18n.pick in src/index.ts)
test("the section titles follow the app's language", async () => {
  const titles = async (language) => (await site.call("catalog.home", [], { language })).map((s) => s.title);
  assert.deepEqual(await titles("en"), ["Trending", "Movies"]);
  assert.deepEqual(await titles("zh"), ["热门", "电影"]);
});
