// `ntvp dev`: rebuild on every change and serve the plugin to a device.
//
// The app installs a plugin from a URL and updates it when `@version` grows, so the loop is:
// change a file → rebuild with the next version → tap "Check for updates" on the plugin page.
// The served `@version` is the manifest's plus the number of rebuilds, so every rebuild is an
// update to the app while the file on disk keeps its own version.
//
// `adb reverse` points the device's 127.0.0.1:<port> at this computer, so a phone or emulator
// reaches it with no network setup; it is set up again whenever a device appears. The server listens
// on the loopback address only, which is all `adb reverse` connects to and keeps the plugin off the
// network around you.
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

/** Points the device's `127.0.0.1:port` at this computer; false when adb is missing or no device is attached. */
async function adbReverse(port) {
  try {
    const { stdout } = await run("adb", ["devices"]);
    const devices = stdout
      .split(/\r?\n/)
      .slice(1)
      .filter((l) => /\tdevice$/.test(l));
    if (devices.length === 0) return false;
    await run("adb", ["reverse", `tcp:${port}`, `tcp:${port}`]);
    return true;
  } catch {
    return false;
  }
}

/** Starts listening on the loopback address, failing with the reason rather than an unhandled event. */
function listen(server, port) {
  return new Promise((resolve, reject) => {
    server.once("error", (e) => {
      if (e.code === "EADDRINUSE") {
        reject(new CliError(`Port ${port} is already in use (another ntvp dev?): give another with --port`));
      } else if (e.code === "EACCES") {
        reject(new CliError(`Port ${port} may not be opened: give another with --port`));
      } else {
        reject(new CliError(`Serving on port ${port} failed: ${e.message}`));
      }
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
      const warnings = lint(built.manifest, built.code).filter((f) => f.level === "warning");
      log.ok(
        `${built.manifest.id} v${built.manifest.version} ${color.dim(`${(built.size / 1024).toFixed(1)} KB, ${Date.now() - started} ms`)}`,
      );
      for (const w of warnings) log.warn(w.message);
    } catch (e) {
      log.error(e.message);
    }
    rebuilds++;
  }

  await rebuild();
  if (!current) return 1;
  const name = path.basename(current.file);

  const server = createServer((request, response) => {
    if (!current) {
      response.writeHead(503).end("the plugin does not build");
      return;
    }
    // Any path serves the plugin, so the URL in the app never has to change
    response.writeHead(200, {
      "Content-Type": "application/javascript; charset=utf-8",
      "Cache-Control": "no-store",
    });
    response.end(current.code);
    log.info(color.dim(`  ${request.method} ${request.url} → v${current.manifest.version}`));
  });
  await listen(server, port);

  const reversed = await adbReverse(port);
  log.info(
    [
      "",
      `  ${color.bold(`http://127.0.0.1:${port}/${name}`)}${reversed ? color.dim("  (adb reverse set up)") : ""}`,
      reversed
        ? color.dim("  Add that URL in the app: Mine → Plugins → Add plugin")
        : color.yellow("  No device attached: run `adb reverse tcp:" + port + " tcp:" + port + "` once one is"),
      color.dim("  Every save raises @version, so \"Check for updates\" picks it up"),
      "",
    ].join("\n"),
  );

  // Rebuild on any change under the project, debounced (an editor writes a file several times)
  let timer = null;
  const changed = (file) => {
    if (!file || /(^|[\\/])(dist|node_modules|\.git)([\\/]|$)/.test(file)) return;
    clearTimeout(timer);
    timer = setTimeout(rebuild, 60);
  };
  const watcher = watch(root, { recursive: true }, (_event, file) => changed(file));

  // Runs until interrupted. The watcher and the server both keep the event loop alive, so both are
  // closed here: otherwise Ctrl+C would print and then hang
  await new Promise((resolve) => process.once("SIGINT", resolve));
  clearTimeout(timer);
  watcher.close();
  // An app that fetched the plugin may still hold a keep-alive connection, which close() would wait on
  server.closeAllConnections();
  server.close();
  log.info("");
  return 0;
}
