// Domain helpers for Stremio catalog browsing, offset-based `skip` pagination,
// parallel search fan-out across search-capable catalogs, and discoverable catalog discovery.
import { batch, cleanup, computed, effect, signal, untracked } from "nsh";
import { type Media, type MediaKind, Stremio, type StremioCatalogSpec, type StremioMetaPreview } from "ntv-native";
import { latest } from "./cancel";
import type { PagedList } from "./paged";
import { formatStremioCatalogTitle, formatStremioType } from "./stremio-labels";
import {
  catalogGenres,
  catalogRequiresSearch,
  catalogSupportsSearch,
  formatStremioItemId,
  stremioCatalogKey,
} from "./stremio-match";
import { enabledStremioAddons, type StremioAddonInstance } from "../store/stremio";
import { pinnedCatalogKey } from "../store/stremio-catalogs";

export { formatStremioType };

/** Extra parameters forwarded to `Stremio.fetchCatalog`. */
export interface StremioCatalogExtra {
  search?: string;
  genre?: string;
  skip?: number;
  [key: string]: string | number | undefined;
}

/** One page of normalized NTV `Media` returned by a Stremio catalog endpoint. */
export interface StremioCatalogItemsPage {
  items: Media[];
  hasMore: boolean;
}

/** One searchable catalog target across enabled Stremio addons. */
export interface StremioSearchTarget {
  key: string;
  addon: StremioAddonInstance;
  type: string;
  catalogId: string;
  /** Raw manifest base title (`spec.name || spec.id`) for reactive formatting. */
  rawTitle: string;
  /** Disambiguated localized section title. */
  title: string;
  catalogKey: string;
  spec: StremioCatalogSpec;
}

/** One grouped search result section produced by `searchStremioCatalogs`. */
export interface StremioSearchSection {
  key: string;
  /** Raw manifest base title (`spec.name || spec.id`) for reactive formatting. */
  rawTitle: string;
  /** Disambiguated localized section title. */
  title: string;
  catalogKey: string;
  instanceId: string;
  addonName: string;
  type: string;
  catalogId: string;
  items: Media[];
}

/** One browsable/discoverable Stremio catalog with its declared types and genre filter options. */
export interface DiscoverableStremioCatalog {
  key: string;
  instanceId: string;
  addonName: string;
  addon: StremioAddonInstance;
  type: string;
  catalogId: string;
  title: string;
  /** Discoverable content types offered by this addon (always includes `type`). */
  types: string[];
  /** Available genre options declared by `catalogGenres(spec)`. */
  genres: string[];
  /** Whether the catalog requires a genre extra (Discover omits "All" and selects a genre). */
  genreRequired: boolean;
  spec: StremioCatalogSpec;
}

/** Reactive request key for an offset-paginated Stremio catalog feed. */
export interface StremioCatalogFeedKey {
  addon: StremioAddonInstance;
  type: string;
  catalogId: string;
  genre?: string | null;
}

const TV_LIKE_TYPES = new Set(["series", "tv", "channel", "anime"]);

/** Infers NTV `MediaKind` from a Stremio type string when `preview.kind` is absent. */
function inferMediaKind(stremioType: string): MediaKind {
  return TV_LIKE_TYPES.has(stremioType.trim().toLowerCase()) ? "tv" : "movie";
}

/**
 * Maps a `StremioMetaPreview` into an NTV `Media` record keyed by `formatStremioItemId(preview.type, preview.id)`.
 */
export function stremioPreviewToMedia(instanceId: string, preview: StremioMetaPreview): Media {
  void instanceId;
  const fallback = preview.media;
  const id = formatStremioItemId(preview.type, preview.id);
  const title = preview.name?.trim() || fallback?.title?.trim() || preview.id;
  return {
    id,
    kind: preview.kind ?? fallback?.kind ?? inferMediaKind(preview.type),
    title,
    originalTitle: fallback?.originalTitle ?? null,
    year: preview.year ?? fallback?.year ?? null,
    rating: preview.rating ?? fallback?.rating ?? null,
    poster: preview.poster ?? fallback?.poster ?? null,
    backdrop: preview.background ?? fallback?.backdrop ?? null,
    logo: preview.logo ?? fallback?.logo ?? null,
    subtitle: preview.releaseInfo ?? fallback?.subtitle ?? null,
    overview: preview.description ?? fallback?.overview ?? null,
  };
}

// ---------------------------------------------------------------- Cooperative cancellation helpers

let nextTokenSeq = 1;
const activeGroupTokens = new Map<string, Set<string>>();

