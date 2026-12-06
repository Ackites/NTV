// `ntvp build`: TypeScript (or JavaScript) sources → the single ES module file the app subscribes to.
//
// A plugin is one file to the app, so the whole project is bundled with esbuild into one ES module.
// The declaration block is not part of the code: it is read from the entry, validated, and written
// back as the first lines of the output (esbuild drops ordinary comments), with `@version` replaced
// when asked. The output is then checked the way the app would reject it: nothing left to import,
// and not over the size the app accepts.
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import { findBlock, parseManifest } from "../manifest.mjs";
import { stripLiterals } from "../lint.mjs";
import { color, fail, humanSize, log } from "../util.mjs";
/**
 * The largest plugin file the app downloads (lib/plugin-source.ts MAX_SIZE). The app checks it in
 * bytes when downloading and in string length when a script is pasted; the build checks UTF-8 bytes,
 * which are never fewer than the length, so a plugin that builds passes both.
 */
export const MAX_SIZE = 512 * 1024;

/** Replaces the `@version` line of a declaration block. */
export function withVersion(block, version) {
  if (!/^\s*\/\/\s*@version\s/m.test(block)) fail("the declaration block has no @version line to set");
  return block.replace(/^(\s*\/\/\s*@version\s+)\S+/m, `$1${version}`);
}

/**
 * Builds a plugin.
 * @param {{ entry: string, outDir: string, version?: number, minify?: boolean, sourcemap?: boolean, quiet?: boolean }} options
 *   the output is `<outDir>/<id>.js` (and `.js.map`)
 * @returns {Promise<{ file: string, map: string | null, manifest: object, code: string, size: number }>}
 */
export async function build({ entry, outDir, version, minify = false, sourcemap = false, quiet = false }) {
  const source = readFileSync(entry, "utf8");
  const block = findBlock(source);
  if (!block) {
    fail(
      `${entry} has no // ==NTVPlugin== declaration block: it belongs at the top of the entry file ` +
        "(see docs/plugins/manifest.md)",
    );
  }
  let banner = block.text;
  if (version !== undefined) banner = withVersion(banner, version);
  // Validated before bundling: a wrong manifest is the common mistake and needs no wait
  const manifest = parseManifest(banner);

  const esbuild = await import("esbuild");
  const outFile = path.join(outDir, `${manifest.id}.js`);
  mkdirSync(path.dirname(outFile), { recursive: true });

  let result;
  try {
    result = await esbuild.build({
      entryPoints: [entry],
      bundle: true,
      format: "esm",
      // The sandbox is QuickJS with ES2023 (the same engine nsh runs the UI with)
      target: "es2023",
      platform: "neutral",
      // Only the host's globals exist, so nothing may be left for a loader to resolve
      packages: "bundle",
      minify,
      // Minifying renames functions, which would turn a failure's stack into nonsense in the app
      // log; keepNames restores them. Without minify the names survive anyway, and keepNames would
      // only wrap every function in a __name() call that makes the output harder to read
      keepNames: minify,
      legalComments: "none",
      // Text stays as written: esbuild's default escapes every non-ASCII character (\u4E2D), which
      // doubles the size of Chinese text and leaves it unreadable in the plugin file. The app decodes
      // a plugin as UTF-8, and the built-in plugins are written with their Chinese as is
      charset: "utf8",
      banner: { js: banner },
      // Only for the builds `ntvp test` / `ntvp run` make in a temporary directory, to map a failure's
      // stack back to the sources (src/stack.mjs); `ntvp build` writes the plugin file alone
      sourcemap: sourcemap ? "external" : false,
      sourcesContent: false,
      write: false,
      outfile: outFile,
      logLevel: "silent",
      metafile: true,
    });
  } catch (e) {
    const messages = (e.errors ?? []).map((m) => {
      const where = m.location ? `${m.location.file}:${m.location.line}:${m.location.column}` : "";
      const hint = /^(node:|fs$|path$|crypto$|http$)/.test(m.text.match(/"([^"]+)"/)?.[1] ?? "")
        ? "\n    A plugin has no Node or browser APIs: use the host's globals (http, util, crypto, storage; docs/plugins/host-api.md)"
        : "";
      return `  ${where ? where + ": " : ""}${m.text}${hint}`;
    });
    fail(`Bundling failed:\n${messages.join("\n") || e.message}`);
  }

  const files = Object.fromEntries(result.outputFiles.map((f) => [path.extname(f.path), f]));
  const code = files[".js"].text;
  const problems = [];
  // The app loads one file: anything still imported would fail as "could not load module"
  for (const m of code.matchAll(/^\s*(?:import|export)[^;\n]*?\bfrom\s*["']([^"']+)["']/gm)) {
    problems.push(`it still imports "${m[1]}": a plugin is a single file, so the code has to be bundled in`);
  }
  // esbuild bundles an import() of a path it can resolve, so one still in the output loads at run
  // time, which the sandbox cannot (`import(name)` with a computed name: esbuild leaves it, quietly).
  // Looked for with the literals blanked, so the words in a string or a comment do not count
  if (/(?<![.\w$])import\s*\(/.test(stripLiterals(code))) {
    problems.push("it uses an import() that is not bundled (a computed module name), which the sandbox cannot load");
  }
  if (problems.length > 0) fail(`The built plugin would not load:\n${problems.map((p) => "  " + p).join("\n")}`);

  const size = Buffer.byteLength(code);
  if (size > MAX_SIZE) {
    fail(
      `The built plugin is ${humanSize(size)}, over the ${humanSize(MAX_SIZE)} the app accepts: ` +
        "drop a dependency, or build with --minify",
    );
  }

  writeFileSync(outFile, code);
  const mapFile = files[".map"] ? outFile + ".map" : null;
  if (mapFile) writeFileSync(mapFile, files[".map"].text);

  if (!quiet) {
    log.ok(
      `${path.relative(process.cwd(), outFile)} ${color.dim(`(${manifest.id} v${manifest.version}, ${humanSize(size)})`)}`,
    );
  }
  return { file: outFile, map: mapFile, manifest, code, size };
}

/** The options the command takes (src/cli.mjs parseArgs; the usage names every one). */
export const OPTIONS = { flags: ["minify"], values: ["out", "version"] };

/** `ntvp build [target]`. */
export async function cli(argv) {
  const { parseArgs } = await import("../cli.mjs");
  const { project } = await import("../project.mjs");
  const { options, positional } = parseArgs(argv, OPTIONS);
  const { root, entry } = project(positional[0]);
  const outDir = options.out ? path.resolve(options.out) : path.join(root, "dist");
  await build({
    entry,
    outDir,
    version: options.version ? Number(options.version) : undefined,
    minify: Boolean(options.minify),
  });
  return 0;
}
