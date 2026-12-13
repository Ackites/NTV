// Headless UI & unit tests for Wave 2b-1 Stremio addon management, install/preview, native/web config,
// addon directory, P2P torrent settings, secret URL redaction, and strict zero-explanatory-copy compliance.
import { setLocale } from "nsh/i18n";
import { expect, open, type OpenOptions, test } from "nsh/test";
import { Stremio, type StremioAddonDescriptor, type StremioConfigField, type StremioManifest, type StremioManifestResult } from "ntv-native";
import type { CacheUsage, ExternalServerStatus, TorrentConfig } from "ntv-torrent";
import {
  buildConfiguredManifestUrl,
  initialStremioConfigValues,
  parseStremioConfigSegment,
  validateStremioConfig,
} from "../components/stremio/StremioConfigForm";
import type { Route } from "../nav";
import {
  buildAddonDirectoryGroups,
  canonicalDirectoryUrl,
  OFFICIAL_STREMIO_DIRECTORY_URL,
} from "../pages/StremioAddonCatalog";
import {
  extractAddonInstallUrl,
  parseConfigureBridgeMessage,
  safeExternalHttpUrl,
} from "../pages/StremioConfigureWeb";
import { UPLOAD_LIMIT_OFF_KBPS } from "../pages/TorrentSettings";
import type { StremioAddonInstance } from "../store/stremio";
import type { PinnedStremioCatalog } from "../store/stremio-catalogs";

const TEST_ROUTE_KEY = "__ntv_stremio_test_route";

function openScreen(route: Route | Route[], options: OpenOptions = {}) {
  return open("./stremio-install-harness.tsx", {
    locale: "en-US",
    ...options,
    storage: {
      [TEST_ROUTE_KEY]: JSON.stringify(route),
      ...(options.storage ?? {}),
    },
  });
}

function makeManifest(overrides: Partial<StremioManifest> = {}): StremioManifest {
  return {
    id: "com.example.addon",
    version: "1.0.0",
    name: "Example Addon",
    description: "This long upstream description must never be rendered as explanatory UI copy.",
    logo: null,
    background: null,
    types: ["movie", "series"],
    resources: [{ name: "stream", types: ["movie", "series"], idPrefixes: ["tt"] }],
    catalogs: [],
    addonCatalogs: [],
    idPrefixes: ["tt"],
    behaviorHints: { adult: false, p2p: false, configurable: false, configurationRequired: false },
    config: [],
    ...overrides,
  };
}

function makeManifestResult(
  transportUrl: string,
  manifestOverrides: Partial<StremioManifest> = {},
  configureUrl: string | null = null,
): StremioManifestResult {
  const manifest = makeManifest(manifestOverrides);
  const normalized = transportUrl.toLowerCase().startsWith("stremio://")
    ? `https://${transportUrl.slice("stremio://".length)}`
    : transportUrl;
  return {
    transportUrl: normalized,
    canonicalUrl: normalized,
    redactedUrl: Stremio.redactUrl(normalized),
    configureUrl,
    manifest,
  };
}

function makeStoredAddon(
  instanceId: string,
  transportUrl: string,
  manifestOverrides: Partial<StremioManifest> = {},
  extra: Partial<StremioAddonInstance> = {},
): StremioAddonInstance {
  return {
    instanceId,
    transportUrl,
    redactedUrl: Stremio.redactUrl(transportUrl),
    configureUrl: null,
    manifest: makeManifest(manifestOverrides),
    enabled: true,
    order: 0,
    installedAt: 1000,
    updatedAt: 1000,
    ...extra,
  };
}

/** Asserts that no rendered UI text violates the zero-explanatory-copy rule. */
function assertNoExplanatoryCopy(texts: readonly string[]) {
  const forbidden = [
    /\byou can\b/i,
    /\btap to\b/i,
    /\bclick here\b/i,
    /\benter a\b/i,
    /\benter your\b/i,
    /\ballows you\b/i,
    /\bused to\b/i,
    /\bupstream description\b/i,
    /你可以/,
    /点击此处/,
    /用于配置/,
    /在这里可以/,
  ];
  for (const text of texts) {
    for (const pattern of forbidden) {
      expect(pattern.test(text)).toBe(false);
    }
    // No multi-sentence instructional prose paragraphs.
    expect(text.length).toBeLessThan(120);
  }
}

// ---------------------------------------------------------------- Pure helper unit tests

test("StremioConfigForm helpers: parses existing config segment, validates required/number, and builds configured URL", () => {
  const fields: StremioConfigField[] = [
    { key: "apiKey", type: "password", default: null, title: "API Key", options: [], required: true },
    { key: "label", type: "text", default: "Default", title: "Label", options: [], required: true },
    { key: "limit", type: "number", default: "10", title: "Max Results", options: [], required: false },
    { key: "cachedOnly", type: "checkbox", default: "checked", title: "Cached Only", options: [], required: false },
    { key: "quality", type: "select", default: "1080p", title: "Quality", options: ["720p", "1080p", "4K"], required: true },
  ];

  // Hydrates defaults and overrides from existing JSON config segment.
  const baseUrl = "https://addon.example/v1/manifest.json";
  const initialDefaults = initialStremioConfigValues(fields, baseUrl);
  expect(initialDefaults).toEqual({
    apiKey: "",
    label: "Default",
    limit: "10",
    cachedOnly: "true",
    quality: "1080p",
  });

  const existingConfigured = buildConfiguredManifestUrl(baseUrl, fields, {
    apiKey: "SECRET_KEY_1",
    label: "Main",
    limit: "25",
    cachedOnly: "true",
    quality: "4K",
  });
  expect(existingConfigured).toContain("/manifest.json");
  expect(parseStremioConfigSegment(existingConfigured)).toEqual({
    apiKey: "SECRET_KEY_1",
    label: "Main",
    limit: "25",
    cachedOnly: "true",
    quality: "4K",
  });
  expect(initialStremioConfigValues(fields, existingConfigured)).toEqual({
    apiKey: "SECRET_KEY_1",
    label: "Main",
    limit: "25",
    cachedOnly: "true",
    quality: "4K",
  });

  // Validation catches missing required fields and non-numeric number fields.
  const invalidErrors = validateStremioConfig(fields, {
    apiKey: "   ",
    label: "",
    limit: "not-a-number",
    cachedOnly: "",
    quality: "",
  });
  expect(invalidErrors.apiKey).toContain("API Key");
  expect(invalidErrors.label).toContain("Label");
  expect(invalidErrors.limit).toContain("Max Results");
  expect(invalidErrors.quality).toContain("Quality");
  expect(invalidErrors.cachedOnly).toBeUndefined();

  // Valid values produce zero errors and re-building replaces the JSON segment without nesting.
  const validValues = {
    apiKey: "NEW_SECRET_2",
    label: "Home",
    limit: "15",
    cachedOnly: "",
    quality: "1080p",
  };
  expect(validateStremioConfig(fields, validValues)).toEqual({});
  const rebuilt = buildConfiguredManifestUrl(existingConfigured, fields, validValues);
  expect(rebuilt).not.toContain("SECRET_KEY_1");
  expect(parseStremioConfigSegment(rebuilt)).toEqual({
    apiKey: "NEW_SECRET_2",
    label: "Home",
    limit: "15",
    quality: "1080p",
  });
  expect(Stremio.redactUrl(rebuilt)).not.toContain("NEW_SECRET_2");
  expect(Stremio.redactUrl(rebuilt)).toContain("[redacted]");
});

