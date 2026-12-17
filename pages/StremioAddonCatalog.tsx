// Stremio addon directory page: queries addon_catalog resources from installed directory addons
// plus a built-in read-only official Stremio community/official directory fallback (never auto-installed
// into store/stremio.ts), grouped into collision-free Directory Source × Localized Type filter chips.
import { batch, computed, resource, Scroll, signal, View } from "nsh";
import { Stremio, type StremioAddonDescriptor, type StremioManifest } from "ntv-native";
import { errorMessage } from "../lib/error";
import { t, tn } from "../lib/i18n";
import { formatStremioDirectoryName, formatStremioType } from "../lib/stremio-labels";
import { nav } from "../nav";
import { addonByInstanceId, addonByTransportUrl, enabledStremioAddons, type StremioAddonInstance } from "../store/stremio";
import {
  Artwork,
  Badge,
  Button,
  Centered,
  Chip,
  DividedList,
  Empty,
  GAP,
  IconButton,
  type IconName,
  IconTile,
  ListItem,
  ListSection,
  ListSkeleton,
  Page,
  PageBody,
} from "../ui";

const RESOURCE_ORDER = ["catalog", "meta", "stream", "subtitles", "addon_catalog"] as const;
type ResourceKey = (typeof RESOURCE_ORDER)[number];

/** Public read-only official Stremio addon directory endpoint (Cinemeta `addon_catalog` host). */
export const OFFICIAL_STREMIO_DIRECTORY_URL = "https://v3-cinemeta.strem.io/manifest.json";

const OFFICIAL_STREMIO_DIRECTORY_ADDON_NAME = "Cinemeta";

/** Exact `addonCatalogs` specs published by official `v3-cinemeta.strem.io/manifest.json` (Community first). */
export const OFFICIAL_STREMIO_DIRECTORY_SPECS: readonly { id: string; type: string; name: string }[] = Object.freeze([
  Object.freeze({ id: "community", type: "all", name: "Community" }),
  Object.freeze({ id: "community", type: "movie", name: "Community" }),
  Object.freeze({ id: "community", type: "series", name: "Community" }),
  Object.freeze({ id: "community", type: "channel", name: "Community" }),
  Object.freeze({ id: "community", type: "tv", name: "Community" }),
  Object.freeze({ id: "community", type: "Podcasts", name: "Community" }),
  Object.freeze({ id: "community", type: "other", name: "Community" }),
  Object.freeze({ id: "official", type: "all", name: "Official" }),
  Object.freeze({ id: "official", type: "movie", name: "Official" }),
  Object.freeze({ id: "official", type: "series", name: "Official" }),
  Object.freeze({ id: "official", type: "channel", name: "Official" }),
]);

/** One deduplicated `(canonicalTransportUrl, catalogId, type)` addon directory endpoint. */
export interface AddonDirectoryEntry {
  key: string;
  groupKey: string;
  instanceId: string | null;
  addonName: string;
  transportUrl: string;
  canonicalTransportUrl: string;
  catalogId: string;
  type: string;
  rawName: string | null;
}

/** One directory source group `(canonicalTransportUrl, catalogId)` with its ordered type tabs. */
export interface AddonDirectoryGroup {
  key: string;
  instanceId: string | null;
  addonName: string;
  transportUrl: string;
  canonicalTransportUrl: string;
  catalogId: string;
  label: string;
  entries: AddonDirectoryEntry[];
}

export interface AddonDirectoryRouteTarget {
  instanceId?: string;
  type?: string;
  catalogId?: string;
  title?: string;
}

let nextDirectoryTicket = 1;

/** Canonicalizes a Stremio addon manifest URL for directory deduplication (`stremio://` -> `https://`, lowercase host/manifest). */
export function canonicalDirectoryUrl(raw: string): string {
  const trimmed = raw.trim();
  if (!trimmed) return "";
  const withScheme = trimmed.toLowerCase().startsWith("stremio://")
    ? `https://${trimmed.slice("stremio://".length)}`
    : trimmed;
  try {
    const parsed = new URL(withScheme);
    parsed.hash = "";
    if (parsed.pathname.toLowerCase().endsWith("/manifest.json")) {
      parsed.pathname = `${parsed.pathname.slice(0, -"/manifest.json".length)}/manifest.json`;
    }
    return parsed.href;
  } catch {
    return withScheme;
  }
}

