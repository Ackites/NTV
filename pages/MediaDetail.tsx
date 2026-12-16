// A media detail. The title, poster and backdrop from the card stand in before the information loads. Two layouts switch on rotation without losing playback state:
// - portrait (phone / upright tablet): large backdrop fading into background with centered title, facts, genres, PlayActions, then seasons/episodes and body.
// - side column (sideways tablet): full-screen backdrop fading from left and bottom with a left column holding title, facts, genres, 3-line synopsis and PlayActions.
// Supports NTV catalog plugins, Stremio addons (`stremio:<instanceId>`), unscraped playback-source entries (`source:<instanceId>`), and direct links (`direct`).
import { batch, computed, effect, type JSX, Picker, resource, Scroll, signal, Text, untracked, View, windowSize } from "nsh";
import { type MediaDetail as Detail, type Season, type Section, type SourceDetail, Sources } from "ntv-native";
import { Covers } from "ntv-player";
import { Torrent, type TorrentInspection } from "ntv-torrent";
import { MediaRow } from "../components/MediaRow";
import { createPlaybackController, type DirectPlaybackSource } from "../components/playback/controller";
import { EpisodeRows } from "../components/playback/EpisodeRows";
import { FavoriteButton, PlayActions } from "../components/playback/PlayActions";
import { creditsOf, ImageRow, PeopleRow } from "../components/sections/rows";
import { SectionBlock } from "../components/sections/SectionBlock";
import { TextBlock } from "../components/sections/text";
import { withCancel } from "../lib/cancel";
import { ensureDirectCover, ensureEntryCover, isRemoteCoverUrl, resetCustomCover, saveCustomCover } from "../lib/covers";
import { buildDirectPlayRoute, deriveDirectTitle, inspectDirectLink, type InspectedDirectLink } from "../lib/direct-link";
import { buildDirectTorrentRoute, bytesToBase64, getDirectTorrent, sortTorrentVideoFiles } from "../lib/direct-torrent";
import { errorMessage } from "../lib/error";
import { t, tn } from "../lib/i18n";
import { type MatchTarget, matchTargetOf, titleTarget } from "../lib/match/target";
import {
  coverKeyForDirect,
  coverKeyForEntry,
  DIRECT_CATALOG,
  isDirectCatalog,
  isNtvCoverUri,
  ntvCoverUri,
  parseDirectItemId,
  sourceInstanceFromCatalog,
} from "../lib/non-catalog";
import { isStremioCatalog } from "../lib/stremio-match";
import {
  fetchStremioMediaDetail,
  type StremioMediaDetailResult,
  videosForSeason,
} from "../lib/stremio-meta";
import { nav } from "../nav";
import { type Binding, setBinding } from "../store/bindings";
import { fetchDetail, fetchRelated } from "../store/catalog";
import { isFavorite, toggleFavorite } from "../store/favorites";
import { lastSeasonOf } from "../store/history";
import { activate, instanceById, instancesLoaded } from "../store/instances";
import { libraryEntries, type LibraryEntry } from "../store/library-index";
import { imageReferer, type Plugin, pluginById } from "../store/plugins";
import { type MediaRef, type MediaSnapshot, snapshotOf } from "../store/snapshot";
import { subscriptionsLoaded } from "../store/subscriptions";
import { torrentSettings } from "../store/torrent";
import { activeForm, Artwork, Badge, Button, createFeedback, Empty, Feedback, FORM, GAP, gutterX, IconButton, isTv, Page, PAGE_END, pageSignal, Skeleton, wideLayout } from "../ui";

/** The most stills shown. */
const MAX_STILLS = 12;

/** Maximum custom cover upload size accepted by the picker (16 MiB, matching native Covers on Android). */
const MAX_CUSTOM_COVER_BYTES = 16 * 1024 * 1024;

/** Side column layout: share of screen height the info column takes so the start of episodes/body hints there is more to scroll. */
const SIDE_HERO_HEIGHT = 0.84;
const POINTER_NONE = { pointerEvents: "none" } as const;
const MAGNET_HASH_RE = /[?&]xt=urn:btih:([0-9a-f]{40})(?:&|$)/i;

let nextTorrentInspectSeq = 1;

type DetailPayload = { kind: "ntv"; detail: Detail | null } | { kind: "stremio"; result: StremioMediaDetailResult | null };

interface DirectPagePayload {
  inspected: InspectedDirectLink;
  detail: SourceDetail | null;
}

interface DirectTorrentPayload {
  inspection: TorrentInspection;
  detail: SourceDetail | null;
}

interface NonCatalogHeroMeta {
  facts: string;
  badge?: string | null;
  secondaryBadge?: string | null;
  warningBadge?: string | null;
}

function isHttpUrl(url: string | null | undefined): boolean {
  return !!url && /^https?:\/\//i.test(url.trim());
}

async function readPickedFileBytes(file: File): Promise<Uint8Array> {
  if (typeof file.bytes === "function") {
    return await file.bytes();
  }
  return new Uint8Array(await file.arrayBuffer());
}

function buildDirectUrlDetail(id: string, url: string, title: string, poster: string | null): SourceDetail {
  return {
    item: {
      id,
      title,
      poster,
      year: null,
      remarks: null,
      aliases: [],
      ids: {},
      people: [],
    },
    lines: [
      {
        name: t("torrent.linkDirect"),
        playable: true,
        episodes: [
          {
            name: title,
            url,
            playable: true,
            resolve: false,
            headers: {},
            key: id,
            connections: 1,
            subtitles: [],
          },
        ],
      },
    ],
  };
}

