// Generates THIRD_PARTY_NOTICES.md and assets/licenses.json from what the Android app ships:
// - Rust crates: normal deps for aarch64-linux-android from nsh's .nsh/rust-describe workspace
//   (run `nsh check` first); crates without a license file get the preferred SPDX text.
// - Android libraries: Maven artifacts in ext/ntv-player/android/maven/maven.json (checked against
//   MAVEN below so new groups fail until audited) plus the local Media3 FFmpeg decoder.
// - Native libraries: FFmpeg, libass/deps, libc++, and Rust std, with license files in tools/licenses/.
//
// Usage: node tools/licenses.mjs
import { existsSync, readdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import path from "node:path";
import { DECODERS, FFMPEG_TAG, MEDIA3_VERSION } from "../ext/ntv-player/android/ffmpeg/build.mjs";
import { MPV_AAR, readAarMetadata } from "../ext/ntv-player/android/mpv/pack-aar.mjs";
import { isMain, main, output, repo } from "./lib/run.mjs";
import { unzip } from "./lib/zip.mjs";

const JSON_OUT = path.join(repo, "assets", "licenses.json");
const MD_OUT = path.join(repo, "THIRD_PARTY_NOTICES.md");
const TEXTS = path.join(repo, "tools", "licenses");
const ANDROID = path.join(repo, "ext", "ntv-player", "android");
const TARGET = "aarch64-linux-android";
const PREFERRED = ["Apache-2.0", "MIT", "BSD-3-Clause", "MPL-2.0", "CC0-1.0"];

/**
 * License metadata per Maven group prefix (longest prefix first so specific entries match before
 * broad ones like `androidx.` or `org.jetbrains`; unknown groups fail until audited and added).
 */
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
  ["org.checkerframework", "MIT", "https://github.com/typetools/checker-framework", "checker-qual-LICENSE.txt"],
  ["io.github.peerless2012", "MIT", "https://github.com/peerless2012/libass-android", "libass-android-LICENSE.txt"],
];

/** Deduplicated table of license texts referenced by index. */
class Texts {
  list = [];
  #index = new Map();

  add(text) {
    const normalized = text.replace(/\r\n?/g, "\n").replace(/\s+$/, "");
    if (!this.#index.has(normalized)) {
      this.#index.set(normalized, this.list.length);
      this.list.push(normalized);
    }
    return this.#index.get(normalized);
  }

  file(name) {
    return this.add(readFileSync(path.join(TEXTS, name), "utf8"));
  }

  standard(id, holders = []) {
    const file = path.join(TEXTS, `spdx-${id}.txt`);
    if (!existsSync(file)) throw new Error(`no standard text for ${id}: add tools/licenses/spdx-${id}.txt from spdx/license-list-data`);
    let text = readFileSync(file, "utf8");
    if (holders.length) text = text.replace(/^Copyright \(c\) <year> <(copyright holders|owner)>\.?[ \t]*$/m, `Copyright (c) ${holders.join(", ")}`);
    return this.add(text);
  }
}

/** Extracts license IDs needed for an SPDX expression (all terms of AND, highest-ranked of OR). */
function licensesOf(expression) {
  const tokens = expression.replaceAll("/", " OR ").match(/\(|\)|[A-Za-z0-9.+-]+/g) ?? [];
  let at = 0;
  const rank = (ids) => Math.max(...ids.map((id) => (PREFERRED.includes(id) ? PREFERRED.indexOf(id) : PREFERRED.length)));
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
    return options.sort((a, b) => rank(a) - rank(b))[0];
  };
  return or();
}

/** License and notice files in the top level of `dir`, sorted. */
function licenseFiles(dir) {
  return readdirSync(dir)
    .filter((name) => /^(licen[cs]e|copying|copyright|notice)/i.test(name) && statSync(path.join(dir, name)).isFile())
    .sort()
    .map((name) => path.join(dir, name));
}

