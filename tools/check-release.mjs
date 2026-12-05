// Checks a release before it is built (the release workflow runs it first):
// - the tag is `v` followed by nsh.json's `version`;
// - nsh.json's `version` and `build` (Android's versionCode) are both above those of the previous release tag, since Android refuses an
//   update whose versionCode is not higher than the installed one.
// It also says whether CHANGELOG.md has an entry for the version, which becomes the release notes (tools/release-notes.mjs); without one
// GitHub generates them from the commits, so a missing entry is a warning, not an error.
//
// Usage: node tools/check-release.mjs [tag]   (without a tag, as in a manual run of the workflow, the current version is checked
//                                              against the newest release tag)
import { readFileSync } from "node:fs";
import path from "node:path";
import { main, output, repo } from "./lib/run.mjs";
import { releaseNotes } from "./release-notes.mjs";

/** `1.2.3` → [1, 2, 3]; null when it is not three numbers. */
const parts = (version) => (/^\d+\.\d+\.\d+$/.test(version) ? version.split(".").map(Number) : null);

/** Compares two versions of three numbers. */
const compare = (a, b) => parts(a).reduce((d, n, i) => d || n - parts(b)[i], 0);

main(() => {
  const tag = process.argv[2] || null;
  const { version, build } = JSON.parse(readFileSync(path.join(repo, "nsh.json"), "utf8"));
  if (!parts(version)) throw new Error(`nsh.json's version "${version}" is not MAJOR.MINOR.PATCH`);
  if (!Number.isInteger(build) || build < 1) throw new Error(`nsh.json's build "${build}" is not a positive integer`);
  if (tag && tag !== `v${version}`) throw new Error(`the tag ${tag} does not match nsh.json's version ${version}: tag v${version} instead`);
  // A line of its own, so a manual run of the workflow shows it too
  console.log(releaseNotes(version) ? `CHANGELOG.md has the notes of ${version}` : `CHANGELOG.md has no entry for ${version}: the notes will be generated from the commits`);

  // The newest release tag below this version, with the nsh.json it was built from
  const tags = output("git", ["tag", "--list", "v*"], { cwd: repo })
    .split(/\r?\n/)
    .map((t) => t.trim().slice(1))
    .filter((v) => parts(v) && compare(v, version) < 0)
    .sort(compare);
  const previous = tags.at(-1);
  if (!previous) {
    console.log(`release ${version} (build ${build}), the first one`);
    return;
  }
  const before = JSON.parse(output("git", ["show", `v${previous}:nsh.json`], { cwd: repo }));
  if (!(build > before.build)) {
    throw new Error(`nsh.json's build ${build} must be above ${before.build} of v${previous}, or Android will not install it over that release`);
  }
  console.log(`release ${version} (build ${build}) after ${previous} (build ${before.build})`);
});