function buildInspectedSourceDetail(inspected: InspectedDirectLink): SourceDetail | null {
  if (inspected.streams.length === 0) return null;
  const route = buildDirectPlayRoute(inspected);
  return {
    item: {
      id: inspected.itemId,
      title: inspected.title,
      poster: inspected.poster ?? null,
      year: null,
      remarks: inspected.resolverName ?? null,
      aliases: [],
      ids: {},
      people: [],
    },
    lines: route.lines,
  };
}

function buildTorrentSourceDetail(
  inspection: TorrentInspection,
  bytesBase64: string | null,
  fallbackTitle: string,
): SourceDetail | null {
  if (sortTorrentVideoFiles(inspection.files).length === 0) return null;
  const route = buildDirectTorrentRoute(inspection, undefined, bytesBase64);
  return {
    item: {
      id: route.itemId,
      title: inspection.name.trim() || fallbackTitle || route.itemId,
      poster: null,
      year: null,
      remarks: null,
      aliases: [],
      ids: {},
      people: [],
    },
    lines: route.lines,
  };
}

async function loadDirectTorrent(
  kind: "torrent" | "magnet",
  value: string,
  fallbackTitle: string,
  signal: AbortSignal,
): Promise<DirectTorrentPayload> {
  const cachedHash = kind === "torrent" ? value : (MAGNET_HASH_RE.exec(value)?.[1]?.toLowerCase() ?? null);
  const cached = cachedHash ? getDirectTorrent(cachedHash) : null;
  if (cached) {
    const inspection: TorrentInspection = {
      infoHash: cached.infoHash,
      name: cached.name,
      sources: cached.sources,
      files: cached.files,
      defaultFileIdx: null,
      isPrivate: cached.isPrivate,
    };
    return {
      inspection,
      detail: buildTorrentSourceDetail(inspection, cached.torrentBytesBase64 ?? null, fallbackTitle),
    };
  }

  const magnetUri =
    kind === "magnet"
      ? value
      : `magnet:?xt=urn:btih:${value}${fallbackTitle ? `&dn=${encodeURIComponent(fallbackTitle)}` : ""}`;
  const token = `media-detail-torrent-${nextTorrentInspectSeq++}`;
  const onAbort = () => {
    try {
      Torrent.cancel(token);
    } catch {
      // Best-effort cancellation when native Torrent module is mocked without `cancel`.
    }
  };
  if (signal.aborted) {
    onAbort();
    throw new Error(t("torrent.cancelled"));
  }
  signal.addEventListener("abort", onAbort, { once: true });
  try {
    const inspection = await Torrent.inspectMagnet(magnetUri, token);
    return {
      inspection,
      detail: buildTorrentSourceDetail(inspection, null, fallbackTitle),
    };
  } finally {
    signal.removeEventListener("abort", onAbort);
  }
}