test("StremioConfigureWeb helpers: intercepts stremio://, */manifest.json, and Stremio Web handoff links only", () => {
  expect(extractAddonInstallUrl("stremio://torrentio.strem.fun/realdebrid=XYZ/manifest.json")).toBe(
    "stremio://torrentio.strem.fun/realdebrid=XYZ/manifest.json",
  );
  expect(extractAddonInstallUrl("https://addon.example/cfg/manifest.json")).toBe(
    "https://addon.example/cfg/manifest.json",
  );
  expect(
    extractAddonInstallUrl(
      "https://web.stremio.com/#/addons?addon=https%3A%2F%2Ftorrentio.strem.fun%2Fcfg%2Fmanifest.json",
    ),
  ).toBe("https://torrentio.strem.fun/cfg/manifest.json");

  // Rejects ordinary configure pages and dangerous schemes.
  expect(extractAddonInstallUrl("https://torrentio.strem.fun/configure")).toBeNull();
  expect(extractAddonInstallUrl("https://example.com/about")).toBeNull();
  expect(extractAddonInstallUrl("javascript:alert(1)")).toBeNull();
  expect(extractAddonInstallUrl("file:///etc/passwd")).toBeNull();
  expect(extractAddonInstallUrl("stremio:///missing-host")).toBeNull();

  // Bridge message parser handles JSON payloads and ignores unrelated strings.
  expect(
    parseConfigureBridgeMessage(
      JSON.stringify({ type: "stremio-install", url: "stremio://addon.example/manifest.json" }),
    ),
  ).toBe("stremio://addon.example/manifest.json");
  expect(parseConfigureBridgeMessage(JSON.stringify({ type: "other", url: "https://a.example" }))).toBeNull();
  expect(parseConfigureBridgeMessage("hello")).toBeNull();

  // External browser URL helper ignores non-HTTP WebView error pages and falls back to props.url.
  const fallback = "https://torrentio.strem.fun/configure";
  expect(safeExternalHttpUrl("chrome-error://chromewebdata/", fallback)).toBe(fallback);
  expect(safeExternalHttpUrl("about:blank", fallback)).toBe(fallback);
  expect(safeExternalHttpUrl("data:text/html,error", fallback)).toBe(fallback);
  expect(safeExternalHttpUrl("", fallback)).toBe(fallback);
  expect(safeExternalHttpUrl("https://torrentio.strem.fun/configure?step=2", fallback)).toBe(
    "https://torrentio.strem.fun/configure?step=2",
  );
});

// ---------------------------------------------------------------- Headless UI tests

