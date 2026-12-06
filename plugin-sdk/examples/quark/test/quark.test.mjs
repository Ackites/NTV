// The Quark example in the SDK, run the way a user runs a project's tests: built and called in the
// real sandbox, offline against the recorded responses in fixtures/. This is a demonstration — the
// plugin's thorough tests are the host's own in ext/ntv-native/src/application/doc_examples.rs,
// against a fake Quark API.
//
// The drive needs a sign-in, so the fixtures were written by hand against the API's shapes rather
// than recorded. A real plugin records them with `ntvp record`.
import { test } from "node:test";
import assert from "node:assert/strict";
import { plugin } from "ntv-plugin-sdk/harness";

const drive = await plugin({ offline: true, fixtures: "fixtures/index.json", config: { COOKIE: "abc" } });

test("plugin-level validate tests the cookie against the drive root", async () => {
  // validate is exported at the top level (it tests the @setting COOKIE), not under source
  assert.equal(await drive.call("validate"), null);
});

test("search finds a show across the whole drive and classifies it", async () => {
  const page = await drive.call("source.search", ["庆余年", 1]);
  const show = page.items[0];
  assert.equal(show.kind, "tv");
  assert.match(show.title, /庆余年/);
  assert.equal(show.remarks, "3 episodes");
});

test("detail gives the original line and the transcoded quality lines", async () => {
  const [show] = (await drive.call("source.search", ["庆余年", 1])).items;
  const detail = await drive.call("source.detail", [show.id]);
  assert.deepEqual(
    detail.lines.map((l) => l.name),
    ["Original", "Super HD", "HD", "SD"],
  );
  // Episodes are the plugin's own URLs (fid:…), resolved before playback, over 4 connections
  const first = detail.lines[0].episodes[0];
  assert.equal(first.url, "fid:e1");
  assert.equal(first.resolve, true);
  assert.equal(first.connections, 4);
});

test("resolve turns an episode URL into a signed direct link with the play headers", async () => {
  const resolved = await drive.call("source.resolve", ["fid:e1"]);
  assert.match(resolved.url, /^https:\/\/download\.quark\.cn\/e1/);
  assert.equal(resolved.headers.Cookie, "abc");
  assert.ok(resolved.headers["User-Agent"].includes("quark-cloud-drive"));
  assert.equal(resolved.connections, 4);
  assert.ok(resolved.expiresAt > Date.now());
});

test("browse lists the library level: folders to descend into and films at this level", async () => {
  const page = await drive.call("source.browse", [""]);
  assert.equal(page.folders[0].name, "庆余年 第二季 (2024)");
  assert.equal(page.items[0].kind, "movie");
  assert.match(page.items[0].title, /机器人总动员/);
});
