// `ntvp dev` serves the plugin to a device. It is the only command that opens a port, so what it
// opens and how it stops are checked here: the plugin must not be served to the network around the
// developer, a taken port must say so instead of crashing, and an interrupt must end the process
// (a watcher and a live connection both keep Node's loop alive).
import { test } from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { createServer, get as httpGet } from "node:http";
import { mkdtempSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { create } from "../src/commands/new.mjs";
import { engine } from "../src/engine.mjs";
import { sdkDir } from "../src/util.mjs";

const bin = path.join(sdkDir, "bin", "ntvp.mjs");
/** A port unlikely to be taken, different per test so a lingering one cannot confuse the next. */
let next = 8300 + (process.pid % 200);
const port = () => next++;

/** A theme project to serve. */
function dir() {
  const root = mkdtempSync(path.join(os.tmpdir(), "ntvp-dev-"));
  return create({ name: "Dev probe", dir: path.join(root, "probe"), capability: "theme" }).target;
}

/** Runs `ntvp dev` in `cwd`, resolving with a handle once it has printed its URL (or exited). */
function dev(cwd, args) {
  const child = spawn(process.execPath, [bin, "dev", ...args], {
    cwd,
    env: { ...process.env, NO_COLOR: "1", NTV_ENGINE: engine() },
    stdio: ["ignore", "pipe", "pipe"],
  });
  let output = "";
  const ready = new Promise((resolve) => {
    const see = (d) => {
      output += d;
      if (/http:\/\/127\.0\.0\.1:/.test(output)) resolve(true);
    };
    child.stdout.on("data", see);
    child.stderr.on("data", see);
    child.on("exit", () => resolve(false));
  });
  return { child, ready, get output() { return output; }, exit: new Promise((r) => child.on("exit", r)) };
}

/**
 * One GET against the dev server; resolves with the status and body, or with the error code. The
 * deadline is its own timer, not the request's `timeout` option: Bun fires that one late (2 s for a
 * 600 ms timeout), which would make the result depend on the runtime.
 */
const get = (host, p, deadline = 2000) =>
  new Promise((resolve) => {
    const request = httpGet({ host, port: p, path: "/x" }, (response) => {
      let body = "";
      response.on("data", (c) => (body += c));
      response.on("end", () => {
        clearTimeout(timer);
        resolve({ status: response.statusCode, body });
      });
    });
    const timer = setTimeout(() => {
      request.destroy();
      resolve({ error: "TIMEOUT" });
    }, deadline);
    request.on("error", (e) => {
      clearTimeout(timer);
      resolve({ error: e.code });
    });
  });

test("the plugin is served on the loopback address only, not to the network around you", async () => {
  const p = port();
  const running = dev(dir(), ["--port", String(p)]);
  assert.ok(await running.ready, `dev did not start:\n${running.output}`);
  try {
    const local = await get("127.0.0.1", p);
    assert.equal(local.status, 200, JSON.stringify(local));
    assert.match(local.body, /==NTVPlugin==/, "the plugin itself is served");

    // Every address of this machine that is not loopback must refuse (or, behind a VPN's virtual
    // interface that drops the attempt, time out), all probed at once
    const outside = Object.values(os.networkInterfaces())
      .flat()
      .filter((a) => a && a.family === "IPv4" && !a.internal)
      .map((a) => a.address);
    const reached = await Promise.all(outside.map((address) => get(address, p, 2500)));
    outside.forEach((address, i) => {
      assert.ok(reached[i].error, `${address} reached the dev server (${JSON.stringify(reached[i])})`);
    });
  } finally {
    running.child.kill();
    await running.exit;
  }
});

test("a port already in use is a message, not a crash", async () => {
  const p = port();
  const blocker = createServer();
  await new Promise((r) => blocker.listen(p, "127.0.0.1", r));
  try {
    const running = dev(dir(), ["--port", String(p)]);
    const code = await running.exit;
    assert.equal(code, 1, running.output);
    assert.match(running.output, new RegExp(`Port ${p} is already in use`), running.output);
    assert.doesNotMatch(running.output, /Unhandled 'error' event|EADDRINUSE/, "no stack trace");
  } finally {
    blocker.close();
  }
});

test("--port takes a port number", async () => {
  const running = dev(dir(), ["--port", "not-a-port"]);
  const code = await running.exit;
  // A CliError: the reason, exit 1, no stack
  assert.equal(code, 1, running.output);
  assert.match(running.output, /--port takes a port number/, running.output);
});

test(
  "an interrupt ends it, with a connection open",
  // Windows has no signals: process.kill terminates outright, so the handler cannot be exercised
  { skip: process.platform === "win32" ? "no signals on Windows" : false },
  async () => {
    const p = port();
    const running = dev(dir(), ["--port", String(p)]);
    assert.ok(await running.ready, running.output);
    // Fetch once, so a keep-alive connection is open: server.close() alone would wait for it
    assert.equal((await get("127.0.0.1", p)).status, 200);
    running.child.kill("SIGINT");
    const code = await Promise.race([running.exit, new Promise((r) => setTimeout(() => r("hung"), 8000))]);
    assert.equal(code, 0, `dev did not exit after SIGINT (${code})\n${running.output}`);
  },
);
