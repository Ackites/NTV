// Generates the third-party notices from what the Android app ships: THIRD_PARTY_NOTICES.md (the list, for readers of the repository)
// and assets/licenses.json (the list with every license text, shown in the app under About → Open source licenses).
//
// - Rust crates: the dependency graph nsh compiles into the app, read with cargo metadata from the runner workspace nsh generates in
//   .nsh/rust-describe (so run `nsh check` first), for aarch64-linux-android and normal dependencies only. Each crate's own license and notice
//   files come along; a crate shipping none gets the standard text of its license (for `A OR B`, the first one in PREFERRED).
//   nsh resolves that workspace's lock file itself, so the list can change between machines and over time: the release build runs
//   this script again, so an APK always carries the list of what it was built from.
// - Android libraries: the Maven artifacts in ext/ntv-player/android/maven/maven.json, with the license of their group (MAVEN below:
//   a new group stops the script until its license is checked and added) and the license and notice files packed in them, plus
//   Media3's FFmpeg decoder built in this repository.
// - Native libraries: FFmpeg, libass with what it links, libc++ and the Rust standard library (native() below), with their upstream
//   license files kept in tools/licenses/ next to the standard texts.
//
// Usage: node tools/licenses.mjs
import { existsSync, readdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import path from "node:path";
import { DECODERS, FFMPEG_TAG, MEDIA3_VERSION } from "../ext/ntv-player/android/ffmpeg/build.mjs";
import { isMain, main, output, repo } from "./lib/run.mjs";
import { unzip } from "./lib/zip.mjs";

const JSON_OUT = path.join(repo, "assets", "licenses.json");
const MD_OUT = path.join(repo, "THIRD_PARTY_NOTICES.md");
const TEXTS = path.join(repo, "tools", "licenses");
const ANDROID = path.join(repo, "ext", "ntv-player", "android");
/** The ABI whose dependency graph is listed: the others differ only in platform crates of the same projects. */
const TARGET = "aarch64-linux-android";
/** Under `A OR B` the first of these that is offered is the one whose standard text is shown. */
const PREFERRED = ["Apache-2.0", "MIT", "BSD-3-Clause", "MPL-2.0", "CC0-1.0"];

/** The license of each Maven group (the POMs are not kept), longest prefix first. */
const MAVEN = [
  ["androidx.media3", "Apache-2.0", "https://github.com/androidx/media"],
  ["androidx.", "Apache-2.0", "https://developer.android.com/jetpack/androidx"],
  ["com.google.guava", "Apache-2.0", "https://github.com/google/guava"],
  ["com.google.code.findbugs", "Apache-2.0", "https://github.com/findbugsproject/findbugs"],
  ["com.google.errorprone", "Apache-2.0", "https://github.com/google/error-prone"],
  ["com.google.j2objc", "Apache-2.0", "https://github.com/google/j2objc"],
  ["com.squareup.okhttp3", "Apache-2.0", "https://github.com/square/okhttp"],
  ["com.squareup.okio", "Apache-2.0", "https://github.com/square/okio"],
  ["org.jetbrains.kotlinx", "Apache-2.0", "https://github.com/Kotlin/kotlinx.coroutines"],
  ["org.jetbrains.kotlin", "Apache-2.0", "https://github.com/JetBrains/kotlin"],
  ["org.jetbrains", "Apache-2.0", "https://github.com/JetBrains/java-annotations"],
  // Its own text (packed in the jar too), which names the copyright holders the standard MIT text leaves as a placeholder
  ["org.checkerframework", "MIT", "https://github.com/typetools/checker-framework", "checker-qual-LICENSE.txt"],
  ["io.github.peerless2012", "MIT", "https://github.com/peerless2012/libass-android", "libass-android-LICENSE.txt"],
];

/** The license texts, each kept once; components refer to them by index. */
class Texts {
  list = [];
  #index = new Map();

  /** The index of `text`, normalized (LF line ends, no trailing blank space). */
  add(text) {
    const normalized = text.replace(/\r\n?/g, "\n").replace(/\s+$/, "");
    if (!this.#index.has(normalized)) {
      this.#index.set(normalized, this.list.length);
      this.list.push(normalized);
    }
    return this.#index.get(normalized);
  }

  /** The index of a file in tools/licenses/. */
  file(name) {
    return this.add(readFileSync(path.join(TEXTS, name), "utf8"));
  }

  /** The index of the standard text of `id`, the placeholder of the copyright line filled with `holders` where the text has one. */
  standard(id, holders = []) {
    const file = path.join(TEXTS, `spdx-${id}.txt`);
    if (!existsSync(file)) throw new Error(`no standard text for ${id}: add tools/licenses/spdx-${id}.txt from spdx/license-list-data`);
    let text = readFileSync(file, "utf8");
    if (holders.length) text = text.replace(/^Copyright \(c\) <year> <(copyright holders|owner)>\.?[ \t]*$/m, `Copyright (c) ${holders.join(", ")}`);
    return this.add(text);
  }
}

/** The licenses an SPDX expression needs texts for: every term of an AND, the preferred one of an OR; `MIT/Apache-2.0` is old cargo syntax. */
function licensesOf(expression) {
  const tokens = expression.replaceAll("/", " OR ").match(/\(|\)|[A-Za-z0-9.+-]+/g) ?? [];
  let at = 0;
  const term = () => {
    if (tokens[at] === "(") {
      at++;
      const inner = or();
      at++;
      return inner;
    }
    const id = tokens[at++];
    if (tokens[at] === "WITH") {
      at++;
      return [id, tokens[at++]];
    }
    return [id];
  };
  const and = () => {
    const ids = term();
    while (tokens[at] === "AND") {
      at++;
      ids.push(...term());
    }
    return ids;
  };
  const or = () => {
    const options = [and()];
    while (tokens[at] === "OR") {
      at++;
      options.push(and());
    }
    const rank = (ids) => Math.max(...ids.map((id) => (PREFERRED.includes(id) ? PREFERRED.indexOf(id) : PREFERRED.length)));
    return options.sort((a, b) => rank(a) - rank(b))[0];
  };
  return or();
}

/** The license and notice files at the top of a directory, sorted by name. */
function licenseFiles(dir) {
  return readdirSync(dir)
    .filter((name) => /^(licen[cs]e|copying|copyright|notice)/i.test(name) && statSync(path.join(dir, name)).isFile())
    .sort()
    .map((name) => path.join(dir, name));
}

/** The Rust crates compiled into the app. */
function rustCrates(texts) {
  const dir = path.join(repo, ".nsh", "rust-describe");
  const workspace = path.join(dir, "Cargo.toml");
  if (!existsSync(workspace)) throw new Error("nsh's runner workspace .nsh/rust-describe is missing: run nsh check first");
  const metadata = JSON.parse(
    output("cargo", ["metadata", "--format-version", "1", "--locked", "--filter-platform", TARGET, "--manifest-path", workspace], {
      maxBuffer: 256 * 1024 * 1024,
    }),
  );
  const packages = new Map(metadata.packages.map((p) => [p.id, p]));
  const nodes = new Map(metadata.resolve.nodes.map((n) => [n.id, n]));
  const runner = metadata.packages.find((p) => path.relative(path.join(dir, "android"), path.dirname(p.manifest_path)) === "");
  if (!runner) throw new Error("no Android runner in .nsh/rust-describe: run nsh check first");
  const shipped = new Set();
  const pending = [runner.id];
  while (pending.length) {
    const id = pending.pop();
    if (shipped.has(id)) continue;
    shipped.add(id);
    for (const dep of nodes.get(id).deps) if (dep.dep_kinds.some((k) => k.kind === null)) pending.push(dep.pkg);
  }
  return [...shipped]
    .map((id) => packages.get(id))
    .filter((p) => p.source) // this repository's own crates and the runner are not third-party
    .map((p) => {
      const dir = path.dirname(p.manifest_path);
      const files = licenseFiles(dir);
      if (p.license_file && !files.includes(path.join(dir, p.license_file))) files.push(path.join(dir, p.license_file));
      const license = p.license ?? `see ${p.license_file}`;
      const holders = p.authors.map((a) => a.replace(/\s*<[^>]*>/, "")).filter(Boolean);
      const ids = files.length ? [] : licensesOf(p.license ?? "");
      return {
        group: "rust",
        name: p.name,
        version: p.version,
        license,
        url: p.repository ?? p.homepage ?? `https://crates.io/crates/${p.name}`,
        texts: files.length
          ? files.map((f) => texts.add(readFileSync(f, "utf8")))
          : ids.map((id) => (id === "LLVM-exception" ? texts.file("libcxx-LICENSE.txt") : texts.standard(id, holders.length ? holders : [`the ${p.name} developers`]))),
      };
    });
}

/** The license and notice files packed in a jar or an AAR (and the classes.jar inside it). */
function packedLicenseFiles(file) {
  const isLicense = (name) => /(^|\/)(licen[cs]e|notice|copying)[^/]*$/i.test(name);
  const entries = unzip(file);
  const found = entries.filter((e) => isLicense(e.name));
  const classes = entries.find((e) => e.name === "classes.jar");
  if (classes) found.push(...unzip(classes.read()).filter((e) => isLicense(e.name)));
  return found.map((e) => e.read().toString("utf8"));
}

/** The Android libraries: the Maven artifacts and Media3's FFmpeg decoder built here. */
function androidLibraries(texts) {
  const { resolved } = JSON.parse(readFileSync(path.join(ANDROID, "maven", "maven.json"), "utf8"));
  const libraries = resolved
    .map(({ library, path: file }) => {
      const [group, artifact, version] = library.split(":");
      // Guava's placeholder artifact holds no code
      if (version.startsWith("9999.0-empty")) return null;
      // `androidx.` covers every group under it; `org.jetbrains` is that group and its subgroups (the list is ordered so that the
      // more specific entries come first)
      const known = MAVEN.find(([prefix]) => (prefix.endsWith(".") ? group.startsWith(prefix) : group === prefix || group.startsWith(`${prefix}.`)));
      if (!known) throw new Error(`no license recorded for the Maven group ${group}: check it and add it to MAVEN in tools/licenses.mjs`);
      const [, license, url, upstream] = known;
      const packed = packedLicenseFiles(path.join(ANDROID, file.replace(/^android\//, "")));
      return {
        group: "android",
        name: `${group}:${artifact}`,
        version,
        license,
        url,
        // A packed copy of the upstream text is the same text: each listed once
        texts: [...new Set([upstream ? texts.file(upstream) : texts.standard(license), ...packed.map((t) => texts.add(t))])],
      };
    })
    .filter(Boolean);
  libraries.push({
    group: "android",
    name: "androidx.media3:media3-decoder-ffmpeg",
    version: MEDIA3_VERSION,
    license: "Apache-2.0",
    url: `https://github.com/androidx/media/tree/${MEDIA3_VERSION}/libraries/decoder_ffmpeg`,
    note: "Built in this repository by ext/ntv-player/android/ffmpeg/build.mjs (its Java classes and JNI wrapper, linked with FFmpeg).",
    texts: [texts.standard("Apache-2.0")],
  });
  return libraries;
}

/** The native libraries that are not Rust crates. */
function nativeLibraries(texts) {
  const { resolved } = JSON.parse(readFileSync(path.join(ANDROID, "maven", "maven.json"), "utf8"));
  const assKt = resolved.find((r) => r.library.startsWith("io.github.peerless2012:ass-kt:"))?.library.split(":")[2];
  if (!assKt) throw new Error("ass-kt is no longer in maven.json: update the libass entries of tools/licenses.mjs");
  const inAssKt = `in ass-kt ${assKt}`;
  const assSources = "Built and linked into libass.so by ass-kt (https://github.com/peerless2012/libass-cmake).";
  const toolchain = readFileSync(path.join(repo, "rust-toolchain.toml"), "utf8").match(/^channel = "([^"]+)"/m)?.[1];
  return [
    {
      name: "FFmpeg",
      version: FFMPEG_TAG,
      license: "LGPL-2.1-or-later",
      url: `https://github.com/FFmpeg/FFmpeg/tree/${FFMPEG_TAG}`,
      note:
        `Linked statically into libffmpegJNI.so, configured without --enable-gpl and with only the audio decoders ${DECODERS.join(", ")}. ` +
        "The source is at the URL above, and ext/ntv-player/android/ffmpeg/ in this app's source repository rebuilds the library from it, " +
        "so it can be relinked with a modified FFmpeg.",
      texts: [texts.file("ffmpeg-LICENSE.md"), texts.file("ffmpeg-COPYING.LGPLv2.1.txt")],
    },
    { name: "libass", version: inAssKt, license: "ISC", url: "https://github.com/libass/libass", texts: [texts.file("libass-COPYING.txt")] },
    {
      name: "FriBidi",
      version: inAssKt,
      license: "LGPL-2.1-or-later",
      url: "https://github.com/fribidi/fribidi",
      note: `${assSources} Its source is at the URL above.`,
      texts: [texts.file("fribidi-COPYING.txt")],
    },
    { name: "FreeType", version: inAssKt, license: "FTL", url: "https://freetype.org", note: assSources, texts: [texts.file("freetype-FTL.txt")] },
    { name: "HarfBuzz", version: inAssKt, license: "MIT", url: "https://github.com/harfbuzz/harfbuzz", note: assSources, texts: [texts.file("harfbuzz-COPYING.txt")] },
    { name: "libunibreak", version: inAssKt, license: "Zlib", url: "https://github.com/adah1972/libunibreak", note: assSources, texts: [texts.file("libunibreak-LICENCE.txt")] },
    { name: "libpng", version: inAssKt, license: "libpng-2.0", url: "https://github.com/pnggroup/libpng", note: assSources, texts: [texts.file("libpng-LICENSE.txt")] },
    {
      name: "libc++",
      version: inAssKt,
      license: "Apache-2.0 WITH LLVM-exception",
      url: "https://github.com/llvm/llvm-project/tree/main/libcxx",
      texts: [texts.file("libcxx-LICENSE.txt")],
    },
    {
      name: "Rust standard library",
      version: toolchain,
      license: "MIT OR Apache-2.0",
      url: "https://github.com/rust-lang/rust",
      texts: [texts.file("rust-LICENSE-MIT.txt")],
    },
  ].map((c) => ({ group: "native", ...c }));
}

/** The notices: every component sorted by group and name, and the texts they refer to. */
export function collect() {
  const texts = new Texts();
  const byName = (a, b) => a.name.localeCompare(b.name, "en") || a.version.localeCompare(b.version, "en");
  const components = [
    ...nativeLibraries(texts).sort(byName),
    ...androidLibraries(texts).sort(byName),
    ...rustCrates(texts).sort(byName),
  ];
  return { components, texts: texts.list };
}

/** THIRD_PARTY_NOTICES.md. */
function markdown({ components }) {
  const cell = (s) => String(s).replaceAll("|", "\\|");
  const table = (group, title) => {
    const rows = components.filter((c) => c.group === group).map((c) => `| [${cell(c.name)}](${c.url}) | ${cell(c.version)} | ${cell(c.license)} |`);
    return `## ${title}\n\n| Component | Version | License |\n|---|---|---|\n${rows.join("\n")}\n`;
  };
  const notes = components.filter((c) => c.note).map((c) => `- **${c.name}**: ${c.note}`);
  return [
    "# Third-party notices",
    "",
    "NTV is licensed under the [Apache License 2.0](LICENSE). The Android app includes the components below, each under its own license.",
    "Their full license texts are in the app (Mine → About → Open source licenses) and in [assets/licenses.json](assets/licenses.json).",
    "Both files are generated by `node tools/licenses.mjs` from what the app ships; do not edit them by hand.",
    "",
    "## Notes",
    "",
    ...notes,
    "",
    table("native", "Native libraries"),
    table("android", "Android libraries"),
    table("rust", "Rust crates"),
  ].join("\n");
}

/** Writes both files and returns the number of components. */
export function writeNotices() {
  const notices = collect();
  writeFileSync(JSON_OUT, `${JSON.stringify(notices)}\n`);
  writeFileSync(MD_OUT, markdown(notices));
  return notices.components.length;
}

if (isMain(import.meta.url)) {
  main(() => {
    const count = writeNotices();
    console.log(`${count} components in ${path.relative(repo, MD_OUT)} and ${path.relative(repo, JSON_OUT)}`);
  });
}
