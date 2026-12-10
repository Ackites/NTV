// `ntvp build`: bundles TypeScript or JavaScript sources into the single ES module file the app
// loads, preserving the validated `// ==NTVPlugin==` declaration block as the leading banner.
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import { findBlock, parseManifest } from "../manifest.mjs";
import { stripLiterals } from "../lint.mjs";
import { color, dropTempDir, fail, humanSize, log, tempDir } from "../util.mjs";

/** Largest plugin file the app downloads (lib/plugin-source.ts MAX_SIZE). */
export const MAX_SIZE = 512 * 1024;

/** Replaces the `@version` line of a declaration block. */
export function withVersion(block, version) {
  if (!/^\s*\/\/\s*@version\s/m.test(block)) fail("the declaration block has no @version line to set");
  return block.replace(/^(\s*\/\/\s*@version\s+)\S+/m, `$1${version}`);
}

/**
 * Builds a plugin into `<outDir>/<id>.js` (and optional `.js.map`).
 * @param {{ entry: string, outDir: string, version?: number, minify?: boolean, sourcemap?: boolean, quiet?: boolean }} options
 * @returns {Promise<{ file: string, map: string | null, manifest: object, code: string, size: number }>}
 */
export async function build({ entry, outDir, version, minify = false, sourcemap = false, quiet = false }) {
  const block = findBlock(readFileSync(entry, "utf8"));
  if (!block) {
    fail(
      `${entry} has no // ==NTVPlugin== declaration block: it belongs at the top of the entry file ` +
        "(see docs/plugins/manifest.md)",
    );
  }
  const banner = version !== undefined ? withVersion(block.text, version) : block.text;
  // Validate before bundling so manifest mistakes fail immediately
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
      // QuickJS sandbox runs ES2023; only host globals exist, so all packages must be bundled in
      target: "es2023",
      platform: "neutral",
      packages: "bundle",
      minify,
      // Minifying renames functions and breaks stack traces; without minify names already survive
      // and keepNames would only clutter the output with __name() wrappers
      keepNames: minify,
      legalComments: "none",
      // Keep UTF-8 unescaped: esbuild's default \uXXXX doubles Chinese text size and hurts readability
      charset: "utf8",
      banner: { js: banner },
      // External maps are only emitted for temporary `ntvp test` / `ntvp run` builds (src/stack.mjs)
      sourcemap: sourcemap ? "external" : false,
      sourcesContent: false,
      write: false,
      outfile: outFile,
      logLevel: "silent",
      metafile: true,
    });
  } catch (e) {
    const messages = (e.errors ?? []).map((m) => {
      const where = m.location ? `${m.location.file}:${m.location.line}:${m.location.column}: ` : "";
      const hint = /^(node:|fs$|path$|crypto$|http$)/.test(m.text.match(/"([^"]+)"/)?.[1] ?? "")
        ? "\n    A plugin has no Node or browser APIs: use the host's globals (http, util, crypto, storage; docs/plugins/host-api.md)"
        : "";
      return `  ${where}${m.text}${hint}`;
    });
    fail(`Bundling failed:\n${messages.join("\n") || e.message}`);
  }

  const files = Object.fromEntries(result.outputFiles.map((f) => [path.extname(f.path), f]));
  const code = files[".js"].text;
  const problems = [];
  // The app loads a single module with no loader: remaining static or computed dynamic imports fail
  for (const m of code.matchAll(/^\s*(?:import|export)[^;\n]*?\bfrom\s*["']([^"']+)["']/gm)) {
    problems.push(`it still imports "${m[1]}": a plugin is a single file, so the code has to be bundled in`);
  }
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
    log.ok(`${path.relative(process.cwd(), outFile)} ${color.dim(`(${manifest.id} v${manifest.version}, ${humanSize(size)})`)}`);
  }
  return { file: outFile, map: mapFile, manifest, code, size };
}

/** Builds into a temporary directory, runs `fn(built)` when given, and removes the directory afterwards. */
export async function withBuiltPlugin(prefix, options, fn) {
  const outDir = tempDir(prefix);
  try {
    const built = await build({ ...options, outDir, quiet: true });
    return fn ? await fn(built) : built;
  } finally {
    dropTempDir(outDir);
  }
}

/** The options the command takes (src/cli.mjs parseArgs; the usage names every one). */
export const OPTIONS = { flags: ["minify"], values: ["out", "version"] };

/** `ntvp build [target]`. */
export async function cli(argv) {
  const { parseArgs } = await import("../cli.mjs");
  const { project } = await import("../project.mjs");
  const { options, positional } = parseArgs(argv, OPTIONS);
  const { root, entry } = project(positional[0]);
  await build({
    entry,
    outDir: options.out ? path.resolve(options.out) : path.join(root, "dist"),
    version: options.version ? Number(options.version) : undefined,
    minify: Boolean(options.minify),
  });
  return 0;
}