export function MediaDetail(props: MediaRef & { prefer?: Binding }) {
  const show = { catalog: props.catalog, id: props.id };
  const sig = pageSignal();
  const isStremio = isStremioCatalog(props.catalog);
  const sourceInstanceId = sourceInstanceFromCatalog(props.catalog);
  const isSource = sourceInstanceId !== null;
  const isDirect = isDirectCatalog(props.catalog);
  const isNonCat = isSource || isDirect;
  const parsedDirect = isDirect ? parseDirectItemId(props.id) : null;
  const plugin = isStremio || isNonCat ? undefined : pluginById(props.catalog);
  const referer = plugin ? imageReferer(plugin) : null;
  const nonNtvPropsPoster = props.poster && !isNtvCoverUri(props.poster) ? props.poster : null;

  // ---------------- Catalog / Stremio detail resource ----------------

  const detailRes = resource(
    () => (isStremio || plugin ? props.id : null),
    async (id, { signal }): Promise<DetailPayload> => {
      if (isStremio) {
        const result = await fetchStremioMediaDetail(props.catalog, id, undefined, signal);
        return { kind: "stremio", result };
      }
      const d = await fetchDetail(plugin!, id, signal);
      return { kind: "ntv", detail: d };
    },
  );

  // ---------------- Non-catalog (`source:<instanceId>` and `direct`) resources ----------------

  const savedInstance = computed(() => (sourceInstanceId ? instanceById(sourceInstanceId) : null));
  const activeInstance = computed(() => {
    const saved = savedInstance();
    return saved ? activate(saved) : null;
  });
  const libraryEntry = computed<LibraryEntry | null>(() => {
    if (!sourceInstanceId) return null;
    return libraryEntries().find((e) => e.instance === sourceInstanceId && e.itemId === props.id) ?? null;
  });

  const sourceRes = resource(
    () => {
      if (!isSource || !instancesLoaded()) return null;
      return { active: activeInstance(), saved: savedInstance(), id: props.id };
    },
    async ({ active, saved, id }, { signal }): Promise<SourceDetail | null> => {
      if (!saved) throw new Error(t("playback.source_deleted"));
      if (!active) throw new Error(t("playback.source_unavailable", { name: saved.name }));
      return await withCancel(active.ref, signal, (bound) => Sources.detail(bound, id));
    },
  );

  const directPageRes = resource(
    () => (parsedDirect?.kind === "page" && subscriptionsLoaded() ? parsedDirect.value : null),
    async (url, { signal }): Promise<DirectPagePayload> => {
      const inspected = await inspectDirectLink(url, {
        signal,
        title: props.title.trim() || undefined,
      });
      return { inspected, detail: buildInspectedSourceDetail(inspected) };
    },
  );

  const directTorrentRes = resource(
    () => (parsedDirect?.kind === "torrent" || parsedDirect?.kind === "magnet" ? parsedDirect : null),
    async (parsed, { signal }): Promise<DirectTorrentPayload> =>
      loadDirectTorrent(parsed.kind as "torrent" | "magnet", parsed.value, props.title.trim(), signal),
  );

  // ---------------- Cover engine state for non-catalog items ----------------

  const coverKey = computed<string | null>(() => {
    if (sourceInstanceId) return coverKeyForEntry(sourceInstanceId, props.id);
    if (isDirect) return coverKeyForDirect(props.id);
    return null;
  });
  const coverChecked = signal(false);
  const hasDiskCover = signal(false);
  const customCoverExists = signal(false);
  const coverBusy = signal(false);
  const feedback = createFeedback();

  if (isNonCat) {
    const initialCoverKey = untracked(coverKey);
    if (initialCoverKey) {
      void Covers.has(initialCoverKey)
        .then((status) => {
          if (sig.aborted) return;
          batch(() => {
            coverChecked.set(true);
            hasDiskCover.set(status.exists);
            customCoverExists.set(status.custom);
          });
        })
        .catch(() => {
          if (!sig.aborted) coverChecked.set(true);
        });
    } else {
      coverChecked.set(true);
    }

    // Trigger 4-layer cover engine for source entries (sidecar / embedded artwork / video frame).
    if (isSource) {
      effect(() => {
        if (!instancesLoaded()) return;
        const key = coverKey();
        if (!key || hasDiskCover()) return;
        const entry = libraryEntry();
        const sd = sourceRes();
        if (sourceRes.loading() && !entry) return;
        const coverEntry: LibraryEntry = entry ?? {
          instance: sourceInstanceId!,
          itemId: props.id,
          title: sd?.item.title?.trim() || props.title.trim() || props.id,
          aliases: [],
          year: sd?.item.year ?? null,
          kind: null,
          remarks: sd?.item.remarks ?? null,
          poster: sd?.item.poster ?? nonNtvPropsPoster ?? null,
          root: "",
          addedAt: 0,
          manual: null,
        };
        const controller = new AbortController();
        void ensureEntryCover(coverEntry, { allowVideoExtract: true, signal: controller.signal }).then((uri) => {
          if (!controller.signal.aborted && !sig.aborted && uri) {
            hasDiskCover.set(true);
          }
        });
        return () => controller.abort();
      });
    }

    // Trigger video-frame cover extraction for direct links lacking an explicit remote poster.
    if (isDirect && (parsedDirect?.kind === "url" || parsedDirect?.kind === "page")) {
      effect(() => {
        if (!coverChecked() || hasDiskCover()) return;
        const key = coverKey();
        if (!key) return;
        let videoUrl: string | null = null;
        let videoHeaders: Record<string, string> | undefined;
        if (parsedDirect.kind === "url") {
          if (!nonNtvPropsPoster && isRemoteCoverUrl(parsedDirect.value)) {
            videoUrl = parsedDirect.value;
          }
        } else {
          const payload = directPageRes();
          if (payload && !payload.inspected.poster && !nonNtvPropsPoster) {
            const first = payload.inspected.streams[0];
            if (first && isRemoteCoverUrl(first.url)) {
              videoUrl = first.url;
              videoHeaders = first.headers;
            }
          }
        }
        if (!videoUrl) return;
        const controller = new AbortController();
        void ensureDirectCover(key, videoUrl, videoHeaders, { isVideo: true, signal: controller.signal }).then((uri) => {
          if (!controller.signal.aborted && !sig.aborted && uri) {
            hasDiskCover.set(true);
          }
        });
        return () => controller.abort();
      });
    }
  }

  const pickCustomCover = async () => {
    const key = untracked(coverKey);
    if (!key || untracked(coverBusy)) return;
    feedback.clear();
    let picked;
    try {
      picked = await Picker.pickFiles({
        multiple: false,
        filters: [{ name: t("library.custom_cover"), extensions: ["jpg", "jpeg", "png", "webp"] }],
        maxSize: MAX_CUSTOM_COVER_BYTES,
      });
    } catch (err) {
      if (!sig.aborted) {
        feedback.show(t("library.cover_failed", { reason: errorMessage(err) }), "error");
      }
      return;
    }
    if (sig.aborted || picked.length === 0) return;

    const fileEntry = picked[0];
    if (fileEntry.status === "tooLarge" || fileEntry.size > MAX_CUSTOM_COVER_BYTES) {
      feedback.show(t("library.cover_failed", { reason: t("common.failed") }), "error");
      return;
    }
    if (!fileEntry.file) {
      feedback.show(t("library.cover_failed", { reason: t("common.failed") }), "error");
      return;
    }

    coverBusy.set(true);
    try {
      const bytes = await readPickedFileBytes(fileEntry.file);
      if (sig.aborted) return;
      if (bytes.byteLength === 0) {
        feedback.show(t("library.cover_failed", { reason: t("common.failed") }), "error");
        return;
      }
      const ok = await saveCustomCover(key, bytesToBase64(bytes));
      if (sig.aborted) return;
      if (ok) {
        batch(() => {
          hasDiskCover.set(true);
          customCoverExists.set(true);
          feedback.show(t("library.cover_updated"));
        });
      } else {
        feedback.show(t("library.cover_failed", { reason: t("common.failed") }), "error");
      }
    } catch (err) {
      if (!sig.aborted) {
        feedback.show(t("library.cover_failed", { reason: errorMessage(err) }), "error");
      }
    } finally {
      if (!sig.aborted) coverBusy.set(false);
    }
  };

  const handleResetCover = async () => {
    const key = untracked(coverKey);
    if (!key || untracked(coverBusy)) return;
    coverBusy.set(true);
    feedback.clear();
    try {
      await resetCustomCover(key);
      if (sig.aborted) return;
      const status = await Covers.has(key).catch(() => ({ exists: false, custom: false }));
      if (sig.aborted) return;
      batch(() => {
        customCoverExists.set(false);
        hasDiskCover.set(status.exists);
        feedback.show(t("library.cover_updated"));
      });
    } catch (err) {
      if (!sig.aborted) {
        feedback.show(t("library.cover_failed", { reason: errorMessage(err) }), "error");
      }
    } finally {
      if (!sig.aborted) coverBusy.set(false);
    }
  };

  // ---------------- Shared derived metadata ----------------

  const stremioMeta = computed<StremioMediaDetailResult | null>(() => {
    const payload = detailRes();
    return payload?.kind === "stremio" ? payload.result : null;
  });
  const detail = computed<Detail | null | undefined>(() => {
    const payload = detailRes();
    if (!payload) return undefined;
    return payload.kind === "stremio" ? (payload.result?.detail ?? null) : payload.detail;
  });

  const media = computed(() => detail()?.media);
  const title = computed(() => {
    const catalogTitle = media()?.title;
    if (catalogTitle) return catalogTitle;
    if (isSource) {
      return sourceRes()?.item.title?.trim() || libraryEntry()?.title?.trim() || props.title.trim() || props.id;
    }
    if (isDirect) {
      if (parsedDirect?.kind === "url") {
        return props.title.trim() || deriveDirectTitle(parsedDirect.value);
      }
      if (parsedDirect?.kind === "page") {
        return directPageRes()?.inspected.title?.trim() || props.title.trim() || deriveDirectTitle(parsedDirect.value);
      }
      if (parsedDirect?.kind === "torrent" || parsedDirect?.kind === "magnet") {
        return directTorrentRes()?.inspection.name?.trim() || props.title.trim() || parsedDirect.value;
      }
    }
    return props.title;
  });

  const nonCatalogPoster = computed<string | null>(() => {
    if (!isNonCat) return null;
    const key = coverKey();
    if (key && (customCoverExists() || hasDiskCover())) return ntvCoverUri(key);
    if (key && !coverChecked() && props.poster && isNtvCoverUri(props.poster)) return props.poster;
    if (isSource) {
      const raw = sourceRes()?.item.poster ?? libraryEntry()?.poster ?? nonNtvPropsPoster;
      return isHttpUrl(raw) ? raw!.trim() : null;
    }
    if (isDirect) {
      return directPageRes()?.inspected.poster ?? nonNtvPropsPoster ?? null;
    }
    return null;
  });

  const nonCatalogYear = computed<string | null>(() => {
    if (!isSource) return null;
    return sourceRes()?.item.year ?? libraryEntry()?.year ?? null;
  });

  const backdrop = computed(() =>
    isNonCat
      ? nonCatalogPoster()
      : (media()?.backdrop ?? props.backdrop ?? media()?.poster ?? props.poster ?? null),
  );
  const poster = computed(() =>
    isNonCat
      ? nonCatalogPoster()
      : (media()?.poster ?? props.poster ?? media()?.backdrop ?? props.backdrop ?? null),
  );
  /** The seasons of a multi-season show (a single season does not count as one). */
  const seasons = computed<Season[]>(() => {
    const list = detail()?.seasons ?? [];
    return list.length > 1 ? list : [];
  });
  const chosen = signal<number | null>(null);
  /** The current season: chosen, then opened-on, then last watched, then first; null without seasons. */
  const season = computed<Season | null>(() => {
    const list = seasons();
    if (list.length === 0) return null;
    const want = chosen() ?? props.season ?? lastSeasonOf(show);
    return list.find((s) => s.number === want) ?? list[0];
  });
  /** Effective season number even for single-season series (for episode chips & Stremio video IDs). */
  const activeSeasonNumber = computed<number | null>(() => {
    const s = season();
    if (s) return s.number;
    const allSeasons = detail()?.seasons ?? [];
    return allSeasons.length === 1 ? allSeasons[0].number : null;
  });
  /** Stremio `meta.videos[]` filtered to the active season. */
  const stremioVideos = computed(() => {
    const meta = stremioMeta();
    return meta ? videosForSeason(meta, activeSeasonNumber()) : [];
  });
  /** Episode count of the active season (for TMDB/Douban TV shows with Stremio stream addons). */
  const seasonEpisodeCount = computed<number | null>(() => {
    const s = season();
    if (s?.episodeCount) return s.episodeCount;
    const d = detail();
    if (!d || d.media.kind !== "tv") return null;
    if (d.seasons.length === 1 && d.seasons[0].episodeCount) return d.seasons[0].episodeCount;
    return d.episodeCount ?? null;
  });
  /** Snapshot for history, favorites, downloads and bindings, falling back to synthesized non-catalog or card info. */
  const snapshot = computed<MediaSnapshot>(() => {
    const m = media();
    if (m) return snapshotOf(props.catalog, m, season());
    if (isNonCat) {
      return {
        catalog: props.catalog,
        id: props.id,
        title: title(),
        poster: nonCatalogPoster(),
        backdrop: null,
        year: nonCatalogYear(),
        rating: null,
      };
    }
    return { catalog: props.catalog, id: props.id, title: props.title, poster: props.poster ?? null, backdrop: props.backdrop ?? null, year: null, rating: null };
  });
  /** Match target for source lookup: null for non-catalog items and while loading, title-only on failure or missing plugin. */
  const target = computed<MatchTarget | null>(() => {
    if (isNonCat) return null;
    const d = detail();
    if (d) return matchTargetOf(d, season());
    return detailRes.loading() ? null : titleTarget(props.title);
  });
  // Opened from the library: wait for details so multi-season binding targets the right season
  let preferred = false;
  effect(() => {
    if (isNonCat || preferred || !props.prefer || detailRes.loading()) return;
    preferred = true;
    const s = snapshot();
    untracked(() => setBinding({ catalog: s.catalog, id: s.id, season: s.season ?? null }, props.prefer!));
  });

  const directUrlDetail = computed<SourceDetail | null>(() => {
    if (parsedDirect?.kind !== "url") return null;
    return buildDirectUrlDetail(props.id, parsedDirect.value, title(), nonCatalogPoster());
  });

  const directSource = computed<DirectPlaybackSource | null>(() => {
    if (!isNonCat) return null;
    if (isSource) {
      const saved = savedInstance();
      const loading = !instancesLoaded() || sourceRes.loading();
      const err = sourceRes.error() ? errorMessage(sourceRes.error()) : null;
      return {
        instanceId: sourceInstanceId!,
        instanceName: saved?.name ?? sourceInstanceId!,
        detail: err ? null : (sourceRes() ?? null),
        loading,
        error: err,
        onRetry: () => sourceRes.refetch(),
        canDownload: true,
      };
    }

    if (!parsedDirect) {
      return {
        instanceId: DIRECT_CATALOG,
        instanceName: t("torrent.linkDirect"),
        detail: null,
        loading: false,
        error: t("torrent.invalidSource"),
        canDownload: false,
      };
    }

    if (parsedDirect.kind === "url") {
      return {
        instanceId: DIRECT_CATALOG,
        instanceName: t("torrent.linkDirect"),
        detail: directUrlDetail(),
        loading: false,
        error: null,
        canDownload: isHttpUrl(parsedDirect.value),
      };
    }

    if (parsedDirect.kind === "page") {
      const loading = !subscriptionsLoaded() || directPageRes.loading();
      const err = directPageRes.error() ? errorMessage(directPageRes.error()) : null;
      const payload = err ? null : (directPageRes() ?? null);
      const canDl = !!payload && payload.inspected.streams.some((s) => isHttpUrl(s.url));
      return {
        instanceId: DIRECT_CATALOG,
        instanceName: payload?.inspected.resolverName ?? t("torrent.linkWeb"),
        detail: payload?.detail ?? null,
        loading,
        error: err,
        emptyNote:
          !loading && !err && payload && !payload.detail
            ? (payload.inspected.resolveError ?? t("playback.no_resolver"))
            : null,
        onRetry: () => directPageRes.refetch(),
        canDownload: canDl,
      };
    }

    const loading = directTorrentRes.loading();
    const err = directTorrentRes.error() ? errorMessage(directTorrentRes.error()) : null;
    const payload = err ? null : (directTorrentRes() ?? null);
    return {
      instanceId: "torrent",
      instanceName: t("torrent.title"),
      detail: payload?.detail ?? null,
      loading,
      error: err,
      emptyNote: !loading && !err && payload && !payload.detail ? t("torrent.noVideos") : null,
      onRetry: () => directTorrentRes.refetch(),
      canDownload: false,
    };
  });

  const playback = createPlaybackController({
    media: snapshot,
    target,
    detail: () => (isNonCat ? null : isStremio ? stremioMeta() : detail()),
    defaultVideoId: () => (isNonCat ? null : (stremioMeta()?.defaultVideoId ?? null)),
    ...(isNonCat ? { directSource } : {}),
  });

  const nonCatalogHeroMeta = computed<NonCatalogHeroMeta | null>(() => {
    if (!isNonCat) return null;
    if (isSource) {
      const sd = sourceRes();
      const epCount = playback.episodes().length;
      const facts = [
        nonCatalogYear(),
        sd?.item.remarks ?? libraryEntry()?.remarks ?? null,
        epCount > 1 ? tn("media.episodes", epCount) : null,
      ]
        .filter(Boolean)
        .join(" · ");
      return {
        badge: savedInstance()?.name ?? null,
        facts,
      };
    }
    if (!parsedDirect) {
      return { badge: t("torrent.linkDirect"), facts: "" };
    }
    if (parsedDirect.kind === "url") {
      return { badge: t("torrent.linkDirect"), facts: "" };
    }
    if (parsedDirect.kind === "page") {
      const inspected = directPageRes()?.inspected;
      const epCount = playback.episodes().length;
      return {
        badge: t("torrent.linkWeb"),
        secondaryBadge: inspected?.resolverName ?? null,
        facts: epCount > 1 ? tn("media.episodes", epCount) : "",
      };
    }
    const inspection = directTorrentRes()?.inspection;
    const videoCount = inspection ? sortTorrentVideoFiles(inspection.files).length : 0;
    return {
      badge: t("torrent.title"),
      warningBadge: inspection?.isPrivate ? t("torrent.privateTorrent") : null,
      facts: videoCount > 1 ? tn("torrent.videoCount", videoCount) : "",
    };
  });

  const nonCatalogError = computed<string | null>(() => {
    if (!isNonCat) return null;
    if (isSource) return sourceRes.error() ? errorMessage(sourceRes.error()) : null;
    if (!parsedDirect) return t("torrent.invalidSource");
    if (parsedDirect.kind === "page") return directPageRes.error() ? errorMessage(directPageRes.error()) : null;
    if (parsedDirect.kind === "torrent" || parsedDirect.kind === "magnet") {
      return directTorrentRes.error() ? errorMessage(directTorrentRes.error()) : null;
    }
    return null;
  });

  const canMatchMetadata = computed(() => isSource && !!libraryEntry());
  const openMatchMetadata = () => {
    if (!sourceInstanceId) return;
    nav.push({
      name: "library-match",
      title: title(),
      entries: [{ instance: sourceInstanceId, itemId: props.id }],
    });
  };

  const toggleCurrentFavorite = () => {
    const m = media();
    if (m) {
      toggleFavorite(snapshotOf(props.catalog, m));
      return;
    }
    if (isNonCat) {
      const snap = snapshot();
      toggleFavorite({ ...snap, season: null });
    }
  };

  const Favorite = () => {
    const favorite = () => isFavorite(show);
    const canFavorite = () => isNonCat || !!media();
    return (
      <IconButton
        icon={favorite() ? "star-filled" : "star"}
        label={favorite() ? t("media.unfavorite") : t("media.favorite")}
        variant="glass"
        tone={favorite() ? "highlight" : "foreground"}
        disabled={!canFavorite()}
        onPress={toggleCurrentFavorite}
      />
    );
  };

  const DesktopFavorite = () => {
    const favorite = () => isFavorite(show);
    const canFavorite = () => isNonCat || !!media();
    return <FavoriteButton favorite={favorite()} disabled={!canFavorite()} onPress={toggleCurrentFavorite} />;
  };

  const DesktopNonCatalogActions = () => (
    <If when={isNonCat}>
      <If when={canMatchMetadata()}>
        <Button
          label={t("library.correct")}
          variant="secondary"
          size="lg"
          onPress={openMatchMetadata}
        />
      </If>
      <Button
        label={t("library.custom_cover")}
        variant="secondary"
        size="lg"
        busy={coverBusy()}
        disabled={coverBusy()}
        onPress={() => void pickCustomCover()}
      />
      <If when={customCoverExists()}>
        <Button
          label={t("library.reset_cover")}
          variant="secondary"
          size="lg"
          disabled={coverBusy()}
          onPress={() => void handleResetCover()}
        />
      </If>
    </If>
  );

  const NonCatalogActions = (actionsProps: { align: "center" | "start" }) => (
    <If when={isNonCat}>
      <View class={`gap-2 pt-3 ${actionsProps.align === "start" ? "items-start" : "items-center"}`}>
        <View class={`flex-row flex-wrap gap-2 ${actionsProps.align === "start" ? "justify-start" : "justify-center"}`}>
          <If when={canMatchMetadata()}>
            <Button
              label={t("library.correct")}
              variant="secondary"
              size="sm"
              onPress={openMatchMetadata}
            />
          </If>
          <Button
            label={t("library.custom_cover")}
            variant="secondary"
            size="sm"
            busy={coverBusy()}
            disabled={coverBusy()}
            onPress={() => void pickCustomCover()}
          />
          <If when={customCoverExists()}>
            <Button
              label={t("library.reset_cover")}
              variant="secondary"
              size="sm"
              disabled={coverBusy()}
              onPress={() => void handleResetCover()}
            />
          </If>
        </View>
      </View>
    </If>
  );

  const sourceName = computed(() => plugin?.manifest.name ?? stremioMeta()?.addonName ?? "");
  const hero: HeroProps = { title, backdrop, referer, detail: () => detail(), sourceName, nonCatalogMeta: nonCatalogHeroMeta };

  const desktop = FORM === "desktop";
  const tv = isTv();

  return (
    <Page title={title()} bar="overlay" onBack={() => nav.pop()} actions={desktop || tv ? undefined : <Favorite />}>
      <Scroll class="flex-1" scrollbar={desktop}>
        <View>
          <If
            when={desktop}
            else={
              <If
                when={tv}
                else={
                  <If
                    when={wideLayout()}
                    else={
                      <>
                        <Artwork src={backdrop()} referer={referer} ratio={activeForm() === "phone" ? 4 / 5 : 1} class="w-full">
                          <View class="absolute inset-0 bg-linear-to-b from-transparent from-40% to-background" style={POINTER_NONE} />
                          <View class={`absolute inset-x-0 bottom-0 items-center ${GAP.compact} px-6 pb-3`}>
                            <HeroHeading {...hero} align="center" />
                          </View>
                        </Artwork>
                        <View class={`pt-3 ${gutterX()}`}>
                          <PlayActions playback={playback} align="center" />
                          <NonCatalogActions align="center" />
                        </View>
                      </>
                    }
                  >
                    <SideHero {...hero}>
                      <PlayActions playback={playback} align="start" />
                      <NonCatalogActions align="start" />
                    </SideHero>
                  </If>
                }
              >
                <TvHero {...hero} poster={poster}>
                  <PlayActions
                    playback={playback}
                    align="start"
                    trailing={
                      <>
                        <DesktopFavorite />
                        <DesktopNonCatalogActions />
                      </>
                    }
                  />
                </TvHero>
              </If>
            }
          >
            <DesktopHero {...hero}>
              <PlayActions
                playback={playback}
                align="start"
                trailing={
                  <>
                    <DesktopFavorite />
                    <DesktopNonCatalogActions />
                  </>
                }
              />
            </DesktopHero>
          </If>

          <View class={`${GAP.section} pt-6 ${PAGE_END}`}>
            <EpisodeRows
              playback={playback}
              seasons={seasons()}
              onSeason={(n) => chosen.set(n)}
              stremioVideos={stremioVideos()}
              episodeCount={seasonEpisodeCount()}
              seasonNumber={activeSeasonNumber()}
            />
            <If
              when={!isNonCat}
              else={
                <>
                  <If when={nonCatalogError()}>
                    {(err) => (
                      <Empty icon="alert" title={t("media.load_failed")} description={err()} />
                    )}
                  </If>
                  <If when={isSource && !nonCatalogError() && !sourceRes.loading() && instancesLoaded() && sourceRes() === null}>
                    <Empty icon="film" title={t("media.not_found")} />
                  </If>
                  <If
                    when={
                      (parsedDirect?.kind === "torrent" || parsedDirect?.kind === "magnet") &&
                      !nonCatalogError() &&
                      !directTorrentRes.loading() &&
                      !!directTorrentRes() &&
                      !directTorrentRes()?.detail
                    }
                  >
                    <Empty icon="film" title={t("torrent.noVideos")} />
                  </If>
                  <If
                    when={
                      !!directTorrentRes()?.inspection.isPrivate && torrentSettings().mode === "external"
                    }
                  >
                    <Text class={`text-[13px] text-destructive ${gutterX()}`}>{t("torrent.unsupportedExternalPrivate")}</Text>
                  </If>
                </>
              }
            >
              <If
                when={!detailRes.error()}
                else={
                  <Empty icon="alert" title={t("media.load_failed")} description={errorMessage(detailRes.error())}>
                    <Button label={t("common.retry")} icon="refresh" variant="secondary" onPress={() => detailRes.refetch()} />
                  </Empty>
                }
              >
                <If
                  when={detail()}
                  else={
                    <If when={detailRes.loading()}>
                      <View class={`gap-3 ${gutterX()}`}>
                        <If when={!wideLayout()}>
                          <Skeleton class="h-6 w-20" round />
                        </If>
                        <View class="gap-2">
                          <Skeleton class="h-4 w-full" />
                          <Skeleton class="h-4 w-11/12" />
                          <Skeleton class="h-4 w-2/3" />
                        </View>
                      </View>
                    </If>
                  }
                >
                  {(d) => (
                    <View class={GAP.section}>
                      <Each of={d().sections} key={(s) => s.id}>
                        {(section) => (
                          <DetailSection
                            plugin={plugin}
                            id={props.id}
                            detail={d()}
                            referer={referer}
                            overview={!wideLayout()}
                            section={section()}
                          />
                        )}
                      </Each>
                    </View>
                  )}
                </If>
                <If when={detail() === null}>
                  <Empty icon="film" title={t("media.not_found")} />
                </If>
              </If>
            </If>
            <View class="h-6" />
          </View>
        </View>
      </Scroll>
      <Feedback state={feedback} />
    </Page>
  );
}

