// Keeps the repository's root Cargo.lock in sync with nsh's generated workspaces (.nsh/rust-describe
// and .nsh/rust). Cargo ignores ext/*/Cargo.lock when building those workspaces, so without copying
// this lock in first every fresh clone/CI run would drift to newer crates; generated `nsh-app-*`
// runner entries are stripped on --save. Once nsh reads a root Cargo.lock directly, this script goes.
//
// Usage: node tools/rust-lock.mjs           copy Cargo.lock into nsh workspaces
//        node tools/rust-lock.mjs --check   fail if any workspace differs from Cargo.lock
//        node tools/rust-lock.mjs --save    write workspace lock back to Cargo.lock (stripping nsh-app-* runners)
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import { parseArgs } from "node:util";
import { isMain, main, repo } from "./lib/run.mjs";

const KEPT = path.join(repo, "Cargo.lock");
const WORKSPACES = ["rust-describe", "rust"];
const builtPath = (workspace) => path.join(repo, ".nsh", workspace, "Cargo.lock");
const CRATES_IO = "registry+https://github.com/rust-lang/crates.io-index";

const HEADER = [
  "# The version of every Rust dependency the app ships: the Cargo.lock of the workspaces nsh builds the app in (.nsh/rust-describe/",
  "# and .nsh/rust/), without nsh's own runner packages. node tools/rust-lock.mjs puts it in place, and --save writes it after a",
  '# deliberate dependency change; it is not edited by hand. See "The app\'s Rust lock" in docs/development.md.',
];

const blocksOf = (text) => text.replace(/\r\n/g, "\n").trim().split(/\n{2,}/);
const isRunner = (block) => block.startsWith("[[package]]") && /^name = "nsh-app-/m.test(block);

/** Map of crate name -> sorted version strings for non-path (registry/git) packages. */
function versionsOf(text) {
  const byName = new Map();
  for (const block of blocksOf(text)) {
    const source = /^source = "([^"]+)"$/m.exec(block)?.[1];
    if (!block.startsWith("[[package]]") || !source) continue;
    const name = /^name = "([^"]+)"$/m.exec(block)[1];
    const version = /^version = "([^"]+)"$/m.exec(block)[1];
    byName.set(name, [...(byName.get(name) ?? []), source === CRATES_IO ? version : `${version} (${source})`].sort());
  }
  return byName;
}

/** Crates whose versions differ between two lockfile texts. */
function differences(kept, built) {
  const [a, b] = [versionsOf(kept), versionsOf(built)];
  return [...new Set([...a.keys(), ...b.keys()])]
    .sort()
    .filter((name) => String(a.get(name)) !== String(b.get(name)))
    .map((name) => `${name} ${a.get(name)?.join(" / ") ?? "(none)"} → ${b.get(name)?.join(" / ") ?? "(none)"}`);
}

function readKept() {
  if (!existsSync(KEPT)) throw new Error("Cargo.lock is missing at the repository root");
  return readFileSync(KEPT, "utf8");
}

/** Copies Cargo.lock into nsh workspaces whose versions differ; returns whether any changed. */
export function applyLock() {
  const kept = readKept();
  let updated = false;
  for (const workspace of WORKSPACES) {
    const built = builtPath(workspace);
    if (existsSync(built) && differences(kept, readFileSync(built, "utf8")).length === 0) continue;
    mkdirSync(path.dirname(built), { recursive: true });
    writeFileSync(built, kept);
    updated = true;
  }
  return updated;
}

/** Throws if any existing nsh workspace diverges from Cargo.lock; returns locked crate count. */
export function checkLock() {
  const kept = readKept();
  const present = WORKSPACES.filter((w) => existsSync(builtPath(w)));
  if (present.length === 0) {
    throw new Error(".nsh/rust-describe/Cargo.lock and .nsh/rust/Cargo.lock are missing: run node tools/rust-lock.mjs, then nsh check");
  }
  for (const workspace of present) {
    const changed = differences(kept, readFileSync(builtPath(workspace), "utf8"));
    if (changed.length) {
      throw new Error(
        `the Rust dependencies nsh builds with differ from Cargo.lock (Cargo.lock → .nsh/${workspace}/Cargo.lock):\n  ${changed.join("\n  ")}\n` +
          "after a deliberate change, test it and run node tools/rust-lock.mjs --save; otherwise node tools/rust-lock.mjs puts Cargo.lock back",
      );
    }
  }
  return [...versionsOf(kept).values()].reduce((count, versions) => count + versions.length, 0);
}

/** Saves an updated workspace lockfile back to Cargo.lock (without nsh-app-* runners) and syncs both workspaces. */
export function saveLock() {
  const present = WORKSPACES.map((workspace) => ({ workspace, file: builtPath(workspace) })).filter(({ file }) => existsSync(file));
  if (present.length === 0) throw new Error(".nsh/rust-describe/Cargo.lock is missing: run nsh check first");
  const kept = existsSync(KEPT) ? readFileSync(KEPT, "utf8") : null;
  const changed = kept ? present.filter(({ file }) => differences(kept, readFileSync(file, "utf8")).length > 0) : present;
  const source = changed[0] ?? present[0];
  for (const other of changed.slice(1)) {
    const diff = differences(readFileSync(source.file, "utf8"), readFileSync(other.file, "utf8"));
    if (diff.length) {
      throw new Error(
        `.nsh/${source.workspace}/Cargo.lock and .nsh/${other.workspace}/Cargo.lock disagree:\n  ${diff.join("\n  ")}\n` +
          "update dependencies in .nsh/rust-describe/ only, or delete .nsh/rust/Cargo.lock before --save",
      );
    }
  }
  const [head, ...rest] = blocksOf(readFileSync(source.file, "utf8"));
  const packages = rest.filter((block) => !isRunner(block));
  const lines = [...HEADER, ...head.split("\n").filter((line) => !line.startsWith("#"))];
  writeFileSync(KEPT, `${[lines.join("\n"), ...packages].join("\n\n")}\n`);
  applyLock();
  return { count: packages.length, workspace: source.workspace };
}

if (isMain(import.meta.url)) {
  main(() => {
    const { values } = parseArgs({ options: { check: { type: "boolean" }, save: { type: "boolean" } } });
    if (values.check && values.save) throw new Error("--check or --save, not both");
    if (values.save) {
      const { count, workspace } = saveLock();
      console.log(`.nsh/${workspace}/Cargo.lock → Cargo.lock (${count} packages)`);
    } else if (values.check) console.log(`${checkLock()} Rust dependencies at the versions of Cargo.lock`);
    else console.log(applyLock() ? "Cargo.lock → .nsh/rust-describe/ and .nsh/rust/: nsh builds with its versions" : ".nsh/ workspaces have the versions of Cargo.lock already");
  });
}