test("StremioAddons & StremioInstall: multi-instance install, secret URL redaction in UI tree, reorder up/down, toggle, and 1-tap preset", async () => {
  const rdSecret = "SUPER_SECRET_RD_TOKEN_999";
  const adSecret = "SUPER_SECRET_AD_TOKEN_777";
  const rdStremioUrl = `stremio://torrentio.strem.fun/realdebrid=${rdSecret}/manifest.json`;
  const rdHttpsUrl = `https://torrentio.strem.fun/realdebrid=${rdSecret}/manifest.json`;
  const adHttpsUrl = `https://torrentio.strem.fun/alldebrid=${adSecret}/manifest.json`;
  const cinemetaUrl = "https://v3-cinemeta.strem.io/manifest.json";

  const results: Record<string, StremioManifestResult> = {
    [rdStremioUrl]: makeManifestResult(
      rdHttpsUrl,
      {
        id: "com.stremio.torrentio.addon",
        name: "Torrentio RD",
        version: "0.0.14",
        resources: [{ name: "stream", types: ["movie", "series"], idPrefixes: ["tt"] }],
        behaviorHints: { adult: false, p2p: true, configurable: true, configurationRequired: false },
      },
      `https://torrentio.strem.fun/realdebrid=${rdSecret}/configure`,
    ),
    [adHttpsUrl]: makeManifestResult(
      adHttpsUrl,
      {
        id: "com.stremio.torrentio.addon",
        name: "Torrentio AD",
        version: "0.0.14",
        resources: [{ name: "stream", types: ["movie", "series"], idPrefixes: ["tt"] }],
        behaviorHints: { adult: true, p2p: true, configurable: true, configurationRequired: false },
      },
      `https://torrentio.strem.fun/alldebrid=${adSecret}/configure`,
    ),
    [cinemetaUrl]: makeManifestResult(cinemetaUrl, {
      id: "com.linvo.cinemeta",
      name: "Cinemeta",
      version: "3.0.13",
      resources: [
        { name: "catalog", types: ["movie", "series"], idPrefixes: null },
        { name: "meta", types: ["movie", "series"], idPrefixes: ["tt"] },
      ],
      catalogs: [
        { type: "movie", id: "top", name: "Popular Movies", extra: [] },
        {
          type: "movie",
          id: "search",
          name: "Search Movies",
          extra: [{ name: "search", isRequired: true, options: [], optionsLimit: null }],
        },
      ],
    }),
  };

  const app = await openScreen(
    { name: "stremio-addons" },
    {
      modules: {
        "ntv-native": {
          "Stremio.fetchManifest": (url: string) => {
            const found = results[url.trim()];
            if (!found) throw new Error(`Unexpected manifest URL: ${url}`);
            return found;
          },
        },
      },
    },
  );

  // Empty state + presets section (zero explanatory paragraphs).
  await app.waitFor("No Stremio addons");
  await app.waitFor("Presets");
  await app.waitFor("Cinemeta");
  await app.waitFor("OpenSubtitles v3");
  assertNoExplanatoryCopy(app.texts());

  // One install action in the empty state, not a duplicate in the toolbar.
  expect(app.count("label:Install Stremio Addon")).toBe(1);
  await app.press("label:Install Stremio Addon");
  await app.waitFor("label:Manifest URL");
  await app.waitFor("Cinemeta");
  assertNoExplanatoryCopy(app.texts());

  // Load first Torrentio instance via stremio:// URL carrying secret token.
  await app.type("label:Manifest URL", rdStremioUrl);
  await app.press("role:button[Load]");
  await app.waitFor("Torrentio RD");
  await app.waitFor("v0.0.14");
  await app.waitFor("torrentio.strem.fun");
  await app.waitFor("P2P");
  await app.waitFor("Configured");
  await app.waitFor("text:https://torrentio.strem.fun/[redacted]/manifest.json");

  // Strict secret redaction check across the ENTIRE rendered UI tree AND input field!
  for (const text of app.texts()) {
    expect(text).not.toContain(rdSecret);
  }
  expect(app.value("label:Manifest URL") ?? "").not.toContain(rdSecret);
  assertNoExplanatoryCopy(app.texts());

  // Install -> lands on StremioAddonDetail, still redacting secret URL.
  await app.press("role:button[Install]");
  await app.waitFor("text:https://torrentio.strem.fun/[redacted]/manifest.json");
  for (const text of app.texts()) {
    expect(text).not.toContain(rdSecret);
  }

  // Go back to StremioAddons and install a SECOND instance sharing the same manifest.id.
  await app.back();
  await app.waitFor("1 addon");
  await app.waitFor("Torrentio RD");

  await app.press("label:Install Stremio Addon");
  await app.type("label:Manifest URL", adHttpsUrl);
  await app.press("role:button[Load]");
  await app.waitFor("Torrentio AD");
  await app.waitFor("18+");
  for (const text of app.texts()) {
    expect(text).not.toContain(adSecret);
  }
  await app.press("role:button[Install]");
  await app.waitFor("Torrentio AD");
  await app.back();

  // Both multi-instance entries coexist with distinct badges and zero secret leaks.
  await app.waitFor("2 addons");
  await app.waitFor("Torrentio RD");
  await app.waitFor("Torrentio AD");
  await app.waitFor("18+");
  for (const text of app.texts()) {
    expect(text).not.toContain(rdSecret);
    expect(text).not.toContain(adSecret);
  }
  assertNoExplanatoryCopy(app.texts());

  const storedAddons = () => JSON.parse(app.storage()["ntv.stremio-addons.v1"] ?? "[]") as StremioAddonInstance[];
  expect(storedAddons().map((a) => a.manifest.name)).toEqual(["Torrentio RD", "Torrentio AD"]);
  expect(storedAddons()[0].instanceId).not.toBe(storedAddons()[1].instanceId);

  // Reorder up: move Torrentio AD above Torrentio RD via inline Move up button.
  await app.press("label:Move up Torrentio AD");
  await app.waitUntil(() => storedAddons()[0]?.manifest.name === "Torrentio AD");
  expect(storedAddons().map((a) => [a.manifest.name, a.order])).toEqual([
    ["Torrentio AD", 0],
    ["Torrentio RD", 1],
  ]);

  // Toggle enable switch off for Torrentio AD.
  await app.press("label:Enable Torrentio AD");
  await app.waitUntil(() => storedAddons().find((a) => a.manifest.name === "Torrentio AD")?.enabled === false);

  // 1-tap preset install for Cinemeta -> syncs browsable catalogs only (excludes search-required).
  await app.press("label:Install Cinemeta");
  await app.waitFor("3 addons");
  await app.waitFor("Installed");
  const pinned = JSON.parse(app.storage()["ntv.stremio-home.v1"] ?? "[]") as PinnedStremioCatalog[];
  expect(pinned.map((c) => ({ id: c.catalogId, title: c.title, enabled: c.enabled }))).toEqual([
    { id: "top", title: "Popular Movies", enabled: true },
  ]);
});

test("StremioInstall: prefilled deep-link secret URL never renders raw secret and shows Configure when setup is required", async () => {
  const deepSecret = "DEEP_LINK_SECRET_XYZ_42";
  const secretUrl = `https://comet.example/token=${deepSecret}/manifest.json`;
  const configUrl = `https://comet.example/token=${deepSecret}/configure`;

  const app = await openScreen(
    { name: "stremio-install", url: secretUrl },
    {
      modules: {
        "ntv-native": {
          "Stremio.fetchManifest": () =>
            makeManifestResult(
              secretUrl,
              {
                id: "com.comet.addon",
                name: "Comet",
                version: "2.1.0",
                behaviorHints: { adult: false, p2p: false, configurable: true, configurationRequired: true },
              },
              configUrl,
            ),
        },
      },
    },
  );

  await app.waitFor("Comet");
  await app.waitFor("Needs setup");
  await app.waitFor("role:button[Configure]");
  await app.waitFor("text:https://comet.example/[redacted]/manifest.json");

  for (const text of app.texts()) {
    expect(text).not.toContain(deepSecret);
  }
  expect(app.value("label:Manifest URL") ?? "").not.toContain(deepSecret);
  assertNoExplanatoryCopy(app.texts());
});