interface HeroProps {
  title: () => string;
  backdrop: () => string | null;
  referer: string | null;
  detail: () => Detail | null | undefined;
  sourceName: () => string;
  nonCatalogMeta?: () => NonCatalogHeroMeta | null;
}

function DesktopHero(props: HeroProps & { children: JSX.Element }) {
  const overview = () => props.detail()?.media.overview ?? null;
  const heroHeight = () => Math.max(420, Math.min(600, Math.round(windowSize().height * 0.68)));
  const backdropHeight = () => Math.max(heroHeight() + 96, Math.round(windowSize().height * 0.8));
  return (
    <>
      <View
        testID="desktop-media-backdrop"
        class="absolute inset-x-0 top-0"
        style={{ height: backdropHeight(), pointerEvents: "none" }}
      >
        <Artwork src={props.backdrop()} referer={props.referer} class="size-full" />
        <View class="absolute inset-y-0 left-0 w-4/5 bg-linear-to-r from-background from-15% via-background/75 to-transparent" />
        <View class="absolute inset-0 bg-linear-to-b from-transparent from-45% to-background" />
      </View>
      <View class="justify-end" style={{ minHeight: heroHeight() }}>
        <View class={`w-full max-w-[740px] gap-4 pt-16 pb-2 ${gutterX()}`}>
          <View class="max-w-[580px] gap-2">
            <HeroHeading {...props} align="start" />
          </View>
          <If when={overview()}>
            {(text) => (
              <View class="max-w-[580px]">
                <TextBlock text={text()} lines={3} flush />
              </View>
            )}
          </If>
          {props.children}
        </View>
      </View>
    </>
  );
}