/** Third-party Rust crates compiled into the Android runner workspace. */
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
    for (const dep of nodes.get(id).deps) {
      if (dep.dep_kinds.some((k) => k.kind === null)) pending.push(dep.pkg);
    }
  }
  return [...shipped]
    .map((id) => packages.get(id))
    .filter((p) => p.source)
    .map((p) => {
      const crateDir = path.dirname(p.manifest_path);
      const files = licenseFiles(crateDir);
      if (p.license_file && !files.includes(path.join(crateDir, p.license_file))) files.push(path.join(crateDir, p.license_file));
      const holders = p.authors.map((a) => a.replace(/\s*<[^>]*>/, "")).filter(Boolean);
      const ids = files.length ? [] : licensesOf(p.license ?? "");
      return {
        group: "rust",
        name: p.name,
        version: p.version,
        license: p.license ?? `see ${p.license_file}`,
        url: p.repository ?? p.homepage ?? `https://crates.io/crates/${p.name}`,
        texts: files.length
          ? files.map((f) => texts.add(readFileSync(f, "utf8")))
          : ids.map((id) => (id === "LLVM-exception" ? texts.file("libcxx-LICENSE.txt") : texts.standard(id, holders.length ? holders : [`the ${p.name} developers`]))),
      };
    });
}

/** License and notice files packed in a jar/AAR (and its nested classes.jar). */
function packedLicenseFiles(file) {
  const isLicense = (name) => /(^|\/)(licen[cs]e|notice|copying)[^/]*$/i.test(name);
  const entries = unzip(file);
  const found = entries.filter((e) => isLicense(e.name));
  const classes = entries.find((e) => e.name === "classes.jar");
  if (classes) found.push(...unzip(classes.read()).filter((e) => isLicense(e.name)));
  return found.map((e) => e.read().toString("utf8"));
}

/** Reads `ext/ntv-player/Cargo.toml` to detect which local native player AARs are currently linked. */
function linkedPlayerAars() {
  const cargoToml = readFileSync(path.join(repo, "ext", "ntv-player", "Cargo.toml"), "utf8");
  return {
    usesLibmpv: /"android\/mpv\/ntv-libmpv\.aar"/.test(cargoToml),
    usesMedia3Ffmpeg: /"android\/ffmpeg\/media3-decoder-ffmpeg-[^"]+\.aar"/.test(cargoToml),
  };
}

/** Resolved Maven artifacts plus any locally built Android decoder AARs linked by `ext/ntv-player/Cargo.toml`. */
function androidLibraries(texts, resolved = JSON.parse(readFileSync(path.join(ANDROID, "maven", "maven.json"), "utf8")).resolved) {
  const { usesMedia3Ffmpeg } = linkedPlayerAars();
  const libraries = resolved
    .map(({ library, path: file }) => {
      const [group, artifact, version] = library.split(":");
      if (version.startsWith("9999.0-empty")) return null;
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
        texts: [...new Set([upstream ? texts.file(upstream) : texts.standard(license), ...packed.map((t) => texts.add(t))])],
      };
    })
    .filter(Boolean);
  if (usesMedia3Ffmpeg) {
    libraries.push({
      group: "android",
      name: "androidx.media3:media3-decoder-ffmpeg",
      version: MEDIA3_VERSION,
      license: "Apache-2.0",
      url: `https://github.com/androidx/media/tree/${MEDIA3_VERSION}/libraries/decoder_ffmpeg`,
      note: "Built in this repository by ext/ntv-player/android/ffmpeg/build.mjs (its Java classes and JNI wrapper, linked with FFmpeg).",
      texts: [texts.standard("Apache-2.0")],
    });
  }
  return libraries;
}