test("StremioAddonDetail: native StremioConfigForm validates required/number fields, builds configured URL, and hides secrets", async () => {
  const baseUrl = "https://native-cfg.example/manifest.json";
  const secretApiKey = "NATIVE_FORM_SECRET_888";
  const fetchedUrls: string[] = [];

  const configFields: StremioConfigField[] = [
    { key: "apiKey", type: "password", default: null, title: "API Key", options: [], required: true },
    { key: "maxItems", type: "number", default: null, title: "Max Items", options: [], required: false },
    { key: "quality", type: "select", default: null, title: "Quality", options: ["1080p", "4K"], required: true },
    { key: "cachedOnly", type: "checkbox", default: null, title: "Cached Only", options: [], required: false },
  ];

  const addon = makeStoredAddon("inst-native", baseUrl, {
    id: "com.example.nativecfg",
    name: "Native Config Addon",
    version: "1.2.0",
    behaviorHints: { adult: false, p2p: false, configurable: true, configurationRequired: true },
    config: configFields,
  });

  const app = await openScreen(
    { name: "stremio-addon", instanceId: "inst-native" },
    {
      storage: {
        "ntv.stremio-addons.v1": JSON.stringify([addon]),
      },
      modules: {
        "ntv-native": {
          "Stremio.fetchManifest": (url: string) => {
            fetchedUrls.push(url);
            return makeManifestResult(url, {
              ...addon.manifest,
              behaviorHints: { adult: false, p2p: false, configurable: true, configurationRequired: false },
            });
          },
        },
      },
    },
  );

  await app.waitFor("Native Config Addon");
  await app.waitFor("Configuration");
  assertNoExplanatoryCopy(app.texts());

  // Submit with missing required fields -> shows required validation errors and skips fetch.
  await app.press("role:button[Save]");
  await app.waitFor("API Key is required");
  await app.waitFor("Quality is required");
  expect(fetchedUrls).toHaveLength(0);

  // Fill invalid number -> shows number validation error.
  await app.type("label:API Key", secretApiKey);
  await app.type("label:Max Items", "abc");
  await app.press("label:Quality");
  await app.press("4K");
  await app.press("role:button[Save]");
  await app.waitFor("Max Items must be a number");
  expect(fetchedUrls).toHaveLength(0);

  // Fix number, enable checkbox, and save -> calls Stremio.buildConfiguredUrl + updates instance cleanly.
  await app.clear("label:Max Items");
  await app.type("label:Max Items", "20");
  await app.press("label:Cached Only");
  await app.press("role:button[Save]");

  await app.waitFor("Saved");
  expect(fetchedUrls).toHaveLength(1);
  expect(parseStremioConfigSegment(fetchedUrls[0])).toEqual({
    apiKey: secretApiKey,
    maxItems: "20",
    quality: "4K",
    cachedOnly: "true",
  });

  // Stored redacted URL masks the encoded config segment and the raw secret is absent from the rendered UI.
  await app.waitFor("text:https://native-cfg.example/[redacted]/manifest.json");
  await app.waitFor("Configured");
  for (const text of app.texts()) {
    expect(text).not.toContain(secretApiKey);
  }
});

test("StremioAddonDetail: Browser openUrl, Refresh, per-addon catalog pin toggles, and confirmed Remove cleaning pinned catalogs", async () => {
  const urlA = "https://addon-a.example/manifest.json";
  const configureUrlA = "https://addon-a.example/configure";
  const urlB = "https://addon-b.example/manifest.json";

  const addonA = makeStoredAddon(
    "inst-a",
    urlA,
    {
      id: "com.example.a",
      name: "Catalog A",
      version: "1.0.0",
      resources: [{ name: "catalog", types: ["movie", "series"], idPrefixes: null }],
      catalogs: [
        { type: "movie", id: "popular", name: "Popular Movies", extra: [] },
        { type: "series", id: "top", name: "Top Series", extra: [] },
        {
          type: "movie",
          id: "search-only",
          name: "Search Only Catalog",
          extra: [{ name: "search", isRequired: true, options: [], optionsLimit: null }],
        },
      ],
      behaviorHints: { adult: false, p2p: false, configurable: true, configurationRequired: false },
    },
    { configureUrl: configureUrlA, order: 0 },
  );
  const addonB = makeStoredAddon(
    "inst-b",
    urlB,
    {
      id: "com.example.b",
      name: "Catalog B",
      version: "1.0.0",
      catalogs: [{ type: "movie", id: "b-top", name: "B Top", extra: [] }],
    },
    { order: 1 },
  );

  const initialPinned: PinnedStremioCatalog[] = [
    { key: "inst-a|movie|popular", instanceId: "inst-a", type: "movie", catalogId: "popular", title: "Popular Movies", enabled: false, order: 0 },
    { key: "inst-a|series|top", instanceId: "inst-a", type: "series", catalogId: "top", title: "Top Series", enabled: true, order: 1 },
    { key: "inst-b|movie|b-top", instanceId: "inst-b", type: "movie", catalogId: "b-top", title: "B Top", enabled: true, order: 2 },
  ];

  const app = await openScreen(
    { name: "stremio-addon", instanceId: "inst-a" },
    {
      storage: {
        "ntv.stremio-addons.v1": JSON.stringify([addonA, addonB]),
        "ntv.stremio-home.v1": JSON.stringify(initialPinned),
      },
      modules: {
        "ntv-native": {
          "Stremio.fetchManifest": () =>
            makeManifestResult(urlA, { ...addonA.manifest, version: "1.1.0" }, configureUrlA),
        },
      },
    },
  );

  await app.waitFor("Catalog A");
  await app.waitFor("Home Catalogs");
  await app.waitFor("Popular Movies · Movie");
  await app.waitFor("Top Series · Series");
  // Search-required catalog must not appear in home pin toggles.
  expect(app.count("Search Only Catalog")).toBe(0);
  assertNoExplanatoryCopy(app.texts());

  // Browser button calls openUrl(configureUrl).
  await app.press("role:button[Browser]");
  await app.waitUntil(() => app.openedUrls().includes(configureUrlA));

  // Configure button opens StremioConfigureWeb where Browser toolbar button also works.
  await app.press("role:button[Configure]");
  await app.waitFor("label:Browser");
  assertNoExplanatoryCopy(app.texts());
  await app.back();
  await app.waitFor("Catalog A");

  // Refresh updates cached manifest version to v1.1.0.
  await app.press("role:button[Update manifest]");
  await app.waitFor("Updated");
  await app.waitFor("v1.1.0");

  // Toggle per-addon catalog pins.
  const pinned = () => JSON.parse(app.storage()["ntv.stremio-home.v1"] ?? "[]") as PinnedStremioCatalog[];
  await app.press("label:Popular Movies · Movie");
  await app.waitUntil(() => pinned().find((p) => p.key === "inst-a|movie|popular")?.enabled === true);

  // Confirm delete -> removes addonA AND cleans its pinned catalogs while preserving addonB's!
  app.onDialog((d) => (d.title === "Delete “Catalog A”?" ? "Delete" : null));
  await app.press("role:button[Delete]");
  await app.waitUntil(() => {
    const addons = JSON.parse(app.storage()["ntv.stremio-addons.v1"] ?? "[]") as StremioAddonInstance[];
    return addons.length === 1 && addons[0].instanceId === "inst-b";
  });
  expect(pinned().map((p) => p.key)).toEqual(["inst-b|movie|b-top"]);
});

