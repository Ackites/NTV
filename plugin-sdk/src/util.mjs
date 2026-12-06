// Shared helpers for the ntvp CLI: coloured terminal output, errors that stop a command with a
// clean message (no stack trace), and small path utilities. No external dependency.
import { fileURLToPath } from "node:url";
import { mkdtempSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";

/** The SDK's own directory (where templates and ntv-plugin.d.ts live). */
export const sdkDir = path.dirname(path.dirname(fileURLToPath(import.meta.url)));

const temporary = new Set();
let cleanupHooked = false;

/**
 * A fresh temporary directory removed when the process exits. `ntvp run` and the test harness build
 * into one on every call; left behind they pile up (a long test run makes hundreds). Named with
 * `prefix`, so a leak is still traceable to its source.
 */
export function tempDir(prefix) {
  const dir = mkdtempSync(path.join(os.tmpdir(), `${prefix}-`));
  temporary.add(dir);
  if (!cleanupHooked) {
    cleanupHooked = true;
    // On exit only: no signal handler, since the harness runs inside the user's test process and
    // must not change what Ctrl+C does there (an interrupted run may leave its directory behind)
    process.once("exit", () => {
      for (const d of temporary) rmSync(d, { recursive: true, force: true });
      temporary.clear();
    });
  }
  return dir;
}

/** Removes a directory from the sweep and deletes it now (for a command that is done with it early). */
export function dropTempDir(dir) {
  temporary.delete(dir);
  rmSync(dir, { recursive: true, force: true });
}

/** A command failure with a message meant for the user (printed without a stack trace). */
export class CliError extends Error {}

/** Stops the current command with a user-facing message. */
export function fail(message) {
  throw new CliError(message);
}

const tty = process.stdout.isTTY && !process.env.NO_COLOR;
const paint = (code) => (s) => (tty ? `\x1b[${code}m${s}\x1b[0m` : String(s));
export const color = {
  bold: paint("1"),
  dim: paint("2"),
  red: paint("31"),
  green: paint("32"),
  yellow: paint("33"),
  cyan: paint("36"),
};

export const log = {
  info: (m) => console.log(m),
  step: (m) => console.log(color.cyan("›") + " " + m),
  ok: (m) => console.log(color.green("✓") + " " + m),
  warn: (m) => console.warn(color.yellow("!") + " " + m),
  error: (m) => console.error(color.red("✗") + " " + m),
};

/** Human-readable byte size. */
export function humanSize(bytes) {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / 1024 / 1024).toFixed(2)} MB`;
}
