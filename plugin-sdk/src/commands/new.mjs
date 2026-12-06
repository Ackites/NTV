// `ntvp new <name>`: a new plugin project from a template.
//
//   <name>/
//     src/index.ts        the declaration block and the exported extension point
//     test/*.test.mjs     tests through the harness, offline against fixtures/
//     fixtures/           recorded responses (index.json maps each URL to its file)
//     package.json        build / check / test / dev scripts, the SDK as a dev dependency
//     tsconfig.json       ES2023 without DOM or Node, the host's globals typed
//
// Templates live in templates/<capability>/ plus templates/common/; `__ID__`, `__NAME__` and
// `__SDK_VERSION__` are filled in. The project depends on the SDK that made it (`^<its version>`):
// a later major version speaks another plugin API, so a fixed number would install the wrong one.
// `_gitignore` becomes `.gitignore` (npm drops dotfiles named .gitignore from packages).
import { cpSync, existsSync, readdirSync, readFileSync, renameSync, statSync, writeFileSync } from "node:fs";
import path from "node:path";
import { CAPABILITIES } from "../manifest.mjs";
import { color, fail, log, sdkDir } from "../util.mjs";

/** Files whose text gets the placeholders filled in. */
const TEXT = /\.(ts|js|mjs|json|md)$|_gitignore$/;

/** All files under `dir`, recursively. */
function filesUnder(dir) {
  return readdirSync(dir, { withFileTypes: true }).flatMap((e) => {
    const full = path.join(dir, e.name);
    return e.isDirectory() ? filesUnder(full) : [full];
  });
}

/**
 * Creates a project.
 * @param {{ name: string, capability?: string, sdk?: string, dir?: string }} options `sdk` is a
 *   local SDK path to depend on instead of the published package (inside the NTV repository)
 */
export function create({ name, capability = "catalog", sdk, dir }) {
  const id = name
    .toLowerCase()
    .replace(/[^a-z0-9\-_.]+/g, "-")
    .replace(/^-+|-+$/g, "");
  if (!id) fail(`"${name}" gives no usable plugin id (lowercase letters, digits, -, _ and .)`);
  if (!CAPABILITIES.includes(capability)) fail(`--capability is one of ${CAPABILITIES.join(", ")}`);
  const target = path.resolve(dir ?? id);
  if (existsSync(target) && readdirSync(target).length > 0) fail(`${target} already exists and is not empty`);

  const templates = path.join(sdkDir, "templates");
  cpSync(path.join(templates, "common"), target, { recursive: true });
  cpSync(path.join(templates, capability), target, { recursive: true });

  const version = JSON.parse(readFileSync(path.join(sdkDir, "package.json"), "utf8")).version;
  for (const file of filesUnder(target)) {
    if (!TEXT.test(file) || !statSync(file).isFile()) continue;
    const text = readFileSync(file, "utf8")
      .replaceAll("__ID__", id)
      .replaceAll("__NAME__", name)
      .replaceAll("__SDK_VERSION__", version);
    writeFileSync(file, text);
  }
  renameSync(path.join(target, "_gitignore"), path.join(target, ".gitignore"));

  if (sdk) {
    const pkgFile = path.join(target, "package.json");
    const pkg = JSON.parse(readFileSync(pkgFile, "utf8"));
    pkg.devDependencies["ntv-plugin-sdk"] = `file:${path.relative(target, path.resolve(sdk)).replaceAll("\\", "/")}`;
    writeFileSync(pkgFile, JSON.stringify(pkg, null, 2) + "\n");
  }
  return { id, target };
}

/** The options the command takes (src/cli.mjs parseArgs; the usage names every one). */
export const OPTIONS = { values: ["capability", "dir", "sdk"] };

/** `ntvp new <name> [--capability catalog|source|resolver|theme] [--sdk <path>] [--dir <path>]`. */
export async function cli(argv) {
  const { parseArgs } = await import("../cli.mjs");
  const { options, positional } = parseArgs(argv, OPTIONS);
  const name = positional[0];
  if (!name) fail("ntvp new needs a name: ntvp new my-plugin [--capability source]");
  const { id, target } = create({ name, capability: options.capability, sdk: options.sdk, dir: options.dir });
  const where = path.relative(process.cwd(), target) || ".";
  log.ok(`${color.bold(id)} in ${where}`);
  const pm = process.versions.bun ? "bun" : "npm";
  console.log(`\n  cd ${where}\n  ${pm} install\n  ${pm} run check\n  ${pm} test\n`);
  return 0;
}