test("StremioAddonDetail: disambiguates duplicate Cinemeta Popular and Featured catalog toggles in ZH and EN", async () => {
  const cinemeta = makeStoredAddon("inst-cinemeta", OFFICIAL_STREMIO_DIRECTORY_URL, {
    id: "com.linvo.cinemeta",
    name: "Cinemeta",
    version: "3.0.14",
    resources: [
      { name: "catalog", types: ["movie", "series"], idPrefixes: null },
      { name: "meta", types: ["movie", "series"], idPrefixes: ["tt"] },
    ],
    catalogs: [
      { type: "movie", id: "top", name: "Popular", extra: [] },
      { type: "series", id: "top", name: "Popular", extra: [] },
      { type: "movie", id: "year", name: "Featured", extra: [] },
      { type: "movie", id: "imdbRating", name: "Featured", extra: [] },
      { type: "series", id: "year", name: "Featured", extra: [] },
      { type: "series", id: "imdbRating", name: "Featured", extra: [] },
    ],
  });

  // Chinese locale: all 6 rows are distinct with localized media types & catalogId disambiguation, no raw "movie"/"series".
  const zhApp = await openScreen(
    { name: "stremio-addon", instanceId: "inst-cinemeta" },
    {
      locale: "zh-CN",
      storage: { "ntv.stremio-addons.v1": JSON.stringify([cinemeta]) },
    },
  );
  const expectedZh = [
    "Popular · 电影",
    "Popular · 剧集",
    "Featured · 电影 · 年份",
    "Featured · 电影 · IMDb 评分",
    "Featured · 剧集 · 年份",
    "Featured · 剧集 · IMDb 评分",
  ];
  for (const label of expectedZh) {
    await zhApp.waitFor(label);
    expect(zhApp.count(`text:${label}`)).toBe(1);
  }
  expect(zhApp.count("text:movie")).toBe(0);
  expect(zhApp.count("text:series")).toBe(0);
  assertNoExplanatoryCopy(zhApp.texts());

  // Toggling Featured · 电影 · IMDb 评分 enables only movie|imdbRating.
  await zhApp.press("label:Featured · 电影 · IMDb 评分");
  await zhApp.waitUntil(() => {
    const pinned = JSON.parse(zhApp.storage()["ntv.stremio-home.v1"] ?? "[]") as PinnedStremioCatalog[];
    return (
      pinned.find((p) => p.key === "inst-cinemeta|movie|imdbRating")?.enabled === true &&
      pinned.find((p) => p.key === "inst-cinemeta|movie|year")?.enabled === false
    );
  });

  // English locale: all 6 rows are distinct and properly localized.
  const enApp = await openScreen(
    { name: "stremio-addon", instanceId: "inst-cinemeta" },
    {
      locale: "en-US",
      storage: { "ntv.stremio-addons.v1": JSON.stringify([cinemeta]) },
    },
  );
  for (const label of [
    "Popular · Movie",
    "Popular · Series",
    "Featured · Movie · Year",
    "Featured · Movie · IMDb Rating",
    "Featured · Series · Year",
    "Featured · Series · IMDb Rating",
  ]) {
    await enApp.waitFor(label);
    expect(enApp.count(`text:${label}`)).toBe(1);
  }
  assertNoExplanatoryCopy(enApp.texts());
});

test("buildAddonDirectoryGroups: official fallback, Cinemeta deduplication, third-party disambiguation, and explicit route", () => {
  setLocale("en-US");
  expect(canonicalDirectoryUrl("stremio://V3-CINEMETA.STREM.IO:443/MANIFEST.JSON#frag")).toBe(
    OFFICIAL_STREMIO_DIRECTORY_URL,
  );

  // 0 installed addons -> built-in official Community & Official directory groups with zero duplicate labels.
  const builtinOnly = buildAddonDirectoryGroups([]);
  expect(builtinOnly.map((g) => g.label)).toEqual(["Community", "Official"]);
  expect(builtinOnly[0].entries.map((e) => e.type)).toEqual([
    "all",
    "movie",
    "series",
    "channel",
    "tv",
    "Podcasts",
    "other",
  ]);
  expect(builtinOnly[1].entries.map((e) => e.type)).toEqual(["all", "movie", "series", "channel"]);

  // Installed Cinemeta deduplicates cleanly against the built-in official fallback.
  const installedCinemeta = makeStoredAddon("inst-cinemeta", OFFICIAL_STREMIO_DIRECTORY_URL, {
    id: "com.linvo.cinemeta",
    name: "Cinemeta",
    addonCatalogs: [
      { type: "all", id: "official", name: "Official", extra: [] },
      { type: "movie", id: "official", name: "Official", extra: [] },
      { type: "series", id: "official", name: "Official", extra: [] },
      { type: "channel", id: "official", name: "Official", extra: [] },
      { type: "all", id: "community", name: "Community", extra: [] },
      { type: "movie", id: "community", name: "Community", extra: [] },
      { type: "series", id: "community", name: "Community", extra: [] },
      { type: "channel", id: "community", name: "Community", extra: [] },
      { type: "tv", id: "community", name: "Community", extra: [] },
      { type: "Podcasts", id: "community", name: "Community", extra: [] },
      { type: "other", id: "community", name: "Community", extra: [] },
    ],
  });
  const withCinemeta = buildAddonDirectoryGroups([installedCinemeta]);
  expect(withCinemeta.map((g) => g.label)).toEqual(["Official", "Community"]);
  expect(withCinemeta[0].entries.map((e) => e.type)).toEqual(["all", "movie", "series", "channel"]);
  expect(withCinemeta[1].entries.map((e) => e.type)).toEqual([
    "all",
    "movie",
    "series",
    "channel",
    "tv",
    "Podcasts",
    "other",
  ]);

  // Third-party directory sharing "Community" name disambiguates both chips cleanly and orders "all" first.
  const thirdParty = makeStoredAddon("inst-dir", "https://directory.example/manifest.json", {
    id: "com.example.directory",
    name: "Community Directory",
    addonCatalogs: [
      { type: "movie", id: "community", name: "Community", extra: [] },
      { type: "all", id: "community", name: "Community", extra: [] },
    ],
  });
  const merged = buildAddonDirectoryGroups([thirdParty]);
  expect(merged.map((g) => g.label)).toEqual([
    "Community · Community Directory",
    "Community · Cinemeta",
    "Official",
  ]);
  expect(merged[0].entries.map((e) => e.type)).toEqual(["all", "movie"]);

  // Chinese locale localizes Community/Official labels too.
  setLocale("zh-CN");
  expect(buildAddonDirectoryGroups([]).map((g) => g.label)).toEqual(["社区", "官方"]);
});