/** Native components linked inside `ext/ntv-player/android/mpv/ntv-libmpv.aar` (read from its embedded metadata). */
function libmpvNativeEntries(meta) {
  const c = meta.components ?? {};
  const originNote =
    meta.origin === "prebuilt"
      ? `Statically linked inside libmpv.so from audited non-GPL ${meta.sourceRepo} (${meta.flavor} flavor); ext/ntv-player/android/mpv/ rebuilds libmpv.so from source so it can be relinked.`
      : "Statically linked inside libmpv.so by ext/ntv-player/android/mpv/build.mjs; the repository's build scripts rebuild libmpv.so from upstream sources so it can be relinked.";
  const entries = [];
  const add = (key, name, url, files, note) => {
    const info = c[key];
    if (!info) return;
    entries.push([name, info.version, info.license, url, files, note]);
  };
  add("mpv", "mpv (libmpv)", "https://github.com/mpv-player/mpv", ["mpv-Copyright.txt", "ffmpeg-COPYING.LGPLv2.1.txt"], `Configured with -Dgpl=false (LGPL-2.1-or-later). ${originNote}`);
  if (c.ffmpeg) {
    const isV3 = String(c.ffmpeg.license).includes("3.0");
    const files = isV3 ? ["ffmpeg-LICENSE.md", "ffmpeg-COPYING.LGPLv3.txt", "ffmpeg-COPYING.LGPLv2.1.txt"] : ["ffmpeg-LICENSE.md", "ffmpeg-COPYING.LGPLv2.1.txt"];
    add("ffmpeg", "FFmpeg", `https://github.com/FFmpeg/FFmpeg/tree/${c.ffmpeg.version}`, files, `Configured without --enable-gpl (${c.ffmpeg.license}). ${originNote}`);
  }
  add("libplacebo", "libplacebo", "https://github.com/haasn/libplacebo", ["libplacebo-LICENSE.txt"], originNote);
  add("dav1d", "dav1d", "https://code.videolan.org/videolan/dav1d", ["dav1d-COPYING.txt"], originNote);
  add("libass", "libass", "https://github.com/libass/libass", ["libass-COPYING.txt"], originNote);
  add("freetype", "FreeType", "https://freetype.org", ["freetype-FTL.txt"], originNote);
  add("fribidi", "FriBidi", "https://github.com/fribidi/fribidi", ["fribidi-COPYING.txt"], originNote);
  add("harfbuzz", "HarfBuzz", "https://github.com/harfbuzz/harfbuzz", ["harfbuzz-COPYING.txt"], originNote);
  add("libunibreak", "libunibreak", "https://github.com/adah1972/libunibreak", ["libunibreak-LICENCE.txt"], originNote);
  add("libpng", "libpng", "https://github.com/pnggroup/libpng", ["libpng-LICENSE.txt"], originNote);
  add("libxml2", "libxml2", "https://gitlab.gnome.org/GNOME/libxml2", ["libxml2-Copyright.txt"], originNote);
  add("mbedtls", "Mbed TLS", "https://github.com/Mbed-TLS/mbedtls", ["spdx-Apache-2.0.txt"], originNote);
  add("uchardet", "uchardet", "https://gitlab.freedesktop.org/uchardet/uchardet", ["uchardet-COPYING.txt"], originNote);
  add("libiconv", "GNU libiconv", "https://www.gnu.org/software/libiconv/", ["ffmpeg-COPYING.LGPLv2.1.txt"], originNote);
  return entries;
}

