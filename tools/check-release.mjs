// Validates release version/build numbers against the previous git tag and reports CHANGELOG status.
//
// Usage: node tools/check-release.mjs [tag]
import { readFileSync } from "node:fs";
import path from "node:path";
import { main, output, repo } from "./lib/run.mjs";
import { releaseNotes } from "./release-notes.mjs";

const parts = (version) => (/^\d+\.\d+\.\d+$/.test(version) ? version.split(".").map(Number) : null);
const compare = (a, b) => parts(a).reduce((d, n, i) => d || n - parts(b)[i], 0);

main(() => {
  const tag = process.argv[2] || null;
  const { version, build } = JSON.parse(readFileSync(path.join(repo, "nsh.json"), "utf8"));
  if (!parts(version)) throw new Error(`nsh.json's version "${version}" is not MAJOR.MINOR.PATCH`);
  if (!Number.isInteger(build) || build < 1) throw new Error(`nsh.json's build "${build}" is not a positive integer`);
  if (tag && tag !== `v${version}`) throw new Error(`the tag ${tag} does not match nsh.json's version ${version}: tag v${version} instead`);
  console.log(releaseNotes(version) ? `CHANGELOG.md has the notes of ${version}` : `CHANGELOG.md has no entry for ${version}: the notes will be generated from the commits`);

  const previous = output("git", ["tag", "--list", "v*"], { cwd: repo })
    .split(/\r?\n/)
    .map((t) => t.trim().slice(1))
    .filter((v) => parts(v) && compare(v, version) < 0)
    .sort(compare)
    .at(-1);
  if (!previous) return console.log(`release ${version} (build ${build}), the first one`);
  const before = JSON.parse(output("git", ["show", `v${previous}:nsh.json`], { cwd: repo }));
  if (!(build > before.build)) {
    throw new Error(`nsh.json's build ${build} must be above ${before.build} of v${previous}, or Android will not install it over that release`);
  }
  console.log(`release ${version} (build ${build}) after ${previous} (build ${before.build})`);
});