test("StremioAddonCatalog: built-in official fallback with 0 addons, 2-level Source × Type chips, Cinemeta dedup, and 1-tap install", async () => {
  const calls: Array<{ transportUrl: string; type: string; id: string }> = [];
  const newEntryUrl = "https://fresh.example/manifest.json";
  const officialEntryUrl = "https://watchhub.example/manifest.json";

  const communityAll: StremioAddonDescriptor[] = [
    {
      transportUrl: newEntryUrl,
      redactedUrl: newEntryUrl,
      transportName: "http",
      manifest: makeManifest({
        id: "com.example.fresh",
        name: "Fresh Streams",
        version: "2.0.0",
        behaviorHints: { adult: false, p2p: true, configurable: false, configurationRequired: false },
      }),
    },
  ];
  const communityMovie: StremioAddonDescriptor[] = [
    {
      transportUrl: "https://movie-only.example/manifest.json",
      redactedUrl: "https://movie-only.example/manifest.json",
      transportName: "http",
      manifest: makeManifest({ id: "com.example.movieonly", name: "Movie Catalog Pro", version: "1.4.0" }),
    },
  ];
  const officialAll: StremioAddonDescriptor[] = [
    {
      transportUrl: officialEntryUrl,
      redactedUrl: officialEntryUrl,
      transportName: "http",
      manifest: makeManifest({ id: "com.example.watchhub", name: "WatchHub Official", version: "1.0.0" }),
    },
  ];

  const fetchAddonCatalog = (req: { transportUrl: string; type: string; id: string }) => {
    calls.push(req);
    if (req.id === "community" && req.type === "movie") return communityMovie;
    if (req.id === "official" && req.type === "all") return officialAll;
    return communityAll;
  };

  // 1) 0 installed addons in Chinese: built-in fallback loads immediately without installing Cinemeta!
  const zhEmpty = await openScreen(
    { name: "stremio-addon-catalog" },
    {
      locale: "zh-CN",
      modules: {
        "ntv-native": {
          "Stremio.fetchAddonCatalog": fetchAddonCatalog,
          "Stremio.fetchManifest": (url: string) =>
            makeManifestResult(url, [...communityAll, ...communityMovie, ...officialAll].find((d) => d.transportUrl === url)?.manifest ?? {}),
        },
      },
    },
  );

  await zhEmpty.waitFor("Fresh Streams");
  await zhEmpty.waitFor("1 个插件");
  // Row 1: exact 1x 社区 + 1x 官方 (zero duplicate chips!); Row 2: localized types!
  expect(zhEmpty.count("role:button[社区]")).toBe(1);
  expect(zhEmpty.count("role:button[官方]")).toBe(1);
  for (const typeChip of ["全部", "电影", "剧集", "频道", "电视", "播客", "其他"]) {
    expect(zhEmpty.count(`role:button[${typeChip}]`)).toBe(1);
  }
  expect(calls[0]).toEqual({ transportUrl: OFFICIAL_STREMIO_DIRECTORY_URL, type: "all", id: "community" });
  // Built-in fallback must NEVER silently install Cinemeta into store/stremio.ts!
  expect(zhEmpty.storage()["ntv.stremio-addons.v1"]).toBeUndefined();
  assertNoExplanatoryCopy(zhEmpty.texts());

  // Switch Row 2 type chip to 电影 -> fetches community/movie.
  await zhEmpty.press("role:button[电影]");
  await zhEmpty.waitFor("Movie Catalog Pro");
  expect(calls[calls.length - 1]).toEqual({
    transportUrl: OFFICIAL_STREMIO_DIRECTORY_URL,
    type: "movie",
    id: "community",
  });

  // Switch Row 1 source chip to 官方 -> resets type to 全部, fetches official/all, and hides TV/Podcasts/Other.
  await zhEmpty.press("role:button[官方]");
  await zhEmpty.waitFor("WatchHub Official");
  expect(calls[calls.length - 1]).toEqual({
    transportUrl: OFFICIAL_STREMIO_DIRECTORY_URL,
    type: "all",
    id: "official",
  });
  expect(zhEmpty.count("role:button[电视]")).toBe(0);
  expect(zhEmpty.count("role:button[其他]")).toBe(0);
  assertNoExplanatoryCopy(zhEmpty.texts());

  // 2) Installed Cinemeta + third-party directory + already-installed entry -> deduplicates Cinemeta,
  // disambiguates colliding Community sources, shows Installed badge, and 1-tap routes to install!
  const dirUrl = "https://directory.example/manifest.json";
  const installedEntryUrl = "https://already.example/manifest.json";
  const dirAddon = makeStoredAddon("inst-dir", dirUrl, {
    id: "com.example.directory",
    name: "Community Directory",
    resources: [{ name: "addon_catalog", types: ["all"], idPrefixes: null }],
    addonCatalogs: [{ type: "all", id: "community", name: "Community", extra: [] }],
  });
  const installedCinemeta = makeStoredAddon(
    "inst-cinemeta",
    OFFICIAL_STREMIO_DIRECTORY_URL,
    {
      id: "com.linvo.cinemeta",
      name: "Cinemeta",
      addonCatalogs: [
        { type: "all", id: "official", name: "Official", extra: [] },
        { type: "movie", id: "official", name: "Official", extra: [] },
        { type: "all", id: "community", name: "Community", extra: [] },
        { type: "movie", id: "community", name: "Community", extra: [] },
      ],
    },
    { order: 1 },
  );
  const alreadyInstalled = makeStoredAddon(
    "inst-already",
    installedEntryUrl,
    { id: "com.example.already", name: "Already Installed", version: "1.0.0" },
    { order: 2 },
  );

  const descriptors: StremioAddonDescriptor[] = [
    {
      transportUrl: installedEntryUrl,
      redactedUrl: installedEntryUrl,
      transportName: "http",
      manifest: alreadyInstalled.manifest,
    },
    ...communityAll,
  ];

  const app = await openScreen(
    { name: "stremio-addon-catalog" },
    {
      storage: {
        "ntv.stremio-addons.v1": JSON.stringify([dirAddon, installedCinemeta, alreadyInstalled]),
      },
      modules: {
        "ntv-native": {
          "Stremio.fetchAddonCatalog": () => descriptors,
          "Stremio.fetchManifest": (url: string) =>
            makeManifestResult(url, descriptors.find((d) => d.transportUrl === url)?.manifest ?? {}),
        },
      },
    },
  );

  await app.waitFor("2 addons");
  await app.waitFor("Already Installed");
  await app.waitFor("Installed");
  await app.waitFor("Fresh Streams");
  await app.waitFor("P2P");
  // Zero duplicate directory source chips even with both third-party directory and Cinemeta installed.
  expect(app.count("role:button[Community · Community Directory]")).toBe(1);
  expect(app.count("role:button[Community · Cinemeta]")).toBe(1);
  expect(app.count("role:button[Official]")).toBe(1);
  assertNoExplanatoryCopy(app.texts());

  // 1-tap directory entry -> StremioInstall preview -> Install.
  await app.press("Fresh Streams");
  await app.waitFor("Install Stremio Addon");
  await app.waitFor("v2.0.0");
  await app.press("role:button[Install]");
  await app.waitUntil(() => {
    const stored = JSON.parse(app.storage()["ntv.stremio-addons.v1"] ?? "[]") as StremioAddonInstance[];
    return stored.some((a) => a.transportUrl === newEntryUrl);
  });
});

