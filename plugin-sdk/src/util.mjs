// Shared helpers for the ntvp CLI: coloured terminal output, errors that stop a command with a
// clean message (no stack trace), and small path utilities. No external dependency.
import { fileURLToPath } from "node:url";
import path from "node:path";

/** The SDK's own directory (where templates and ntv-plugin.d.ts live). */
export const sdkDir = path.dirname(path.dirname(fileURLToPath(import.meta.url)));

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
