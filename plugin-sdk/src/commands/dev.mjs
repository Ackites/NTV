// `ntvp dev`: rebuilds on change and serves the plugin to a device over `adb reverse`.
// The served `@version` is incremented on every rebuild so "Check for updates" picks up each save
// while the file on disk keeps its own version. The server binds loopback only (all `adb reverse`
// needs), keeping the plugin off the surrounding network.
import { execFile } from "node:child_process";
import { createServer } from "node:http";
import { watch } from "node:fs";
import path from "node:path";
import { promisify } from "node:util";
import { build } from "./build.mjs";
import { lint } from "../lint.mjs";
import { project } from "../project.mjs";
import { CliError, color, fail, log } from "../util.mjs";

const run = promisify(execFile);

/** Sets up `adb reverse` on `port`; returns false if adb is absent or no device is attached. */
async function adbReverse(port) {
  try {
    const { stdout } = await run("adb", ["devices"]);
    if (!stdout.split(/\r?\n/).slice(1).some((l) => /\tdevice$/.test(l))) return false;
    await run("adb", ["reverse", `tcp:${port}`, `tcp:${port}`]);
    return true;
  } catch {
    return false;
  }
}

/** Binds the server to 127.0.0.1:`port`, mapping socket errors to user-facing CliErrors. */
function listen(server, port) {
  return new Promise((resolve, reject) => {
    server.once("error", (e) => {
      const msg =
        e.code === "EADDRINUSE"
          ? `Port ${port} is already in use (another ntvp dev?): give another with --port`
          : e.code === "EACCES"
            ? `Port ${port} may not be opened: give another with --port`
            : `Serving on port ${port} failed: ${e.message}`;
      reject(new CliError(msg));
    });
    server.listen(port, "127.0.0.1", resolve);
  });
}

/** The options the command takes (src/cli.mjs parseArgs; the usage names every one). */
export const OPTIONS = { flags: ["minify"], values: ["port"] };

/** `ntvp dev [target] [--port 8092] [--minify]`. */
export async function cli(argv) {
  const { parseArgs } = await import("../cli.mjs");
  const { options, positional } = parseArgs(argv, OPTIONS);
  const port = Number(options.port ?? 8092);
  if (!Number.isInteger(port) || port < 1 || port > 65535) fail(`--port takes a port number: ${options.port}`);
  const { root, entry } = project(positional[0]);
  const outDir = path.join(root, "dist");

  let current = null;
  let rebuilds = 0;
  let base = 0;

  async function rebuild() {
    const started = Date.now();
    try {
      const built = await build({
        entry,
        outDir,
        version: base ? base + rebuilds : undefined,
        minify: Boolean(options.minify),
        quiet: true,
      });
      if (!base) base = built.manifest.version;
      current = built;
      log.ok(
        `${built.manifest.id} v${built.manifest.version} ${color.dim(`${(built.size / 1024).toFixed(1)} KB, ${Date.now() - started} ms`)}`,
      );
      for (const f of lint(built.manifest, built.code)) if (f.level === "warning") log.warn(f.message);
    } catch (e) {
      log.error(e.message);
    }
    rebuilds++;
  }

  await rebuild();
  if (!current) return 1;

  const server = createServer((request, response) => {
    if (!current) return response.writeHead(503).end("the plugin does not build");
    response.writeHead(200, { "Content-Type": "application/javascript; charset=utf-8", "Cache-Control": "no-store" });
    response.end(current.code);
    log.info(color.dim(`  ${request.method} ${request.url} → v${current.manifest.version}`));
  });
  await listen(server, port);

  const reversed = await adbReverse(port);
  log.info(
    [
      "",
      `  ${color.bold(`http://127.0.0.1:${port}/${path.basename(current.file)}`)}${reversed ? color.dim("  (adb reverse set up)") : ""}`,
      reversed
        ? color.dim("  Add that URL in the app: Mine → Plugins → Add plugin")
        : color.yellow(`  No device attached: run \`adb reverse tcp:${port} tcp:${port}\` once one is`),
      color.dim('  Every save raises @version, so "Check for updates" picks it up'),
      "",
    ].join("\n"),
  );

  let timer = null;
  const watcher = watch(root, { recursive: true }, (_event, file) => {
    if (!file || /(^|[\\/])(dist|node_modules|\.git)([\\/]|$)/.test(file)) return;
    clearTimeout(timer);
    timer = setTimeout(rebuild, 60);
  });

  await new Promise((resolve) => process.once("SIGINT", resolve));
  clearTimeout(timer);
  watcher.close();
  // Close active keep-alive connections from the app before close(), or Ctrl+C would hang
  server.closeAllConnections();
  server.close();
  log.info("");
  return 0;
}
