// `ntvp publish`: pre-release verification and repository `index.json` generation.
import { existsSync, readFileSync, readdirSync, writeFileSync } from "node:fs";
import path from "node:path";
import { check } from "./check.mjs";
import { manifestLanguages, parseManifest } from "../manifest.mjs";
import { color, fail, humanSize, log } from "../util.mjs";

/** The index format version the app reads (lib/plugin-index.ts INDEX_FORMAT). */
export const INDEX_FORMAT = 2;

/** Built plugin files in `dir` with parsed manifests; fails naming any invalid `.js` file. */
function pluginsIn(dir) {
  return readdirSync(dir)
    .filter((f) => f.endsWith(".js"))
    .map((f) => {
      const source = readFileSync(path.join(dir, f), "utf8");
      try {
        return { file: f, size: Buffer.byteLength(source), manifest: parseManifest(source), source };
      } catch (e) {
        fail(`${f} is not a plugin the index can list: ${e.message}`);
      }
    })
    .sort((a, b) => a.manifest.id.localeCompare(b.manifest.id));
}

/** Reads an existing index file or returns `{}`; refuses malformed JSON rather than overwriting. */
function existingIndex(file) {
  if (!existsSync(file)) return {};
  try {
    return JSON.parse(readFileSync(file, "utf8"));
  } catch (e) {
    fail(`${file} is not valid JSON (${e.message}): fix or remove it, and run this again`);
  }
}

/**
 * Writes `<dir>/index.json` listing the plugin files of `dir`, preserving manual fields
 * (repository name/description, custom URLs, extra localized keys) while updating from manifests.
 */
export function writeIndex(dir, { name, description } = {}) {
  const plugins = pluginsIn(dir);
  if (plugins.length === 0) fail(`no built plugin files (*.js) in ${dir}`);
  const file = path.join(dir, "index.json");
  const existing = existingIndex(file);
  const previous = new Map((existing.plugins ?? []).map((e) => [path.basename(String(e.url ?? "")), e]));

  const desc = description ?? existing.description;
  const index = {
    ntvPluginIndex: INDEX_FORMAT,
    name: name ?? existing.name ?? path.basename(path.resolve(dir)),
    ...(desc ? { description: desc } : {}),
    plugins: plugins.map((p) => {
      const kept = previous.get(p.file) ?? {};
      const entry = {
        ...kept,
        url: kept.url && !String(kept.url).endsWith(p.file) ? kept.url : p.file,
        name: p.manifest.name,
        provides: p.manifest.provides,
        ...(p.manifest.description ? { description: p.manifest.description } : {}),
      };
      for (const language of manifestLanguages(p.source)) {
        const localized = parseManifest(p.source, language);
        if (localized.name !== p.manifest.name) entry[`name:${language}`] = localized.name;
        if (localized.description && localized.description !== p.manifest.description) {
          entry[`description:${language}`] = localized.description;
        }
      }
      return entry;
    }),
  };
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
    const { file, plugins } = writeIndex(path.resolve(options.index), { name: options.name, description: options.description });
    log.ok(`${path.relative(process.cwd(), file)} ${color.dim(`(${plugins.length} plugins)`)}`);
    for (const p of plugins) {
      log.info(`  ${p.manifest.id} v${p.manifest.version} ${color.dim(`${p.manifest.provides.join(", ")}, ${humanSize(p.size)}`)}`);
    }
    log.info(
      `\nServe ${color.bold("index.json")} and the plugin files from one directory; users add the index's URL.\n` +
        "Relative URLs in it resolve against the index, so the whole directory can move.",
    );
    return 0;
  }

  const { manifest: m } = await check({ target: positional[0], strict: Boolean(options.strict) });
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