function hostOf(url: string): string {
  try {
    return new URL(url).host;
  } catch {
    return url;
  }
}

function directoryGroupKey(canonicalUrl: string, catalogId: string): string {
  return `${canonicalUrl}|${catalogId}`;
}

function directoryEntryKey(canonicalUrl: string, catalogId: string, type: string): string {
  return `${canonicalUrl}|${catalogId}|${type.trim().toLowerCase()}`;
}

/**
 * Builds deduplicated 2-level directory groups (`Source × Type`) from enabled installed addons,
 * an optional explicit route target addon, and the built-in read-only official Stremio directory fallback.
 *
 * - Deduplicates strictly by `(canonicalTransportUrl, catalogId, type)` so installing Cinemeta
 *   never duplicates the built-in official Community/Official directory entries.
 * - Orders `"all"` first within each group's type list while preserving manifest order for other types.
 * - Disambiguates colliding group labels with `addonName` (and host if still identical) so Row 1
 *   never renders duplicate chips.
 */
export function buildAddonDirectoryGroups(
  enabledAddons: readonly StremioAddonInstance[],
  explicitAddon: StremioAddonInstance | null = null,
  route: AddonDirectoryRouteTarget = {},
  includeBuiltinFallback = true,
): AddonDirectoryGroup[] {
  const seenEntries = new Set<string>();
  const groupOrder: string[] = [];
  const groupsByKey = new Map<
    string,
    {
      key: string;
      instanceId: string | null;
      addonName: string;
      transportUrl: string;
      canonicalTransportUrl: string;
      catalogId: string;
      rawName: string | null;
      entries: AddonDirectoryEntry[];
    }
  >();

  const addEntry = (
    instanceId: string | null,
    addonName: string,
    transportUrl: string,
    catalogId: string,
    type: string,
    rawName: string | null,
    prependGroup = false,
  ) => {
    const trimmedId = catalogId.trim();
    const trimmedType = type.trim();
    const canonicalUrl = canonicalDirectoryUrl(transportUrl);
    if (!canonicalUrl || !trimmedId || !trimmedType) return;

    const entryKey = directoryEntryKey(canonicalUrl, trimmedId, trimmedType);
    if (seenEntries.has(entryKey)) return;
    seenEntries.add(entryKey);

    const groupKey = directoryGroupKey(canonicalUrl, trimmedId);
    let group = groupsByKey.get(groupKey);
    if (!group) {
      group = {
        key: groupKey,
        instanceId,
        addonName: addonName.trim(),
        transportUrl: transportUrl.trim(),
        canonicalTransportUrl: canonicalUrl,
        catalogId: trimmedId,
        rawName: rawName?.trim() || null,
        entries: [],
      };
      groupsByKey.set(groupKey, group);
      if (prependGroup) groupOrder.unshift(groupKey);
      else groupOrder.push(groupKey);
    } else if (!group.rawName && rawName?.trim()) {
      group.rawName = rawName.trim();
    }

    group.entries.push({
      key: entryKey,
      groupKey,
      instanceId,
      addonName: addonName.trim(),
      transportUrl: transportUrl.trim(),
      canonicalTransportUrl: canonicalUrl,
      catalogId: trimmedId,
      type: trimmedType,
      rawName: rawName?.trim() || null,
    });
  };

  const appendAddon = (addon: StremioAddonInstance) => {
    for (const spec of addon.manifest.addonCatalogs) {
      addEntry(addon.instanceId, addon.manifest.name, addon.transportUrl, spec.id, spec.type, spec.name ?? null);
    }
  };

  for (const addon of enabledAddons) {
    appendAddon(addon);
  }

  // Resolve an explicit route target even if its addon is currently disabled or omits the catalog spec.
  if (explicitAddon) {
    if (route.type && route.catalogId) {
      addEntry(
        explicitAddon.instanceId,
        explicitAddon.manifest.name,
        explicitAddon.transportUrl,
        route.catalogId,
        route.type,
        route.title?.trim() || null,
        true,
      );
    } else {
      appendAddon(explicitAddon);
    }
  }

  // Always expose Stremio's official public community/official directory as a read-only fallback
  // (deduplicated above if the user already has Cinemeta installed and enabled).
  if (includeBuiltinFallback) {
    for (const spec of OFFICIAL_STREMIO_DIRECTORY_SPECS) {
      addEntry(
        null,
        OFFICIAL_STREMIO_DIRECTORY_ADDON_NAME,
        OFFICIAL_STREMIO_DIRECTORY_URL,
        spec.id,
        spec.type,
        spec.name,
      );
    }
  }

  const ordered = groupOrder.map((key) => {
    const g = groupsByKey.get(key)!;
    // Order `"all"` first when present while keeping remaining types in manifest order.
    const allIdx = g.entries.findIndex((e) => e.type.toLowerCase() === "all");
    const entries =
      allIdx > 0
        ? [g.entries[allIdx], ...g.entries.slice(0, allIdx), ...g.entries.slice(allIdx + 1)]
        : g.entries;
    const baseLabel = formatStremioDirectoryName(g.catalogId, g.rawName);
    return { ...g, entries, baseLabel };
  });

  // Disambiguate colliding directory group labels across distinct sources with addonName (and host if still colliding).
  const baseCounts = new Map<string, number>();
  for (const g of ordered) {
    const lower = g.baseLabel.toLowerCase();
    baseCounts.set(lower, (baseCounts.get(lower) ?? 0) + 1);
  }

  const withAddon = ordered.map((g) => {
    const dupBase = (baseCounts.get(g.baseLabel.toLowerCase()) ?? 0) > 1;
    const sameAsAddon = g.addonName.toLowerCase() === g.baseLabel.toLowerCase();
    const label = dupBase && g.addonName && !sameAsAddon ? `${g.baseLabel} · ${g.addonName}` : g.baseLabel;
    return { ...g, label };
  });

  const labelCounts = new Map<string, number>();
  for (const g of withAddon) {
    const lower = g.label.toLowerCase();
    labelCounts.set(lower, (labelCounts.get(lower) ?? 0) + 1);
  }

  return withAddon.map((g) => {
    const dupLabel = (labelCounts.get(g.label.toLowerCase()) ?? 0) > 1;
    const host = hostOf(g.transportUrl);
    return {
      key: g.key,
      instanceId: g.instanceId,
      addonName: g.addonName,
      transportUrl: g.transportUrl,
      canonicalTransportUrl: g.canonicalTransportUrl,
      catalogId: g.catalogId,
      label: dupLabel && host ? `${g.label} · ${host}` : g.label,
      entries: g.entries,
    };
  });
}

