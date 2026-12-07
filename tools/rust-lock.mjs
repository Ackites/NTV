// The version of every Rust dependency the app ships, kept in the repository as Cargo.lock at its root.
//
// nsh builds the crates of nsh.json "rust" in a Cargo workspace it generates in .nsh/rust/ (gitignored), and that workspace's Cargo.lock
// decides the versions: the crates' own ext/*/Cargo.lock files only count when a crate is built alone (cargo test, clippy), as Cargo reads
// the lock of the workspace it builds and no other. Without a .nsh/rust/Cargo.lock (a fresh clone, a deleted .nsh/, every CI run) nsh
// resolves the newest compatible versions, so a build could ship dependencies nobody tested and one tag built twice could differ.
// Cargo.lock is that lock without nsh's own runner packages (nsh-app-*: nsh generates them and Cargo adds their entries again); put in
// .nsh/rust/ before nsh builds, it keeps every version. nsh 0.8.1 has no setting for this and reads no Cargo.lock beside nsh.json; once it
// does, this script goes. See "The app's Rust lock" in docs/development.md.
//
// Usage: node tools/rust-lock.mjs            puts Cargo.lock in .nsh/rust/ (nothing to do when the versions there are its own already)
//        node tools/rust-lock.mjs --check    fails when the versions in .nsh/rust/Cargo.lock differ from Cargo.lock's, listing them
//        node tools/rust-lock.mjs --save     writes .nsh/rust/Cargo.lock's versions to Cargo.lock, after a deliberate dependency change
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import { parseArgs } from "node:util";
import { isMain, main, repo } from "./lib/run.mjs";

/** The lock kept in the repository. */
const KEPT = path.join(repo, "Cargo.lock");
/** The lock of the workspace nsh builds the app in. */
const BUILT = path.join(repo, ".nsh", "rust", "Cargo.lock");
/** crates.io, where most packages come from: their versions are shown alone, those of any other source with the source. */
const CRATES_IO = "registry+https://github.com/rust-lang/crates.io-index";

/** What Cargo.lock starts with instead of Cargo's own two comment lines. */
const HEADER = [
  "# The version of every Rust dependency the app ships: the Cargo.lock of the workspace nsh builds the app in (.nsh/rust/), without",
  "# nsh's own runner packages. node tools/rust-lock.mjs puts it in place, and --save writes it after a deliberate dependency change;",
  '# it is not edited by hand. See "The app\'s Rust lock" in docs/development.md.',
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

/** Puts Cargo.lock in .nsh/rust/, where nsh then keeps its versions; false when the versions there are its own already (left as they are). */
export function applyLock() {
  const kept = readKept();
  if (existsSync(BUILT) && differences(kept, readFileSync(BUILT, "utf8")).length === 0) return false;
  mkdirSync(path.dirname(BUILT), { recursive: true });
  writeFileSync(BUILT, kept);
  return true;
}

/** Throws, listing them, when the versions nsh builds with differ from Cargo.lock's; returns how many it compared (a crate can have several). */
export function checkLock() {
  const kept = readKept();
  if (!existsSync(BUILT)) throw new Error(".nsh/rust/Cargo.lock is missing: run node tools/rust-lock.mjs, then nsh check");
  const changed = differences(kept, readFileSync(BUILT, "utf8"));
  if (changed.length) {
    throw new Error(
      `the Rust dependencies nsh builds with differ from Cargo.lock (Cargo.lock → .nsh/rust/Cargo.lock):\n  ${changed.join("\n  ")}\n` +
        "after a deliberate change, test it and run node tools/rust-lock.mjs --save; otherwise node tools/rust-lock.mjs puts Cargo.lock back",
    );
  }
  return [...versionsOf(kept).values()].reduce((count, versions) => count + versions.length, 0);
}

/** Writes .nsh/rust/Cargo.lock to Cargo.lock without nsh's runner packages; returns how many packages it keeps. */
export function saveLock() {
  if (!existsSync(BUILT)) throw new Error(".nsh/rust/Cargo.lock is missing: run nsh check first");
  const [head, ...rest] = blocksOf(readFileSync(BUILT, "utf8"));
  const packages = rest.filter((block) => !isRunner(block));
  const lines = [...HEADER, ...head.split("\n").filter((line) => !line.startsWith("#"))];
  writeFileSync(KEPT, `${[lines.join("\n"), ...packages].join("\n\n")}\n`);
  return packages.length;
}

if (isMain(import.meta.url)) {
  main(() => {
    const { values } = parseArgs({ options: { check: { type: "boolean" }, save: { type: "boolean" } } });
    if (values.check && values.save) throw new Error("--check or --save, not both");
    if (values.save) console.log(`.nsh/rust/Cargo.lock → Cargo.lock (${saveLock()} packages)`);
    else if (values.check) console.log(`${checkLock()} Rust dependencies at the versions of Cargo.lock`);
    else console.log(applyLock() ? "Cargo.lock → .nsh/rust/Cargo.lock: nsh builds with its versions" : ".nsh/rust/ has the versions of Cargo.lock already");
  });
}
