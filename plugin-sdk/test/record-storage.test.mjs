// `ntvp record` captures the network into fixtures, and `--storage` keeps a plugin's storage on
// disk between runs. Both touch the outside world (a socket, the file system across processes), so
// neither runs in the harness; they are exercised here against a local server and across real runs.
import { test } from "node:test";
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { createServer } from "node:http";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import { tempDir } from "../src/util.mjs";
import { engine } from "../src/engine.mjs";

let available = true;
try {
  engine();
} catch {
  available = false;
}
const skip = available ? false : "engine not available";
const bin = path.join(path.dirname(new URL(import.meta.url).pathname.replace(/^\/([A-Za-z]:)/, "$1")), "..", "bin", "ntvp.mjs");

const run = promisify(execFile);

/**
 * Runs ntvp in `cwd`; returns the combined output and the exit code, never throwing. Asynchronous
 * on purpose: a test serving the plugin's requests from this process needs the event loop to turn,
 * which execFileSync would block until the run timed out.
 */
async function ntvp(cwd, args) {
  try {
    const { stdout, stderr } = await run(process.execPath, [bin, ...args], {
      cwd,
      encoding: "utf8",
      env: { ...process.env, NO_COLOR: "1" },
      maxBuffer: 16 * 1024 * 1024,
    });
    return { code: 0, output: `${stdout}${stderr}` };
  } catch (e) {
    return { code: e.code ?? 1, output: `${e.stdout ?? ""}${e.stderr ?? ""}` };
  }
}

/** A catalog project in a fresh directory, with the given body for `catalog.home`. */
function projectWithHome(home, hosts = "") {
  const root = tempDir("ntvp-net");
  mkdirSync(path.join(root, "src"));
  const head = ["// ==NTVPlugin==", "// @id p", "// @name P", "// @version 1", "// @api 2", "// @provides catalog"];
  if (hosts) head.push(`// @hosts ${hosts}`);
  head.push("// ==/NTVPlugin==");
  writeFileSync(
    path.join(root, "src", "index.ts"),
    [
      ...head,
      "export const catalog = {",
      `  async home() { ${home} },`,
      "  async list() { return { items: [] }; },",
      "  async detail() { return { title: '' }; },",
      "  async search() { return { items: [] }; },",
      "};",
      "",
    ].join("\n"),
  );
  writeFileSync(path.join(root, "package.json"), '{ "name": "p", "private": true }\n');
  writeFileSync(
    path.join(root, "tsconfig.json"),
    readFileSync(path.join(path.dirname(bin), "..", "templates", "common", "tsconfig.json"), "utf8"),
  );
  return root;
}

