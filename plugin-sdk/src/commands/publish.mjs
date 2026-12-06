// `ntvp publish`: the last checks before a release, and the plugin repository index.
//
//   ntvp publish                 check the project the way a user's app would see it
//   ntvp publish --index <dir>   write/refresh a repository index.json over the built plugins in <dir>
//
// It publishes nothing itself: a plugin is one file served over http(s) (a GitHub repository,
// object storage, your own server), so "publishing" is uploading the file. What this does is tell
// you beforehand what the app would say, and keep an index consistent with the plugin files.
import { existsSync, readFileSync, readdirSync, writeFileSync } from "node:fs";
import path from "node:path";
import { check } from "./check.mjs";
import { manifestLanguages, parseManifest } from "../manifest.mjs";
import { color, fail, humanSize, log } from "../util.mjs";

/** The index format version the app reads (lib/plugin-index.ts INDEX_FORMAT). */
export const INDEX_FORMAT = 2;

/** The built plugin files of a directory, with their manifests; a file that is not one is named. */
function pluginsIn(dir) {
  return readdirSync(dir)
    .filter((f) => f.endsWith(".js"))
    .map((f) => {
      const source = readFileSync(path.join(dir, f), "utf8");
      let manifest;
      try {
        manifest = parseManifest(source);
      } catch (e) {
        fail(`${f} is not a plugin the index can list: ${e.message}`);
      }
      return { file: f, size: Buffer.byteLength(source), manifest, source };
    })
    .sort((a, b) => a.manifest.id.localeCompare(b.manifest.id));
}

/** The index already in `file`, or an empty one; an unreadable one is refused, not overwritten. */
function existingIndex(file) {
  if (!existsSync(file)) return {};
  try {
    return JSON.parse(readFileSync(file, "utf8"));
  } catch (e) {
    // Written over, it would lose the names and URLs written into it by hand
    fail(`${file} is not valid JSON (${e.message}): fix or remove it, and run this again`);
  }
}

/**
 * Writes `<dir>/index.json` listing the plugin files of `dir`, keeping the repository's own name,
 * description and each entry's extra texts (a hand-written `name:en`, a URL pointing elsewhere).
 */
export function writeIndex(dir, { name, description } = {}) {
  const plugins = pluginsIn(dir);
  if (plugins.length === 0) fail(`no built plugin files (*.js) in ${dir}`);
  const file = path.join(dir, "index.json");
  const existing = existingIndex(file);
  const previous = new Map((existing.plugins ?? []).map((e) => [path.basename(String(e.url ?? "")), e]));

  const index = {
    ntvPluginIndex: INDEX_FORMAT,
    name: name ?? existing.name ?? path.basename(path.resolve(dir)),
    ...(description ?? existing.description ? { description: description ?? existing.description } : {}),
    plugins: plugins.map((p) => {
      // The manifest decides; a previous entry's other keys (name:en, a full URL) are kept
      const kept = previous.get(p.file) ?? {};
      return {
        ...kept,
        url: kept.url && !String(kept.url).endsWith(p.file) ? kept.url : p.file,
        name: p.manifest.name,
        provides: p.manifest.provides,
        ...(p.manifest.description ? { description: p.manifest.description } : {}),
      };
    }),
  };
  // Keep the repository's languages in step with the manifests' own suffixed lines, whichever
  // languages those are
  for (const [i, p] of plugins.entries()) {
    for (const language of manifestLanguages(p.source)) {
      const localized = parseManifest(p.source, language);
      if (localized.name !== p.manifest.name) index.plugins[i][`name:${language}`] = localized.name;
      if (localized.description && localized.description !== p.manifest.description) {
        index.plugins[i][`description:${language}`] = localized.description;
      }
    }
  }
  writeFileSync(file, JSON.stringify(index, null, 2) + "\n");
  return { file, index, plugins };
}

/** The options the command takes (src/cli.mjs parseArgs; the usage names every one). */
export const OPTIONS = { flags: ["strict"], values: ["index", "name", "description"] };

/** `ntvp publish [target] [--index <dir>] [--name <text>]`. */
export async function cli(argv) {
  const { parseArgs } = await import("../cli.mjs");
  const { options, positional } = parseArgs(argv, OPTIONS);

  if (options.index !== undefined) {
    const dir = path.resolve(options.index);
    const { file, index, plugins } = writeIndex(dir, { name: options.name, description: options.description });
    log.ok(`${path.relative(process.cwd(), file)} ${color.dim(`(${plugins.length} plugins)`)}`);
    for (const p of plugins) {
      log.info(`  ${p.manifest.id} v${p.manifest.version} ${color.dim(`${p.manifest.provides.join(", ")}, ${humanSize(p.size)}`)}`);
    }
    log.info(
      `\nServe ${color.bold("index.json")} and the plugin files from one directory; users add the index's URL.\n` +
        `Relative URLs in it resolve against the index, so the whole directory can move.`,
    );
    return 0;
  }

  const code = await check({ target: positional[0], strict: Boolean(options.strict) });
  if (code !== 0) return code;
  const { project } = await import("../project.mjs");
  const { build } = await import("./build.mjs");
  const { mkdtempSync, rmSync } = await import("node:fs");
  const os = await import("node:os");
  const { entry } = project(positional[0]);
  const outDir = mkdtempSync(path.join(os.tmpdir(), "ntvp-publish-"));
  let built;
  try {
    built = await build({ entry, outDir, sourcemap: false, quiet: true });
  } finally {
    rmSync(outDir, { recursive: true, force: true });
  }
  const m = built.manifest;
  // What the user is shown when adding it, so it can be read before anyone else reads it
  log.info(
    [
      "",
      color.bold("The app will ask the user:"),
      `  Add “${m.name}”?`,
      `  Version ${m.version} · Provides: ${m.provides.join(", ")}`,
      `  Can access: ${m.hosts.includes("*") ? "any host" : m.hosts.join(", ") || "nothing (it cannot go online)"}`,
      "",
      color.bold("Before publishing:"),
      `  @id is final and will not change: ${m.id}`,
      `  @version is higher than the published one: ${m.version}`,
      "  the file is served over http(s) as UTF-8",
      "  no secrets in the file (they belong in @setting / @field of type secret)",
      "  walked through on a device, from adding it to using it",
      "",
    ].join("\n"),
  );
  return 0;
}