function resourceKeysOf(manifest: StremioManifest): ResourceKey[] {
  const present = new Set<string>();
  for (const spec of manifest.resources) present.add(spec.name);
  if (manifest.catalogs.length > 0) present.add("catalog");
  if (manifest.addonCatalogs.length > 0) present.add("addon_catalog");
  return RESOURCE_ORDER.filter((key) => present.has(key));
}

function resourceLabel(key: ResourceKey): string {
  switch (key) {
    case "catalog":
      return t("stremio.resource.catalog");
    case "meta":
      return t("stremio.resource.meta");
    case "stream":
      return t("stremio.resource.stream");
    case "subtitles":
      return t("stremio.resource.subtitles");
    case "addon_catalog":
      return t("stremio.resource.addonCatalog");
  }
}

function addonFallbackIcon(manifest: StremioManifest): IconName {
  const keys = resourceKeysOf(manifest);
  if (keys.includes("stream")) return "play";
  if (keys.includes("catalog")) return "film";
  if (keys.includes("subtitles")) return "list";
  return "grid";
}

function descriptorSubtitle(manifest: StremioManifest): string {
  const version = t("stremio.versionValue", { version: manifest.version });
  const resources = resourceKeysOf(manifest).map(resourceLabel).join(t("common.list_separator"));
  return resources ? `${version} · ${resources}` : version;
}

