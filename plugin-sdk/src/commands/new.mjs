// `ntvp new <name>`: scaffolds a new TypeScript plugin project from templates/common + templates/<capability>.
import { cpSync, existsSync, readdirSync, readFileSync, renameSync, statSync, writeFileSync } from "node:fs";
import path from "node:path";
import { CAPABILITIES } from "../manifest.mjs";
import { color, fail, log, sdkDir } from "../util.mjs";

const TEXT = /\.(ts|js|mjs|json|md)$|_gitignore$/;

/**
 * Creates a plugin project with `__ID__`, `__NAME__`, and `__SDK_VERSION__` placeholders substituted.
 * @param {{ name: string, capability?: string, sdk?: string, dir?: string }} options
 */
export function create({ name, capability = "catalog", sdk, dir }) {
  const id = name.toLowerCase().replace(/[^a-z0-9\-_.]+/g, "-").replace(/^-+|-+$/g, "");
  if (!id) fail(`"${name}" gives no usable plugin id (lowercase letters, digits, -, _ and .)`);
  if (!CAPABILITIES.includes(capability)) fail(`--capability is one of ${CAPABILITIES.join(", ")}`);
  const target = path.resolve(dir ?? id);
  if (existsSync(target) && readdirSync(target).length > 0) fail(`${target} already exists and is not empty`);

  const templates = path.join(sdkDir, "templates");
  cpSync(path.join(templates, "common"), target, { recursive: true });
  cpSync(path.join(templates, capability), target, { recursive: true });

  const { version } = JSON.parse(readFileSync(path.join(sdkDir, "package.json"), "utf8"));
  for (const rel of readdirSync(target, { recursive: true })) {
    const file = path.join(target, rel);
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
