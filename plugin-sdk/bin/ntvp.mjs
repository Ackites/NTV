#!/usr/bin/env node
// The ntvp entry point. Node 22+ or Bun.
import { CliError, log } from "../src/util.mjs";
import { main } from "../src/cli.mjs";

try {
  process.exitCode = await main(process.argv.slice(2));
} catch (e) {
  if (e instanceof CliError) {
    log.error(e.message);
    process.exitCode = 1;
  } else {
    throw e;
  }
}