test("TorrentSettings: mode, external URL probe (OK & error), cache limit + live usage + Clear, upload limit, DHT & uTP", async () => {
  const configured: TorrentConfig[] = [];
  let cacheState: CacheUsage = {
    bytes: 420 * 1024 * 1024,
    limitBytes: 2048 * 1024 * 1024,
    entries: 2,
  };
  let clearCalls = 0;

  const app = await openScreen(
    { name: "torrent-settings" },
    {
      modules: {
        "ntv-torrent": {
          "Torrent.configure": (cfg: TorrentConfig) => {
            configured.push(cfg);
            if (cfg.cacheMaxBytes) {
              cacheState = { ...cacheState, limitBytes: cfg.cacheMaxBytes };
            }
          },
          "Torrent.cacheUsage": () => ({ ...cacheState }),
          "Torrent.clearCache": () => {
            clearCalls += 1;
            cacheState = { bytes: 0, limitBytes: cacheState.limitBytes, entries: 0 };
          },
          "Torrent.checkExternalServer": (baseUrl: string): ExternalServerStatus => {
            if (baseUrl.includes("11470")) {
              return { ok: true, version: "4.20.9", error: null };
            }
            return { ok: false, version: null, error: "Connection refused" };
          },
        },
      },
    },
  );

  await app.waitFor("Torrent & P2P");
  await app.waitFor("420 MB / 2.0 GB · 2 items");
  assertNoExplanatoryCopy(app.texts());

  // Switch Mode: Embedded -> External.
  await app.press("label:Mode");
  await app.press("External");
  await app.waitUntil(() => configured.length >= 1);
  expect(JSON.parse(app.storage()["ntv.torrent-settings.v1"]).mode).toBe("external");

  // External Server URL + Test icon button: OK with version, then failure error.
  await app.type("label:Server URL", "http://127.0.0.1:11470");
  const cacheTop = app.layout("label:Cache Limit")!.y;
  await app.press("label:Test");
  await app.waitFor("OK · v4.20.9");
  expect(app.layout("label:Cache Limit")!.y).toBe(cacheTop);
  expect(configured[configured.length - 1]?.externalServerUrl).toBe("http://127.0.0.1:11470");

  await app.clear("label:Server URL");
  await app.type("label:Server URL", "http://127.0.0.1:19999");
  await app.press("label:Test");
  await app.waitFor("Failed: Connection refused");
  expect(app.layout("label:Cache Limit")!.y).toBe(cacheTop);
  expect(app.count("OK · v4.20.9")).toBe(0);

  // Cache Limit selector: 2 GB -> 4 GB updates Torrent.configure and refreshes usage limit.
  await app.press("label:Cache Limit");
  await app.press("4 GB");
  await app.waitFor("420 MB / 4.0 GB · 2 items");
  expect(configured[configured.length - 1]?.cacheMaxBytes).toBe(4096 * 1024 * 1024);

  // Clear Cache calls Torrent.clearCache() and updates live cache usage to 0 MB.
  await app.press("role:button[Clear Cache]");
  await app.waitFor("0 MB / 4.0 GB");
  expect(clearCalls).toBe(1);

  // Upload Limit selector: Off (engine minimum floor), 2 MB/s (2048), Unlimited (0).
  await app.press("label:Upload Limit");
  await app.press("Off");
  await app.waitUntil(() => configured[configured.length - 1]?.maxUploadKbps === UPLOAD_LIMIT_OFF_KBPS);

  await app.press("label:Upload Limit");
  await app.press("2 MB/s");
  await app.waitUntil(() => configured[configured.length - 1]?.maxUploadKbps === 2048);

  await app.press("label:Upload Limit");
  await app.press("Unlimited");
  await app.waitUntil(() => configured[configured.length - 1]?.maxUploadKbps === 0);

  // DHT (default on -> off) & uTP (default off -> on) switches.
  await app.press("label:DHT");
  await app.waitUntil(() => configured[configured.length - 1]?.dhtEnabled === false);

  await app.press("label:uTP");
  await app.waitUntil(() => configured[configured.length - 1]?.utpEnabled === true);

  const persisted = JSON.parse(app.storage()["ntv.torrent-settings.v1"]);
  expect(persisted).toMatchObject({
    mode: "external",
    cacheMaxMb: 4096,
    maxUploadKbps: 0,
    dhtEnabled: false,
    utpEnabled: true,
  });
  assertNoExplanatoryCopy(app.texts());

  // Chinese locale smoke check: zero explanatory paragraphs in zh-CN too.
  const zhApp = await openScreen(
    { name: "torrent-settings" },
    {
      locale: "zh-CN",
      modules: {
        "ntv-torrent": {
          "Torrent.cacheUsage": () => ({ bytes: 0, limitBytes: 2048 * 1024 * 1024, entries: 0 }),
        },
      },
    },
  );
  await zhApp.waitFor("种子与 P2P");
  await zhApp.waitFor("0 MB / 2.0 GB");
  assertNoExplanatoryCopy(zhApp.texts());

  // Unsaved valid Server URL flushes cleanly on Mode switch and on Back without pressing Enter or Test.
  const flushConfigs: TorrentConfig[] = [];
  const flushApp = await openScreen(
    [{ name: "stremio-addons" }, { name: "torrent-settings" }],
    {
      modules: {
        "ntv-torrent": {
          "Torrent.configure": (cfg: TorrentConfig) => {
            flushConfigs.push(cfg);
          },
          "Torrent.cacheUsage": () => ({ bytes: 0, limitBytes: 2048 * 1024 * 1024, entries: 0 }),
        },
      },
    },
  );
  await flushApp.waitFor("Torrent & P2P");

  // 1) Type valid URL then switch Mode (no Enter, no Test) -> persisted & configured.
  await flushApp.type("label:Server URL", "http://192.168.1.50:11470");
  await flushApp.press("label:Mode");
  await flushApp.press("External");
  await flushApp.waitUntil(() => flushConfigs.some((c) => c.externalServerUrl === "http://192.168.1.50:11470"));
  expect(JSON.parse(flushApp.storage()["ntv.torrent-settings.v1"]).externalServerUrl).toBe("http://192.168.1.50:11470");

  // 2) Submitting an invalid URL surfaces validation error without corrupting persisted URL.
  await flushApp.clear("label:Server URL");
  await flushApp.type("label:Server URL", "ftp://bad.local");
  await flushApp.submit("label:Server URL");
  await flushApp.waitFor("Invalid streaming server URL (must be http or https)");

  // 3) Type a new valid URL and press Back (no Enter, no Test) -> flushed on unmount!
  await flushApp.clear("label:Server URL");
  await flushApp.type("label:Server URL", "http://192.168.1.99:11470");
  await flushApp.back();
  await flushApp.waitFor("Stremio Addons");
  await flushApp.waitUntil(() => flushConfigs.some((c) => c.externalServerUrl === "http://192.168.1.99:11470"));
  expect(JSON.parse(flushApp.storage()["ntv.torrent-settings.v1"]).externalServerUrl).toBe("http://192.168.1.99:11470");
});