/** 10-foot landscape TV hero: full-bleed backdrop behind a 2:3 poster card, title + badges + synopsis, and inline Play/Favorite/Source actions. */
function TvHero(props: HeroProps & { poster: () => string | null; children: JSX.Element }) {
  const overview = () => props.detail()?.media.overview ?? null;
  const heroHeight = () => Math.max(320, Math.min(440, Math.round(windowSize().height * 0.62)));
  const backdropHeight = () => Math.max(heroHeight() + 96, Math.round(windowSize().height * 0.78));
  return (
    <>
      <View
        testID="tv-media-backdrop"
        class="absolute inset-x-0 top-0"
        style={{ height: backdropHeight(), pointerEvents: "none" }}
      >
        <Artwork src={props.backdrop()} referer={props.referer} class="size-full" />
        <View class="absolute inset-y-0 left-0 w-4/5 bg-linear-to-r from-background from-15% via-background/80 to-transparent" />
        <View class="absolute inset-0 bg-linear-to-b from-transparent from-40% to-background" />
      </View>
      <View class="justify-end" style={{ minHeight: heroHeight() }}>
        <View class={`flex-row items-end gap-6 pt-20 pb-2 ${gutterX()}`}>
          <View testID="tv-media-poster" class="w-36 shrink-0">
            <Artwork
              src={props.poster()}
              referer={props.referer}
              ratio={2 / 3}
              class="w-full rounded-(--radius-artwork) border border-border"
            />
          </View>
          <View class="min-w-0 flex-1 gap-3">
            <View class="gap-2">
              <HeroHeading {...props} align="start" tv />
            </View>
            <If when={overview()}>
              {(text) => (
                <View class="max-w-[600px]">
                  <TextBlock text={text()} lines={3} flush />
                </View>
              )}
            </If>
            {props.children}
          </View>
        </View>
      </View>
    </>
  );
}