function allocateToken(prefix: string): string {
  const seq = nextTokenSeq;
  nextTokenSeq = nextTokenSeq >= 0x7fffffff ? 1 : nextTokenSeq + 1;
  return `${prefix}-${seq}`;
}

/**
 * Allocates a unique Stremio cancellation token bound to `signal`.
 * Aborting `signal` calls `Stremio.cancel(token)` immediately; call `detach()` in `finally`.
 */
export function stremioTokenForSignal(signal?: AbortSignal | null): { token: string; detach: () => void } {
  const token = allocateToken("stremio");
  if (!signal) return { token, detach: () => {} };
  if (signal.aborted) {
    Stremio.cancel(token);
    return { token, detach: () => {} };
  }
  const onAbort = () => Stremio.cancel(token);
  signal.addEventListener("abort", onAbort, { once: true });
  return { token, detach: () => signal.removeEventListener("abort", onAbort) };
}

/** Cancels a single Stremio token and any parallel fan-out sub-tokens tracked under it. */
export function cancelStremioToken(token: string): void {
  const trimmed = token.trim();
  if (!trimmed) return;
  Stremio.cancel(trimmed);
  const group = activeGroupTokens.get(trimmed);
  if (!group) return;
  for (const sub of group) {
    if (sub !== trimmed) Stremio.cancel(sub);
  }
}

// ---------------------------------------------------------------- Catalog fetching

function cleanExtra(extra?: StremioCatalogExtra): Record<string, string | number> | undefined {
  if (!extra) return undefined;
  const out: Record<string, string | number> = {};
  let count = 0;
  for (const [rawKey, rawVal] of Object.entries(extra)) {
    const key = rawKey.trim();
    if (!key || rawVal === undefined || rawVal === null) continue;
    if (key === "skip") {
      const n = typeof rawVal === "number" ? rawVal : Number(rawVal);
      if (Number.isFinite(n) && n > 0) {
        out.skip = Math.floor(n);
        count++;
      }
      continue;
    }
    if (typeof rawVal === "number") {
      if (Number.isFinite(rawVal)) {
        out[key] = rawVal;
        count++;
      }
      continue;
    }
    const text = rawVal.trim();
    if (text) {
      out[key] = text;
      count++;
    }
  }
  return count > 0 ? out : undefined;
}

/**
 * Fetches one page of a Stremio catalog and maps previews into NTV `Media` items.
 * Supports offset-based `skip` pagination (`skip <= 0` is omitted so page 1 uses the bare catalog URL).
 */
export async function fetchStremioCatalogItems(
  addon: StremioAddonInstance,
  type: string,
  catalogId: string,
  extra?: StremioCatalogExtra,
  token?: string,
): Promise<StremioCatalogItemsPage> {
  const cleaned = cleanExtra(extra);
  const page = await Stremio.fetchCatalog(
    {
      transportUrl: addon.transportUrl,
      type,
      id: catalogId,
      ...(cleaned ? { extra: cleaned } : {}),
    },
    token,
  );
  const seen = new Set<string>();
  const items: Media[] = [];
  for (const preview of page.items) {
    const media = stremioPreviewToMedia(addon.instanceId, preview);
    if (seen.has(media.id)) continue;
    seen.add(media.id);
    items.push(media);
  }
  return {
    items,
    hasMore: page.hasMore && items.length > 0,
  };
}

// ---------------------------------------------------------------- Discoverable & searchable catalog lists

function catalogBaseTitle(spec: StremioCatalogSpec): string {
  return spec.name?.trim() || spec.id;
}

/** Reports whether a catalog can be queried in Discover (excludes `search`-required and unfulfillable required extras). */
function isDiscoverableCatalog(spec: StremioCatalogSpec): boolean {
  if (catalogRequiresSearch(spec)) return false;
  for (const extra of spec.extra) {
    if (!extra.isRequired) continue;
    if (extra.name === "genre" && extra.options.length > 0) continue;
    return false;
  }
  return true;
}

/** Reports whether a catalog can be queried with only `{ search }` (includes `search`-required catalogs). */
function isSearchableCatalog(spec: StremioCatalogSpec): boolean {
  if (!catalogSupportsSearch(spec)) return false;
  return !spec.extra.some((extra) => extra.isRequired && extra.name !== "search");
}

/**
 * All discoverable catalogs from enabled Stremio addons, excluding `catalogRequiresSearch(spec)` catalogs,
 * paired with their available addon `types` and declared `genres` (`catalogGenres(spec)`).
 */