test("record keeps what replays the same, and the whole call replays offline", { skip }, async () => {
  let hits = 0;
  const server = createServer((req, res) => {
    hits++;
    if (req.url === "/old") res.writeHead(302, { Location: "/list" }).end();
    else if (req.url === "/list") res.writeHead(200, { "Content-Type": "application/json" }).end('{"items":[{"id":"1","kind":"movie","title":"Live"}]}');
    else if (req.url === "/gone") res.writeHead(404, { "Content-Type": "text/plain" }).end("missing");
    else if (req.url === "/busy") res.writeHead(503).end("later");
    else res.writeHead(500).end();
  });
  await new Promise((r) => server.listen(0, "127.0.0.1", r));
  const base = `http://127.0.0.1:${server.address().port}`;

  // A redirect followed to a list, the same list again, and a 404 the plugin reads
  const home = (busy) => `
     const a = JSON.parse(await http.get("${base}/old"));
     const gone = await http.request({ url: "${base}/gone" });
     ${busy ? `await http.request({ url: "${base}/busy" });` : ""}
     const b = JSON.parse(await http.get("${base}/list"));
     return [{ id: "s", title: gone.status + " " + gone.body, layout: "posters", media: a.items.concat(b.items) }];`;
  const root = projectWithHome(home(true), "127.0.0.1");

  try {
    const recorded = await ntvp(root, ["record", "catalog.home"]);
    assert.equal(recorded.code, 0, recorded.output);
    const index = JSON.parse(readFileSync(path.join(root, "fixtures", "index.json"), "utf8"));
    assert.deepEqual(index, {
      // A 200 is only its file; the list met twice is saved once
      [`${base}/list`]: "001-127.0.0.1.json",
      // The redirect is kept with its target, the error with its status and body
      [`${base}/old`]: { status: 302, location: "/list" },
      [`${base}/gone`]: { status: 404, file: "002-127.0.0.1.txt" },
    });
    // A server error is left out, since another run may answer it differently
    assert.match(recorded.output, /not recorded \(HTTP 503, a server error/, recorded.output);
    assert.equal(hits, 5, "old, list, gone, busy and the list again reached the server");
  } finally {
    server.close();
  }

  // The server is down now. Without the transient request, the whole call replays from the files:
  // the redirect followed to the list, and the 404 with its body
  writeFileSync(path.join(root, "src", "index.ts"), readFileSync(path.join(root, "src", "index.ts"), "utf8").replace(/await http\.request\(\{ url: "[^"]+\/busy" \}\);/, ""));
  // Read raw: this is about what the network answered, not how the host tidies a home page
  const replay = await ntvp(root, ["run", "catalog.home", "--raw", "--offline", "--fixtures", "fixtures/index.json", "--quiet"]);
  assert.equal(replay.code, 0, replay.output);
  const sections = JSON.parse(replay.output);
  assert.equal(sections[0].title, "404 missing");
  assert.deepEqual(sections[0].media.map((m) => m.title), ["Live", "Live"]);
});

test("--storage keeps a plugin's storage between separate runs; without it each run is fresh", { skip }, async () => {
  const root = projectWithHome(
    `const n = Number(storage.get("count") ?? "0") + 1;
     storage.set("count", String(n));
     return [{ title: "count=" + n, items: [{ id: String(n), title: "t" }] }];`,
  );
  const count = (output) => output.match(/count=(\d+)/)?.[1];

  // In memory only: every run starts over
  for (let i = 0; i < 2; i++) {
    const fresh = await ntvp(root, ["run", "catalog.home", "--raw", "--offline", "--quiet"]);
    assert.equal(count(fresh.output), "1", fresh.output);
  }

  // On disk: the count grows, and the file is there to prove it
  const store = path.join(root, "store");
  for (let i = 1; i <= 3; i++) {
    const kept = await ntvp(root, ["run", "catalog.home", "--raw", "--offline", "--storage", store, "--quiet"]);
    assert.equal(count(kept.output), String(i), kept.output);
  }
  const onDisk = path.join(store, "plugin-storage", "p.json");
  assert.ok(existsSync(onDisk), onDisk);
  assert.equal(JSON.parse(readFileSync(onDisk, "utf8")).count, "3");
});

test("a call runs in the language given: the plugin's texts and the host's own message", { skip }, async () => {
  // The app runs a call in the language of the page that made it, and the host's failure messages
  // are in that language too (locales/). Both sides are checked, since a plugin's own `i18n.pick`
  // working says nothing about the message the user actually sees when the plugin fails. The texts
  // are read with `raw`, as the plugin returned them: normalization would drop a key a theme does
  // not have, and what is under test here is the language, not the theme's shape.
  const root = tempDir("ntvp-i18n");
  mkdirSync(path.join(root, "src"));
  writeFileSync(
    path.join(root, "src", "index.ts"),
    [
      "// ==NTVPlugin==",
      "// @id t",
      "// @name T",
      "// @version 1",
      "// @api 2",
      "// @provides theme",
      "// ==/NTVPlugin==",
      "export const theme = {",
      "  get(mode: string) {",
      '    if (mode === "fail") throw new Error(i18n.pick({ en: "Bad mode", zh: "模式错误" }));',
      '    return { appearance: "dark", accent: i18n.pick({ en: "Blue", zh: "蓝色" }) + "/" + i18n.language };',
      "  },",
      "};",
      "",
    ].join("\n"),
  );
  writeFileSync(path.join(root, "package.json"), '{ "name": "t", "private": true }\n');
  writeFileSync(
    path.join(root, "tsconfig.json"),
    readFileSync(path.join(path.dirname(bin), "..", "templates", "common", "tsconfig.json"), "utf8"),
  );

  const { plugin } = await import("../src/harness.mjs");
  const site = await plugin({ target: root, offline: true });

  const accent = async (language) => (await site.call("theme.get", ["ok"], { language, raw: true })).accent;
  assert.equal(await accent("en"), "Blue/en");
  assert.equal(await accent("zh"), "蓝色/zh");
  assert.equal(await accent(undefined), "Blue/en", "English without a language");
  assert.equal(await accent("zh-CN"), "蓝色/zh", "a fuller tag falls back to its language");
  assert.equal(await accent("ja"), "Blue/en", "an unsupported language falls back to English");

  // The host's wording around the plugin's message follows the language as well. theme.get takes no
  // argument when the host calls it, so the failing mode is handed in through raw, as given
  const failed = async (language) => (await site.tryCall("theme.get", ["fail"], { language, raw: true })).error;
  assert.equal(await failed("en"), "The plugin's theme.get failed: Bad mode");
  assert.equal(await failed("zh"), "插件的 theme.get 出错：模式错误");
});

test("a config name the manifest does not declare is refused, not quietly dropped", { skip }, async () => {
  const root = projectWithHome("return [{ title: JSON.stringify(config), items: [{ id: '1', title: 'x' }] }];");
  const source = path.join(root, "src", "index.ts");
  writeFileSync(
    source,
    readFileSync(source, "utf8").replace("// @provides catalog", "// @provides catalog\n// @setting TOKEN secret Token"),
  );
  // The engine drops an undeclared name, as the app never sends one; typed by hand it must be caught
  const typo = await ntvp(root, ["run", "catalog.home", "--raw", "--offline", "--quiet", "--config", "TOKN=x"]);
  assert.equal(typo.code, 1, typo.output);
  assert.match(typo.output, /config “TOKN”: the manifest declares no such item \(it declares TOKEN\)/, typo.output);

  const declared = await ntvp(root, ["run", "catalog.home", "--raw", "--offline", "--quiet", "--config", "TOKEN=x"]);
  assert.equal(declared.code, 0, declared.output);
  assert.match(declared.output, /TOKEN/, declared.output);
});

test("a QR sign-in runs through the harness: start, then poll until done", { skip }, async () => {
  // The app drives a sign-in from the plugin page; here the harness does, against a local service
  // whose scan moves from waiting to scanned to done
  let polls = 0;
  const server = createServer((req, res) => {
    res.setHeader("Content-Type", "application/json");
    if (req.url.startsWith("/qr")) return res.end('{"token":"T1"}');
    polls++;
    const state = ["waiting", "scanned"][polls - 1] ?? "done";
    res.end(JSON.stringify({ state, ticket: state === "done" ? "sid=abc" : null }));
  });
  await new Promise((r) => server.listen(0, "127.0.0.1", r));
  const api = `http://127.0.0.1:${server.address().port}`;

  const root = projectWithHome("return [];", "127.0.0.1");
  const source = path.join(root, "src", "index.ts");
  writeFileSync(
    source,
    readFileSync(source, "utf8")
      .replace("// @provides catalog", "// @provides catalog\n// @setting COOKIE secret Cookie\n// @login qrcode COOKIE")
      .concat(
        `export const validate = async () => ({ ok: true });
export const login = {
  async start() {
    const r = JSON.parse(await http.get("${api}/qr"));
    return { qrcode: "https://scan.example/?t=" + r.token, session: r.token };
  },
  async poll(session: string) {
    const r = JSON.parse(await http.get("${api}/status?t=" + session));
    return r.state === "done" ? { status: "done", values: { COOKIE: r.ticket } } : { status: r.state };
  },
};
`,
      ),
  );

  try {
    const { plugin } = await import("../src/harness.mjs");
    const site = await plugin({ target: root });
    const started = await site.call("login.start");
    assert.equal(started.session, "T1");
    assert.equal(started.qrcode, "https://scan.example/?t=T1");
    const statuses = [];
    for (let i = 0; i < 3; i++) statuses.push((await site.call("login.poll", [started.session])).status);
    assert.deepEqual(statuses, ["waiting", "scanned", "done"]);
    // Once done, polling hands back the declared item for the app to save
    assert.deepEqual((await site.call("login.poll", ["T1"])).values, { COOKIE: "sid=abc" });
  } finally {
    server.close();
  }
});