test("StremioInstall: native manifest.config[] first-time install, preset chip preview, and load error feedback", async () => {
  const baseUrl = "https://setup-first.example/manifest.json";
  const secretToken = "FIRST_INSTALL_SECRET_321";
  const cinemetaUrl = "https://v3-cinemeta.strem.io/manifest.json";
  const fetched: string[] = [];

  const configFields: StremioConfigField[] = [
    { key: "token", type: "password", default: null, title: "Token", options: [], required: true },
    { key: "region", type: "select", default: "US", title: "Region", options: ["US", "EU"], required: true },
  ];

  const app = await openScreen(
    { name: "stremio-install" },
    {
      modules: {
        "ntv-native": {
          "Stremio.fetchManifest": (url: string) => {
            fetched.push(url);
            if (url.includes("broken.example")) {
              throw new Error("Server returned HTTP 404");
            }
            if (url === cinemetaUrl) {
              return makeManifestResult(cinemetaUrl, { id: "com.linvo.cinemeta", name: "Cinemeta", version: "3.0.13" });
            }
            return makeManifestResult(url, {
              id: "com.example.setupfirst",
              name: "Setup First",
              version: "0.9.0",
              behaviorHints: { adult: false, p2p: false, configurable: true, configurationRequired: url === baseUrl },
              config: configFields,
            });
          },
        },
      },
    },
  );

  // Preset chip triggers manifest preview directly.
  await app.press("Cinemeta");
  await app.waitFor("v3.0.13");
  await app.clear("label:Manifest URL");
  await app.waitFor("Presets");

  // Failed fetch surfaces error cleanly.
  await app.type("label:Manifest URL", "https://broken.example/manifest.json");
  await app.press("role:button[Load]");
  await app.waitFor("Load failed: Server returned HTTP 404");

  // Load addon with manifest.config[] -> validate required field -> install with configured URL.
  await app.clear("label:Manifest URL");
  await app.type("label:Manifest URL", baseUrl);
  await app.press("role:button[Load]");
  await app.waitFor("Setup First");
  await app.waitFor("Needs setup");
  await app.press("role:button[Install]");
  await app.waitFor("Token is required");

  await app.type("label:Token", secretToken);
  await app.press("role:button[Install]");
  await app.waitFor("text:https://setup-first.example/[redacted]/manifest.json");
  await app.waitFor("Configured");
  for (const text of app.texts()) {
    expect(text).not.toContain(secretToken);
  }
  expect(parseStremioConfigSegment(fetched[fetched.length - 1] ?? "")).toEqual({
    token: secretToken,
    region: "US",
  });
  assertNoExplanatoryCopy(app.texts());
});

test("StremioConfigureWeb: toolbar Browser action opens configureUrl and unavailable WebView renders clean fallback", async () => {
  const configureUrl = "https://addon.example/configure";

  const app = await openScreen({
    name: "stremio-configure",
    url: configureUrl,
    title: "Addon Setup",
  });
  await app.waitFor("Addon Setup");
  expect(app.count("role:button[Refresh]")).toBe(0);
  await app.press("label:Browser");
  await app.waitUntil(() => app.openedUrls().includes(configureUrl));
  assertNoExplanatoryCopy(app.texts());

  // When WebView is unavailable on a platform, renders clean Browser fallback without explanatory copy.
  const fallbackApp = await openScreen(
    { name: "stremio-configure", url: configureUrl, title: "Addon Setup" },
    {
      modules: {
        nsh: {
          "WebView.available": () => false,
        },
      },
    },
  );
  await fallbackApp.waitFor("Configure in App");
  expect(fallbackApp.count("role:button[Browser]")).toBe(1);
  await fallbackApp.press("role:button[Browser]");
  await fallbackApp.waitUntil(() => fallbackApp.openedUrls().includes(configureUrl));
  assertNoExplanatoryCopy(fallbackApp.texts());
});