export const discoverableStremioCatalogs = computed<DiscoverableStremioCatalog[]>(() => {
  const out: DiscoverableStremioCatalog[] = [];
  const seen = new Set<string>();
  for (const addon of enabledStremioAddons()) {
    const addonSpecs = addon.manifest.catalogs.filter(isDiscoverableCatalog);
    if (addonSpecs.length === 0) continue;
    const addonTypes: string[] = [];
    for (const spec of addonSpecs) {
      if (!addonTypes.includes(spec.type)) addonTypes.push(spec.type);
    }
    for (const spec of addonSpecs) {
      const key = pinnedCatalogKey(addon.instanceId, spec.type, spec.id);
      if (seen.has(key)) continue;
      seen.add(key);
      const genres = catalogGenres(spec);
      const genreRequired = spec.extra.some((extra) => extra.name === "genre" && extra.isRequired);
      out.push({
        key,
        instanceId: addon.instanceId,
        addonName: addon.manifest.name,
        addon,
        type: spec.type,
        catalogId: spec.id,
        title: catalogBaseTitle(spec),
        types: [...addonTypes],
        genres,
        genreRequired,
        spec,
      });
    }
  }
  return out;
});

/** Distinct content types across all discoverable Stremio catalogs in addon/manifest priority order. */
export const discoverableStremioTypes = computed<string[]>(() => {
  const types: string[] = [];
  for (const catalog of discoverableStremioCatalogs()) {
    if (!types.includes(catalog.type)) types.push(catalog.type);
  }
  return types;
});

/** All enabled Stremio catalogs that support search (including `search`-required catalogs). */
export const searchableStremioCatalogs = computed<StremioSearchTarget[]>(() => {
  const collected: Array<{
    key: string;
    addon: StremioAddonInstance;
    type: string;
    catalogId: string;
    rawTitle: string;
    spec: StremioCatalogSpec;
  }> = [];
  const seen = new Set<string>();
  for (const addon of enabledStremioAddons()) {
    for (const spec of addon.manifest.catalogs) {
      if (!isSearchableCatalog(spec)) continue;
      const key = pinnedCatalogKey(addon.instanceId, spec.type, spec.id);
      if (seen.has(key)) continue;
      seen.add(key);
      collected.push({
        key,
        addon,
        type: spec.type,
        catalogId: spec.id,
        rawTitle: catalogBaseTitle(spec),
        spec,
      });
    }
  }
  const labelEntries = collected.map((item) => ({
    title: item.rawTitle,
    type: item.type,
    catalogId: item.catalogId,
    instanceId: item.addon.instanceId,
    addonName: item.addon.manifest.name,
  }));
  return collected.map((item, idx) => ({
    key: item.key,
    addon: item.addon,
    type: item.type,
    catalogId: item.catalogId,
    rawTitle: item.rawTitle,
    title: formatStremioCatalogTitle(labelEntries[idx], labelEntries, {
      includeType: true,
      includeAddonName: true,
    }),
    catalogKey: stremioCatalogKey(item.addon.instanceId),
    spec: item.spec,
  }));
});

/**
 * Fans out `query` in parallel across all enabled Stremio catalogs supporting `search`
 * (including `search`-required catalogs), returning non-empty grouped result sections.
 *
 * Accepts either a string cancellation token or an `AbortSignal`; each concurrent native
 * request receives its own cancellation token to avoid key collisions in the native registry.
 */
export async function searchStremioCatalogs(
  query: string,
  token?: string | AbortSignal,
): Promise<StremioSearchSection[]> {
  const trimmed = query.trim();
  if (!trimmed) return [];
  const abortSignal = typeof token === "object" && token !== null ? token : undefined;
  if (abortSignal?.aborted) return [];

  const targets = untracked(searchableStremioCatalogs);
  if (targets.length === 0) return [];

  const stringToken = typeof token === "string" && token.trim() ? token.trim() : undefined;
  const subTokens: string[] = [];
  let onAbort: (() => void) | undefined;

  if (abortSignal) {
    for (let i = 0; i < targets.length; i++) {
      subTokens.push(allocateToken("stremio-search"));
    }
    onAbort = () => {
      for (const sub of subTokens) Stremio.cancel(sub);
    };
    abortSignal.addEventListener("abort", onAbort, { once: true });
  } else if (stringToken) {
    const group = new Set<string>();
    for (let i = 0; i < targets.length; i++) {
      const sub = i === 0 ? stringToken : `${stringToken}#${i}`;
      subTokens.push(sub);
      group.add(sub);
    }
    activeGroupTokens.set(stringToken, group);
  }

  try {
    const settled = await Promise.allSettled(
      targets.map((target, index) =>
        fetchStremioCatalogItems(target.addon, target.type, target.catalogId, { search: trimmed }, subTokens[index]),
      ),
    );
    if (abortSignal?.aborted) return [];

    const sections: StremioSearchSection[] = [];
    for (let i = 0; i < targets.length; i++) {
      const res = settled[i];
      if (res.status !== "fulfilled" || res.value.items.length === 0) continue;
      const target = targets[i];
      sections.push({
        key: target.key,
        rawTitle: target.rawTitle,
        title: target.title,
        catalogKey: target.catalogKey,
        instanceId: target.addon.instanceId,
        addonName: target.addon.manifest.name,
        type: target.type,
        catalogId: target.catalogId,
        items: res.value.items,
      });
    }
    return sections;
  } finally {
    if (abortSignal && onAbort) abortSignal.removeEventListener("abort", onAbort);
    if (stringToken) activeGroupTokens.delete(stringToken);
  }
}

