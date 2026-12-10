// Unit tests for the app update manifest parser (lib/app-update): what the release's update.json has to declare to count as a newer app,
// and which entries and URLs are refused.
import { setLocale } from "nsh/i18n";
import { expect, test } from "nsh/test";
import { type AppUpdate, parseManifest, updateNotes } from "./app-update";

/** A well-formed manifest of build `build` with the three ABIs. */
function manifest(build: number, extra: Record<string, unknown> = {}): string {
  const apk = (name: string) => ({ name, sha256: "a".repeat(64), size: 1024 });
  return JSON.stringify({
    version: `1.${build}.0`,
    build,
    notes: { en: "Fixes", zh: "修复" },
    apks: { "arm64-v8a": apk("NTV-arm64-v8a.apk"), "armeabi-v7a": apk("NTV-v7a.apk"), x86_64: apk("NTV-x86_64.apk") },
    ...extra,
  });
}

test("a higher build is an update; the same or lower is not", () => {
  expect(parseManifest(manifest(5), 3)?.build).toBe(5);
  expect(parseManifest(manifest(3), 3)).toBe(null);
  expect(parseManifest(manifest(2), 3)).toBe(null);
});

test("the APK URLs resolve against the release, and a name leaving it is dropped", () => {
  const update = parseManifest(manifest(5), 1) as AppUpdate;
  expect(update.apks["arm64-v8a"]?.url).toBe(
    "https://github.com/Ackites/NTV/releases/latest/download/NTV-arm64-v8a.apk",
  );
  // A name with a path or another host is not a plain asset name: those entries are left out
  const tampered = parseManifest(
    manifest(5, {
      apks: {
        "arm64-v8a": { name: "../evil.apk", sha256: "a".repeat(64), size: 1 },
        x86_64: { name: "https://evil.example/x.apk", sha256: "b".repeat(64), size: 1 },
        "armeabi-v7a": { name: "ok.apk", sha256: "c".repeat(64), size: 10 },
      },
    }),
    1,
  ) as AppUpdate;
  expect(Object.keys(tampered.apks)).toEqual(["armeabi-v7a"]);
});

test("notes are read in the language shown, falling back to English and then any available language", () => {
  const update = parseManifest(manifest(5), 1) as AppUpdate;
  expect(updateNotes(update, "zh")).toBe("修复");
  expect(updateNotes(update, "en")).toBe("Fixes");
  const englishOnly = parseManifest(manifest(5, { notes: "Only English" }), 1) as AppUpdate;
  expect(updateNotes(englishOnly, "zh")).toBe("Only English");
  const zhOnly = parseManifest(manifest(5, { notes: { zh: "### 新增\n- 仅中文说明" } }), 1) as AppUpdate;
  expect(updateNotes(zhOnly, "en")).toBe("### 新增\n- 仅中文说明");
});

test("notes normalize CRLF and legacy CR line endings while preserving Markdown structure", () => {
  const crlfNotes = "## What's Changed\r\n\r\n- **Player**: `libmpv` engine\r\n  - nested item\r\n\r\n**Full Changelog**: https://github.com/Ackites/NTV/compare/v1.0.0...v1.1.0\r\n";
  const crNotes = "### 新增\r\r- **统一引擎**：支持 `mediacodec`";
  const update = parseManifest(manifest(5, { notes: { en: crlfNotes, zh: crNotes } }), 1) as AppUpdate;
  expect(updateNotes(update, "en")).toBe(
    "## What's Changed\n\n- **Player**: `libmpv` engine\n  - nested item\n\n**Full Changelog**: https://github.com/Ackites/NTV/compare/v1.0.0...v1.1.0",
  );
  expect(updateNotes(update, "zh")).toBe("### 新增\n\n- **统一引擎**：支持 `mediacodec`");
});

test("a damaged manifest, a missing version or build, and no usable APK are refused", () => {
  setLocale("en");
  expect(() => parseManifest("not json", 1)).toThrow();
  expect(() => parseManifest(JSON.stringify({ build: 5, apks: {} }), 1)).toThrow();
  expect(() => parseManifest(manifest(5, { build: 0 }), 1)).toThrow();
  // Higher build but every APK entry invalid: as good as no update, so it is refused rather than offered
  expect(() =>
    parseManifest(manifest(5, { apks: { "arm64-v8a": { name: "a.apk", sha256: "short", size: 1 } } }), 1),
  ).toThrow();
});

test("an invalid checksum or size drops the entry, not the whole manifest", () => {
  const update = parseManifest(
    manifest(5, {
      apks: {
        "arm64-v8a": { name: "a.apk", sha256: "a".repeat(64), size: 1024 },
        x86_64: { name: "b.apk", sha256: "a".repeat(64), size: -5 },
      },
    }),
    1,
  ) as AppUpdate;
  expect(Object.keys(update.apks)).toEqual(["arm64-v8a"]);
});