export function StremioAddonCatalog(props: {
  instanceId?: string;
  type?: string;
  catalogId?: string;
  title?: string;
}) {
  const groups = computed<AddonDirectoryGroup[]>(() => {
    const explicit = props.instanceId ? addonByInstanceId(props.instanceId) : null;
    return buildAddonDirectoryGroups(enabledStremioAddons(), explicit, {
      instanceId: props.instanceId,
      type: props.type,
      catalogId: props.catalogId,
      title: props.title,
    });
  });

  const pickedGroupKey = signal<string | null>(null);
  const pickedType = signal<string | null>(null);

  const activeGroup = computed<AddonDirectoryGroup | null>(() => {
    const list = groups();
    if (list.length === 0) return null;

    const chosen = pickedGroupKey();
    if (chosen) {
      const match = list.find((g) => g.key === chosen);
      if (match) return match;
    }

    if (props.instanceId && props.catalogId) {
      const exact = list.find((g) => g.instanceId === props.instanceId && g.catalogId === props.catalogId);
      if (exact) return exact;
    }
    if (props.instanceId) {
      const byAddon = list.find((g) => g.instanceId === props.instanceId);
      if (byAddon) return byAddon;
    }
    if (props.catalogId) {
      const byCatalog = list.find((g) => g.catalogId === props.catalogId);
      if (byCatalog) return byCatalog;
    }

    return list[0];
  });

  const activeEntry = computed<AddonDirectoryEntry | null>(() => {
    const group = activeGroup();
    if (!group || group.entries.length === 0) return null;

    const chosenType = pickedType();
    if (chosenType) {
      const match =
        group.entries.find((e) => e.type === chosenType) ??
        group.entries.find((e) => e.type.toLowerCase() === chosenType.toLowerCase());
      if (match) return match;
    }

    // Honor explicit route `type` until the user explicitly switches directory groups.
    if (pickedGroupKey() === null && props.type) {
      const lowerWanted = props.type.trim().toLowerCase();
      const routeMatch =
        group.entries.find((e) => e.type === props.type) ??
        group.entries.find((e) => e.type.toLowerCase() === lowerWanted);
      if (routeMatch) return routeMatch;
    }

    return group.entries.find((e) => e.type.toLowerCase() === "all") ?? group.entries[0];
  });

  // Deduplicate reactive request identity so locale changes (relabeling chips) never refetch.
  const fetchKey = computed(
    () => {
      const entry = activeEntry();
      if (!entry) return null;
      return {
        transportUrl: entry.transportUrl,
        type: entry.type,
        catalogId: entry.catalogId,
        sig: `${entry.canonicalTransportUrl}|${entry.catalogId}|${entry.type}`,
      };
    },
    { equals: (a, b) => a?.sig === b?.sig },
  );

  const descriptors = resource(fetchKey, async (req, { signal: abort }) => {
    const token = `stremio-dir-${nextDirectoryTicket++}`;
    const onAbort = () => Stremio.cancel(token);
    abort.addEventListener("abort", onAbort, { once: true });
    try {
      return await Stremio.fetchAddonCatalog(
        {
          transportUrl: req.transportUrl,
          type: req.type,
          id: req.catalogId,
        },
        token,
      );
    } finally {
      abort.removeEventListener("abort", onAbort);
    }
  });

  const selectGroup = (groupKey: string) => {
    if (groupKey === activeGroup()?.key) return;
    batch(() => {
      pickedGroupKey.set(groupKey);
      pickedType.set(null);
    });
  };

  const selectType = (type: string) => {
    if (type === activeEntry()?.type) return;
    pickedType.set(type);
  };

  const pageTitle = () => props.title?.trim() || t("stremio.addonDirectory");
  const showSourceChips = () => groups().length > 1;
  const activeTypes = () => activeGroup()?.entries ?? [];
  const showTypeChips = () => activeTypes().length > 1;

  return (
    <Page
      title={pageTitle()}
      onBack={() => nav.pop()}
      actions={
        <If when={activeEntry()}>
          <IconButton
            icon="plus"
            variant="ghost"
            label={t("stremio.installTitle")}
            onPress={() => nav.push({ name: "stremio-install" })}
          />
        </If>
      }
    >
      <If
        when={activeEntry()}
        else={
          <Centered>
            <Empty icon="grid" title={t("stremio.noDirectories")}>
              <Button
                label={t("stremio.install")}
                icon="plus"
                onPress={() => nav.push({ name: "stremio-install" })}
              />
            </Empty>
          </Centered>
        }
      >
        <PageBody>
          <If when={showSourceChips() || showTypeChips()}>
            <View class="gap-2">
              <If when={showSourceChips()}>
                <Scroll horizontal scrollbar={false} fadingEdgeLength={20} class="-mx-4" contentClass="flex-row gap-2 px-4">
                  <Each of={groups()} key={(g) => g.key}>
                    {(group) => (
                      <Chip
                        label={group().label}
                        selected={activeGroup()?.key === group().key}
                        onPress={() => selectGroup(group().key)}
                      />
                    )}
                  </Each>
                </Scroll>
              </If>
              <If when={showTypeChips()}>
                <Scroll horizontal scrollbar={false} fadingEdgeLength={20} class="-mx-4" contentClass="flex-row gap-2 px-4">
                  <Each of={activeTypes()} key={(e) => e.key}>
                    {(entry) => (
                      <Chip
                        label={formatStremioType(entry().type)}
                        selected={activeEntry()?.key === entry().key}
                        onPress={() => selectType(entry().type)}
                      />
                    )}
                  </Each>
                </Scroll>
              </If>
            </View>
          </If>

          <If
            when={!descriptors.error()}
            else={
              <Empty
                icon="alert"
                title={t("common.load_failed")}
                description={errorMessage(descriptors.error())}
              >
                <Button
                  label={t("stremio.retry")}
                  icon="refresh"
                  variant="secondary"
                  onPress={() => descriptors.refetch()}
                />
              </Empty>
            }
          >
            <If when={descriptors()} else={<ListSkeleton rows={5} leading title />}>
              {(items) => (
                <If
                  when={items().length > 0}
                  else={<Empty icon="grid" title={t("stremio.noItems")} />}
                >
                  <ListSection title={tn("stremio.addonCount", items().length)}>
                    <DividedList each={items()} key={(d) => d.transportUrl} inset>
                      {(entry) => <DirectoryAddonRow entry={entry()} />}
                    </DividedList>
                  </ListSection>
                </If>
              )}
            </If>
          </If>
        </PageBody>
      </If>
    </Page>
  );
}