/** Non-Rust native libraries shipped in the Android app. */
function nativeLibraries(texts, resolved = JSON.parse(readFileSync(path.join(ANDROID, "maven", "maven.json"), "utf8")).resolved) {
  const { usesLibmpv, usesMedia3Ffmpeg } = linkedPlayerAars();
  const assKt = resolved.find((r) => r.library.startsWith("io.github.peerless2012:ass-kt:"))?.library.split(":")[2];
  const toolchain = readFileSync(path.join(repo, "rust-toolchain.toml"), "utf8").match(/^channel = "([^"]+)"/m)?.[1];
  const table = [];

  if (usesLibmpv) {
    const meta = readAarMetadata(MPV_AAR);
    if (!meta) throw new Error("android/mpv/ntv-libmpv.aar is missing or lacks META-INF/ntv-mpv-metadata.json");
    table.push(...libmpvNativeEntries(meta));
  }
  if (usesMedia3Ffmpeg) {
    const ffmpegNote =
      `Linked statically into libffmpegJNI.so, configured without --enable-gpl and with only the audio decoders ${DECODERS.join(", ")}. ` +
      "The source is at the URL above, and ext/ntv-player/android/ffmpeg/ in this app's source repository rebuilds the library from it, " +
      "so it can be relinked with a modified FFmpeg.";
    table.push(["FFmpeg", FFMPEG_TAG, "LGPL-2.1-or-later", `https://github.com/FFmpeg/FFmpeg/tree/${FFMPEG_TAG}`, ["ffmpeg-LICENSE.md", "ffmpeg-COPYING.LGPLv2.1.txt"], ffmpegNote]);
  }
  if (assKt) {
    const inAssKt = `in ass-kt ${assKt}`;
    const assSources = "Built and linked into libass.so by ass-kt (https://github.com/peerless2012/libass-cmake).";
    table.push(
      ["libass", inAssKt, "ISC", "https://github.com/libass/libass", ["libass-COPYING.txt"]],
      ["FriBidi", inAssKt, "LGPL-2.1-or-later", "https://github.com/fribidi/fribidi", ["fribidi-COPYING.txt"], `${assSources} Its source is at the URL above.`],
      ["FreeType", inAssKt, "FTL", "https://freetype.org", ["freetype-FTL.txt"], assSources],
      ["HarfBuzz", inAssKt, "MIT", "https://github.com/harfbuzz/harfbuzz", ["harfbuzz-COPYING.txt"], assSources],
      ["libunibreak", inAssKt, "Zlib", "https://github.com/adah1972/libunibreak", ["libunibreak-LICENCE.txt"], assSources],
      ["libpng", inAssKt, "libpng-2.0", "https://github.com/pnggroup/libpng", ["libpng-LICENSE.txt"], assSources],
      ["libc++", inAssKt, "Apache-2.0 WITH LLVM-exception", "https://github.com/llvm/llvm-project/tree/main/libcxx", ["libcxx-LICENSE.txt"]],
    );
  } else if (!usesLibmpv) {
    throw new Error("neither ntv-libmpv.aar nor ass-kt is configured: update tools/licenses.mjs");
  }
  table.push(["Rust standard library", toolchain, "MIT OR Apache-2.0", "https://github.com/rust-lang/rust", ["rust-LICENSE-MIT.txt"]]);

  return table.map(([name, version, license, url, files, note]) => ({
    group: "native",
    name,
    version,
    license,
    url,
    ...(note ? { note } : {}),
    texts: files.map((f) => texts.file(f)),
  }));
}

/** Collects all third-party notices sorted by group and name. */
export function collect() {
  const texts = new Texts();
  const { resolved } = JSON.parse(readFileSync(path.join(ANDROID, "maven", "maven.json"), "utf8"));
  const byName = (a, b) => a.name.localeCompare(b.name, "en") || a.version.localeCompare(b.version, "en");
  const components = [
    ...nativeLibraries(texts, resolved).sort(byName),
    ...androidLibraries(texts, resolved).sort(byName),
    ...rustCrates(texts).sort(byName),
  ];
  return { components, texts: texts.list };
}

/** Renders THIRD_PARTY_NOTICES.md. */
function markdown({ components }) {
  const cell = (s) => String(s).replaceAll("|", "\\|");
  const table = (group, title) => {
    const rows = components.filter((c) => c.group === group).map((c) => `| [${cell(c.name)}](${c.url}) | ${cell(c.version)} | ${cell(c.license)} |`);
    return `## ${title}\n\n| Component | Version | License |\n|---|---|---|\n${rows.join("\n")}\n`;
  };
  return [
    "# Third-party notices",
    "",
    "NTV is licensed under the [Apache License 2.0](LICENSE). The Android app includes the components below, each under its own license.",
    "Their full license texts are in the app (Mine → About → Open source licenses) and in [assets/licenses.json](assets/licenses.json).",
    "Both files are generated by `node tools/licenses.mjs` from what the app ships; do not edit them by hand.",
    "",
    "## Notes",
    "",
    ...components.filter((c) => c.note).map((c) => `- **${c.name}**: ${c.note}`),
    "",
    table("native", "Native libraries"),
    table("android", "Android libraries"),
    table("rust", "Rust crates"),
  ].join("\n");
}

/** Writes assets/licenses.json and THIRD_PARTY_NOTICES.md and returns component count. */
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