function SideHero(props: HeroProps & { children: JSX.Element }) {
  const overview = () => props.detail()?.media.overview ?? null;
  return (
    <>
      <View class="absolute inset-x-0 top-0" style={{ height: windowSize().height, pointerEvents: "none" }}>
        <Artwork src={props.backdrop()} referer={props.referer} class="size-full" />
        <View class="absolute inset-y-0 left-0 w-3/4 bg-linear-to-r from-background from-15% via-background/70 to-transparent" />
        <View class="absolute inset-0 bg-linear-to-b from-transparent from-55% to-background" />
      </View>
      <View class="justify-end pt-[env(safe-area-inset-top)]" style={{ minHeight: Math.round(windowSize().height * SIDE_HERO_HEIGHT) }}>
        <View class={`w-1/2 max-w-[560px] ${GAP.container} pt-20 ${gutterX()}`}>
          <View class="gap-2">
            <HeroHeading {...props} align="start" />
          </View>
          <If when={overview()}>{(text) => <TextBlock text={text()} lines={3} flush />}</If>
          {props.children}
        </View>
      </View>
    </>
  );
}

/** Logo (or bold title), facts + rating badge, and genres line shared by stacked, desktop, TV, and side heroes. */
function HeroHeading(props: HeroProps & { align: "center" | "start"; tv?: boolean }) {
  const start = () => props.align === "start";
  return (
    <>
      <If
        when={props.detail()?.media.logo}
        else={
          <Text
            class={`font-bold text-foreground line-clamp-2 ${
              props.tv
                ? "text-[34px] leading-[40px]"
                : start()
                  ? "text-[40px] leading-[46px]"
                  : "text-[32px] leading-[38px] text-center"
            }`}
          >
            {props.title()}
          </Text>
        }
      >
        {(logo) => (
          <View accessibilityLabel={props.title()} class={start() ? "h-28 w-full max-w-[400px]" : "h-24 w-4/5 items-center"}>
            <Artwork src={logo()} referer={props.referer} fit="contain" position={start() ? "left bottom" : undefined} class="size-full" />
          </View>
        )}
      </If>
      <If when={props.detail()}>
        {(d) => {
          const length = () => (d().episodeCount ? tn("media.episodes", d().episodeCount!) : d().runtime);
          const meta = () => [d().media.year, d().countries.slice(0, 2).join(" "), length()].filter(Boolean).join(" · ");
          return (
            <>
              <View class={`flex-row flex-wrap items-center gap-x-2 gap-y-1 ${start() ? "" : "justify-center"}`}>
                <Text class="text-[15px] text-muted-foreground line-clamp-1">{meta()}</Text>
                <If when={d().media.rating}>
                  {(rating) => {
                    const name = props.sourceName().trim();
                    const label = name ? `${name} ${rating().toFixed(1)}` : rating().toFixed(1);
                    return <Badge label={label} variant="outline" />;
                  }}
                </If>
              </View>
              <If when={d().genres.length > 0}>
                <Text class={`text-[13px] text-muted-foreground line-clamp-1 ${start() ? "" : "text-center"}`}>
                  {d().genres.slice(0, 4).join(" / ")}
                </Text>
              </If>
            </>
          );
        }}
      </If>
      <If when={props.nonCatalogMeta?.()}>
        {(nc) => (
          <View class={`flex-row flex-wrap items-center gap-x-2 gap-y-1 ${start() ? "" : "justify-center"}`}>
            <If when={nc().badge}>{(label) => <Badge label={label()} variant="neutral" />}</If>
            <If when={nc().secondaryBadge}>{(label) => <Badge label={label()} variant="outline" />}</If>
            <If when={nc().warningBadge}>{(label) => <Badge label={label()} variant="warning" />}</If>
            <If when={nc().facts}>
              {(facts) => <Text class="text-[15px] text-muted-foreground line-clamp-1">{facts()}</Text>}
            </If>
          </View>
        )}
      </If>
    </>
  );
}