// ---------------------------------------------------------------- Offset-paginated Discover feed

function feedKeySignature(key: StremioCatalogFeedKey | null): string | null {
  if (!key) return null;
  return `${key.addon.instanceId}|${key.addon.transportUrl}|${key.type}|${key.catalogId}|${key.genre ?? ""}`;
}

/** Function signature matching `fetchStremioCatalogItems` for offset-paginated feeds. */
export type StremioCatalogFetcher = (
  addon: StremioAddonInstance,
  type: string,
  catalogId: string,
  extra?: StremioCatalogExtra,
  token?: string,
) => Promise<StremioCatalogItemsPage>;

/**
 * Offset-paginated (`skip = items.length`) reactive feed for a Stremio catalog.
 * Implements NTV's `PagedList<Media>` contract with generation-based stale-response rejection,
 * native `Stremio.cancel` on filter change / unmount, and duplicate-item loop protection.
 */
export function createStremioCatalogFeed(
  key: () => StremioCatalogFeedKey | null,
  fetchPage: StremioCatalogFetcher = fetchStremioCatalogItems,
): PagedList<Media> {
  const items = signal<Media[]>([]);
  const hasMore = signal(false);
  const loading = signal(false);
  const error = signal<unknown>(null);

  let generation = 0;
  let currentKey: StremioCatalogFeedKey | null = null;
  let currentSig: string | null = null;
  let seen = new Set<string>();
  const loads = latest();
  cleanup(() => loads.dispose());

  async function run(target: StremioCatalogFeedKey, skip: number, replace: boolean, alreadyLoading = false) {
    const gen = generation;
    if (!alreadyLoading) {
      batch(() => {
        loading.set(true);
        error.set(null);
      });
    }
    const { token, detach } = stremioTokenForSignal(loads.next());
    try {
      const extra: StremioCatalogExtra = {};
      if (target.genre) extra.genre = target.genre;
      if (skip > 0) extra.skip = skip;
      const result = await fetchPage(target.addon, target.type, target.catalogId, extra, token);
      if (gen !== generation) return;
      batch(() => {
        const base = replace ? [] : untracked(items);
        if (replace) seen = new Set<string>();
        const fresh = result.items.filter((item) => {
          if (seen.has(item.id)) return false;
          seen.add(item.id);
          return true;
        });
        items.set(base.length === 0 ? fresh : fresh.length === 0 ? base : [...base, ...fresh]);
        // Stop paginating if a subsequent `skip` page returned zero new unique items (addon ignored `skip`).
        hasMore.set(result.hasMore && fresh.length > 0);
      });
    } catch (e) {
      if (gen === generation) error.set(e);
    } finally {
      detach();
      if (gen === generation) loading.set(false);
    }
  }

  effect(() => {
    const k = key();
    const sig = feedKeySignature(k);
    if (sig === currentSig) return;
    untracked(() => {
      generation++;
      currentKey = k;
      currentSig = sig;
      seen = new Set<string>();
      batch(() => {
        items.set([]);
        hasMore.set(false);
        error.set(null);
        loading.set(k !== null);
      });
      if (k === null) loads.dispose();
      else void run(k, 0, true, true);
    });
  });

  return {
    items: () => items(),
    loading: () => loading(),
    error: () => error(),
    hasMore: () => hasMore(),
    loadMore: () => {
      if (currentKey === null || untracked(loading) || untracked(error) || !untracked(hasMore)) return;
      void run(currentKey, untracked(items).length, false);
    },
    refresh: () => {
      if (currentKey === null) return;
      generation++;
      void run(currentKey, 0, true);
    },
    retry: () => {
      if (currentKey === null || untracked(loading)) return;
      const empty = untracked(items).length === 0;
      void run(currentKey, empty ? 0 : untracked(items).length, empty);
    },
  };
}