function DirectoryAddonRow(props: { entry: StremioAddonDescriptor }) {
  const logoFailed = signal(false);
  const manifest = () => props.entry.manifest;
  const installed = () => addonByTransportUrl(props.entry.transportUrl) !== null;

  return (
    <ListItem
      title={manifest().name}
      subtitle={descriptorSubtitle(manifest())}
      leading={
        <If
          when={manifest().logo && !logoFailed()}
          else={
            <IconTile
              icon={addonFallbackIcon(manifest())}
              color={installed() ? "green" : "blue"}
            />
          }
        >
          <Artwork
            src={manifest().logo}
            fit="contain"
            onError={() => logoFailed.set(true)}
            class="size-7 rounded-[7px] bg-secondary"
          />
        </If>
      }
      trailing={
        <View class={`flex-row items-center ${GAP.tight}`}>
          <If when={manifest().behaviorHints.p2p}>
            <Badge label={t("stremio.p2pBadge")} variant="warning" />
          </If>
          <If when={manifest().behaviorHints.adult}>
            <Badge label={t("stremio.adultBadge")} variant="danger" />
          </If>
          <If when={installed()}>
            <Badge label={t("stremio.installed")} variant="success" />
          </If>
        </View>
      }
      onPress={() => nav.push({ name: "stremio-install", url: props.entry.transportUrl })}
    />
  );
}
