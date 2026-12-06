import { test } from "node:test";
import assert from "node:assert/strict";
import { plugin } from "ntv-plugin-sdk/harness";

const site = await plugin({ offline: true, fixtures: "fixtures/index.json" });

test("a share page resolves to the media URL with a Referer", async () => {
  const resolved = await site.call("resolver.resolve", ["https://share.example.com/v/abc"]);
  assert.equal(resolved.url, "https://share.example.com/hls/abc/index.m3u8");
  assert.equal(resolved.headers.Referer, "https://share.example.com/v/abc");
});