/** Related items row: stays hidden when the plugin offers none, fails or comes up empty. */
function RelatedRow(props: { plugin: Plugin; id: string; title: string }) {
  const items = resource(() => props.id, (id, { signal }) => fetchRelated(props.plugin, id, signal));
  return (
    <If when={!items.error() && (items()?.length ?? 1) > 0}>
      <MediaRow title={props.title} plugin={props.plugin} items={items()} />
    </If>
  );
}

function DetailSection(props: { plugin?: Plugin; id: string; detail: Detail; referer: string | null; overview: boolean; section: Section }) {
  const d = props.detail;
  const title = (fallback: string) => props.section.title || fallback;
  const people = computed(() => creditsOf(props.detail));
  switch (props.section.builtin) {
    case "overview":
      return (
        <If when={props.overview ? d.media.overview : null}>
          {(text) => <TextBlock title={title(t("sections.overview"))} text={text()} />}
        </If>
      );
    case "people":
      return (
        <If when={people().length > 0}>
          <PeopleRow title={title(t("sections.cast"))} people={people()} referer={props.referer} />
        </If>
      );
    case "stills":
      return (
        <If when={d.backdrops.length > 0}>
          <ImageRow title={title(t("sections.stills"))} images={d.backdrops.slice(0, MAX_STILLS)} referer={props.referer} />
        </If>
      );
    case "related":
      return props.plugin ? <RelatedRow plugin={props.plugin} id={props.id} title={title(t("sections.related"))} /> : null;
    default:
      return props.plugin ? <SectionBlock plugin={props.plugin} section={props.section} quiet /> : null;
  }
}
