// The Quark example in the SDK, run the way a user runs a project's tests: built and called in the
// real sandbox, offline against the recorded responses in fixtures/. This is a demonstration — the
// plugin's thorough tests are the host's own in ext/ntv-native/src/application/doc_examples.rs,
// against a fake Quark API.
//
// The drive needs a sign-in, so the fixtures were written by hand against the API's shapes rather
// than recorded. A real plugin records them with `ntvp record`.
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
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

test("browse and detail pair sidecar covers as credential-free fid: references and keep raw-stem videos", async (t) => {
  const dir = mkdtempSync(path.join(tmpdir(), "ntv-quark-covers-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));

  const rootUrl =
    "https://drive.quark.cn/1/clouddrive/file/sort?pr=ucpro&fr=pc&pdir_fid=0&_page=1&_size=100&_fetch_total=1&_fetch_sub_dirs=0&_sort=file_type:asc,file_name:asc";
  const showUrl =
    "https://drive.quark.cn/1/clouddrive/file/sort?pr=ucpro&fr=pc&pdir_fid=d1&_page=1&_size=100&_fetch_total=1&_fetch_sub_dirs=0&_sort=file_type:asc,file_name:asc";

  writeFileSync(
    path.join(dir, "root.json"),
    JSON.stringify({
      status: 200,
      code: 0,
      data: {
        list: [
          { fid: "d1", file_name: "庆余年 第二季 (2024)", file: false, dir: true, category: 0, pdir_fid: "0", size: 0 },
          { fid: "m1", file_name: "机器人总动员.WALL·E.2008.1080p.mkv", file: true, dir: false, category: 1, pdir_fid: "0", size: 2147483648 },
          { fid: "c1", file_name: "机器人总动员.WALL·E.2008.1080p.jpg", file: true, dir: false, category: 3, pdir_fid: "0", size: 24000 },
          { fid: "v1", file_name: "01.mp4", file: true, dir: false, category: 1, pdir_fid: "0", size: 500000000 },
          { fid: "c2", file_name: "01-thumb.webp", file: true, dir: false, category: 3, pdir_fid: "0", size: 12000 },
        ],
      },
      metadata: { _total: 5 },
    }),
  );
  writeFileSync(
    path.join(dir, "show.json"),
    JSON.stringify({
      status: 200,
      code: 0,
      data: {
        list: [
          { fid: "e1", file_name: "庆余年2.S02E01.2160p.WEB-DL.mkv", file: true, dir: false, category: 1, pdir_fid: "d1", size: 4294967296 },
          { fid: "p1", file_name: "poster.png", file: true, dir: false, category: 3, pdir_fid: "d1", size: 32000 },
        ],
      },
      metadata: { _total: 2 },
    }),
  );
  const fixtures = path.join(dir, "index.json");
  writeFileSync(fixtures, JSON.stringify({ [rootUrl]: "root.json", [showUrl]: "show.json" }));

  const root = await drive.call("source.browse", [""], { fixtures });
  const movie = root.items.find((i) => i.title === "机器人总动员");
  const rawStem = root.items.find((i) => i.title === "01");
  assert.ok(movie, "movie item should be present");
  assert.ok(rawStem, "raw-stem non-media video should not be dropped");
  assert.equal(movie.poster, "fid:c1");
  assert.equal(rawStem.poster, "fid:c2");

  const showPage = await drive.call("source.browse", [root.folders[0].path], { fixtures });
  assert.equal(showPage.items.length, 1);
  assert.equal(showPage.items[0].poster, "fid:p1");

  const showDetail = await drive.call("source.detail", [showPage.items[0].id], { fixtures });
  assert.equal(showDetail.poster, "fid:p1");

  for (const poster of [movie.poster, rawStem.poster, showPage.items[0].poster, showDetail.poster]) {
    assert.ok(poster.startsWith("fid:"), `expected fid: poster, got ${poster}`);
    assert.ok(!poster.includes("abc"), `cookie leaked into poster: ${poster}`);
  }
});
