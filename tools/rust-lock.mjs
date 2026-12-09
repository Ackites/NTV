// The version of every Rust dependency the app ships, kept in the repository as Cargo.lock at its root.
//
// nsh builds the crates of nsh.json "rust" in generated Cargo workspaces under .nsh/ (gitignored): .nsh/rust-describe/ for `nsh check`,
// `nsh build` and `nsh package` (what ships), and .nsh/rust/ for `nsh test`, `nsh dev` and `nsh run`. Each workspace's Cargo.lock decides
// the versions it builds with: the crates' own ext/*/Cargo.lock files only count when a crate is built alone (cargo test, clippy), as
// Cargo reads the lock of the workspace it builds and no other. Without those lock files (a fresh clone, a deleted .nsh/, every CI run)
// nsh resolves the newest compatible versions, so a build could ship dependencies nobody tested and one tag built twice could differ.
// Cargo.lock is that lock without nsh's own runner packages (nsh-app-*: nsh generates them and Cargo adds their entries again); put in
// both workspaces before nsh builds, it keeps every version. nsh 0.9.0 has no setting for this and reads no Cargo.lock beside nsh.json;
// once it does, this script goes. See "The app's Rust lock" in docs/development.md.
//
// Usage: node tools/rust-lock.mjs            puts Cargo.lock in nsh's workspaces (nothing to do when their versions are its own already)
//        node tools/rust-lock.mjs --check    fails when any workspace's Cargo.lock differs from Cargo.lock's, listing them
//        node tools/rust-lock.mjs --save     writes the updated workspace Cargo.lock's versions to Cargo.lock and syncs both workspaces
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import { parseArgs } from "node:util";
import { isMain, main, repo } from "./lib/run.mjs";

/** The lock kept in the repository. */
const KEPT = path.join(repo, "Cargo.lock");
/** The generated workspaces nsh builds the app in: rust-describe (check, build, package) and rust (test, dev, run). */
const WORKSPACES = ["rust-describe", "rust"];
/** The Cargo.lock of one generated workspace. */
const builtPath = (workspace) => path.join(repo, ".nsh", workspace, "Cargo.lock");
/** crates.io, where most packages come from: their versions are shown alone, those of any other source with the source. */
const CRATES_IO = "registry+https://github.com/rust-lang/crates.io-index";

/** What Cargo.lock starts with instead of Cargo's own two comment lines. */
const HEADER = [
  "# The version of every Rust dependency the app ships: the Cargo.lock of the workspaces nsh builds the app in (.nsh/rust-describe/",
  "# and .nsh/rust/), without nsh's own runner packages. node tools/rust-lock.mjs puts it in place, and --save writes it after a",
  '# deliberate dependency change; it is not edited by hand. See "The app\'s Rust lock" in docs/development.md.',
];

/** The blocks of a Cargo.lock, which blank lines separate: the header, then one per [[package]]. */
const blocksOf = (text) => text.replace(/\r\n/g, "\n").trim().split(/\n{2,}/);

/** Whether a block is a package of nsh's runner, which nsh generates (and Cargo adds to the lock again). */
const isRunner = (block) => block.startsWith("[[package]]") && /^name = "nsh-app-/m.test(block);

/** The versions of the packages that come from a registry or Git, by name; path packages (the app's crates, nsh's runner) have none to keep. */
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

/** The crates whose versions differ between two locks, one line each: `name 1.0.0 → 1.0.1`. */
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

/** Puts Cargo.lock in nsh's workspaces, where nsh then keeps its versions; false when all of them have its versions already. */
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

/** Throws, listing them, when any existing workspace's versions differ from Cargo.lock's; returns how many it compared. */
export function checkLock() {
  const kept = readKept();
  const present = WORKSPACES.filter((workspace) => existsSync(builtPath(workspace)));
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

/** Writes the updated workspace's Cargo.lock to Cargo.lock without nsh's runner packages and syncs the other workspace. */
export function saveLock() {
  const present = WORKSPACES.map((workspace) => ({ workspace, file: builtPath(workspace) })).filter(({ file }) => existsSync(file));
  if (present.length === 0) throw new Error(".nsh/rust-describe/Cargo.lock is missing: run nsh check first");
  const kept = existsSync(KEPT) ? readFileSync(KEPT, "utf8") : null;
  const changed = kept ? present.filter(({ file }) => differences(kept, readFileSync(file, "utf8")).length > 0) : present;
  const source = changed.length > 0 ? changed[0] : present[0];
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
