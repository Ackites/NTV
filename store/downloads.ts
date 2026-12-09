// Offline downloads: a layer over the native Downloads module (ext/ntv-player, on Android Media3 downloads plus the foreground service).
// Every download is one episode whose id is built from the media, the line name and the episode index, with the metadata (the media snapshot, the playback source instance and film, the line, the episode) stored in the download,
// so the download list itself is the only source of truth (nothing is stored on the app side). Progress comes from polling: every second while a download runs with a page watching and every 5 seconds otherwise;
// with no page watching but downloads still running (in the background too) it polls every 5 seconds, for the renewal:
// when a cloud drive's signed direct link expires the native side marks the item renew, this resolves the stored episode once more and hands the new URL back (Downloads.renew),
// and the download carries on from where it stopped (the transfer engine waiting up to 30 seconds for a renewal). A URL stating an expiry is renewed 1 minute before it rather than waiting for the expiry.
import { batch, type Signal, signal, untracked } from "nsh";
import type { Episode, PlayLine } from "ntv-native";
import { type DownloadItem, Downloads, type DownloadState, type PlayMedia } from "ntv-player";
import { playUrlOf, renewDue } from "../lib/playability";
import { instanceById } from "./instances";
import { isSnapshot, type MediaKey, type MediaSnapshot, mediaKeyOf, sameMedia } from "./snapshot";

/** The metadata stored in a download, needed for offline playback and the history. */
export interface DownloadMeta {
  media: MediaSnapshot;
  instance: string;
  /** The source's name at download time, still shown after the source is deleted (its current name is used while it exists, see sourceNameOf). */
  sourceName: string;
  itemId: string;
  lineName: string;
  episodeIndex: number;
  episodeName: string;
  /** The episode as the source gave it, resolved once more on a renewal. */
  episode: Episode;
}

export interface Download {
  id: string;
  /** The episode downloaded (URL, headers, transfer settings). */
  media: PlayMedia;
  /** The link expired and a renewal is awaited. */
  renew: boolean;
  state: DownloadState;
  /** 0 to 100. */
  percent: number;
  bytes: number;
  addedAt: number;
  meta: DownloadMeta;
}

/** One media's downloads, ordered by line name and episode index. */
export interface DownloadGroup {
  media: MediaSnapshot;
  items: Download[];
}

const POLL_ACTIVE = 1000;
const POLL_IDLE = 5000;

const items = signal<Download[]>([]);
/** Fine-grained per-download signals created lazily by `downloadItemOf(id)` so only changing items notify UI chips. */
const itemSignals = new Map<string, Signal<Download | undefined>>();
/** Parsed metadata cache keyed by download id -> `{ raw, meta }` (eliminates repeated JSON.parse on 1 Hz polls). */
const metaCache = new Map<string, { raw: string; meta: DownloadMeta }>();

let watchers = 0;
let timer: ReturnType<typeof setTimeout> | undefined;
/** The downloads being renewed (by id), renewed once at a time. */
const renewing = new Set<string>();
/**
 * When the URL was last resolved (id → ms), so it is not done on every poll but only after RENEW_RETRY. A real expiry (the renew mark) waits only after a failure
 * while an early renewal (close to expiry) always waits, keeping a URL whose life is under a minute from being renewed constantly.
 */
const lastRenew = new Map<string, { at: number; ok: boolean }>();
const RENEW_RETRY = 30_000;

/** Memoized O(1) download index and grouped view rebuilt only when `items()` reference changes. */
let byIdCache: { list: Download[]; map: Map<string, Download> } | null = null;
let groupsCache: { list: Download[]; groups: DownloadGroup[]; byMedia: Map<string, DownloadGroup> } | null = null;

function indexById(): Map<string, Download> {
  const list = items();
  if (byIdCache !== null && byIdCache.list === list) return byIdCache.map;
  const map = new Map<string, Download>();
  for (let i = 0; i < list.length; i++) map.set(list[i].id, list[i]);
  byIdCache = { list, map };
  return map;
}

function groupsSnapshot(): { list: Download[]; groups: DownloadGroup[]; byMedia: Map<string, DownloadGroup> } {
  const list = items();
  if (groupsCache !== null && groupsCache.list === list) return groupsCache;
  const sorted = list.slice().sort((a, b) => b.addedAt - a.addedAt);
  const groups: DownloadGroup[] = [];
  const byMedia = new Map<string, DownloadGroup>();
  for (let i = 0; i < sorted.length; i++) {
    const d = sorted[i];
    const key = mediaKeyOf(d.meta.media);
    let group = byMedia.get(key);
    if (!group) {
      group = { media: d.meta.media, items: [d] };
      byMedia.set(key, group);
      groups.push(group);
    } else {
      group.items.push(d);
    }
  }
  for (let i = 0; i < groups.length; i++) {
    const g = groups[i].items;
    if (g.length > 1) {
      g.sort((a, b) => (a.meta.lineName < b.meta.lineName ? -1 : a.meta.lineName > b.meta.lineName ? 1 : a.meta.episodeIndex - b.meta.episodeIndex));
    }
  }
  groupsCache = { list, groups, byMedia };
  return groupsCache;
}

function syncItemSignals(nextById: Map<string, Download>) {
  if (itemSignals.size === 0) return;
  for (const [id, sig] of itemSignals) {
    const next = nextById.get(id);
    if (untracked(sig) !== next) sig.set(next);
  }
}

/** A download's id: media + line name + episode index. */
export const downloadId = (media: MediaKey, lineName: string, episodeIndex: number) =>
  `${mediaKeyOf(media)}|${lineName}|${episodeIndex}`;

/** Every download (subscribed where read). */
export const allDownloads = () => items();

/** One episode's download in O(1); undefined without one. */
export const downloadOf = (media: MediaKey, lineName: string, episodeIndex: number): Download | undefined =>
  indexById().get(downloadId(media, lineName, episodeIndex));

/** Fine-grained per-id download selector: only re-notifies when this specific download changes. */
export function downloadItemOf(id: string): Download | undefined {
  let sig = itemSignals.get(id);
  if (!sig) {
    const current = untracked(() => indexById().get(id));
    sig = signal<Download | undefined>(current);
    itemSignals.set(id, sig);
  }
  return sig();
}

/** Grouped by media with the most recently added first and ordered inside a group by line name and episode index (O(D) memoized). */
export function downloadGroups(): DownloadGroup[] {
  return groupsSnapshot().groups;
}

/** O(1) lookup of one media's download group; undefined when none exists. */
export function downloadGroupOf(media: MediaKey): DownloadGroup | undefined {
  return groupsSnapshot().byMedia.get(mediaKeyOf(media));
}

/**
 * One media's finished episodes by line, for offline playback. The URL, headers and file identity are the ones from the download (the cache of a single file goes by its identity,
 * so an expired signed direct link still reads locally) and the player reads the local cache directly.
 */
export function offlineLines(media: MediaKey): PlayLine[] {
  const group = downloadGroupOf(media);
  if (!group) return [];
  const lines: PlayLine[] = [];
  const byName = new Map<string, PlayLine>();
  const groupItems = group.items;
  for (let i = 0; i < groupItems.length; i++) {
    const d = groupItems[i];
    if (d.state !== "done") continue;
    let line = byName.get(d.meta.lineName);
    if (!line) {
      line = { name: d.meta.lineName, playable: true, episodes: [] };
      byName.set(d.meta.lineName, line);
      lines.push(line);
    }
    const { url, headers, key, connections, subtitles } = d.media;
    line.episodes.push({ name: d.meta.episodeName, url, playable: true, resolve: false, headers, key, connections, subtitles });
  }
  return lines;
}

/** Downloads one episode (meta.episode): the media URL and headers are resolved first (a cloud drive by its source itself and a web page's line through web resolving, which can be downloaded too) and then handed to the native download. */
export async function startDownload(meta: DownloadMeta) {
  const media = await playUrlOf(meta.episode, meta.instance);
  await Downloads.add({
    id: downloadId(meta.media, meta.lineName, meta.episodeIndex),
    media,
    title: `${meta.media.title} ${meta.episodeName}`,
    meta: JSON.stringify(meta),
  });
  poll();
}

/** A download whose link expired (`expired`) or is close to: the stored episode is resolved once more and the new URL handed back. */
async function renew(d: Download, expired: boolean) {
  const last = lastRenew.get(d.id);
  const waiting = !!last && Date.now() - last.at < RENEW_RETRY && (!expired || !last.ok);
  if (renewing.has(d.id) || waiting) return;
  renewing.add(d.id);
  lastRenew.set(d.id, { at: Date.now(), ok: false });
  try {
    const fresh = await playUrlOf(d.meta.episode, d.meta.instance);
    await Downloads.renew(d.id, fresh.url, fresh.headers, fresh.expiresAt ?? null);
    lastRenew.set(d.id, { at: Date.now(), ok: true });
  } catch (e) {
    console.warn(`ntv.downloads: renewing ${d.id} failed: ${e instanceof Error ? e.message : String(e)}`);
  } finally {
    renewing.delete(d.id);
  }
}

export function pauseDownload(id: string) {
  Downloads.pause(id);
  void refresh();
}

export function resumeDownload(id: string) {
  Downloads.resume(id);
  poll();
}

/** On app start-up: the download list is read once and, with something still running (left over from last time and carrying on), polling starts (which the renewal needs). */
export function startDownloadPolling() {
  poll();
}

export function removeDownload(id: string) {
  Downloads.remove(id);
  metaCache.delete(id);
  const next = untracked(items).filter((d) => d.id !== id);
  batch(() => {
    items.set(next);
    itemSignals.get(id)?.set(undefined);
  });
}

/** Deletes all of one media's downloads. */
export function removeDownloads(media: MediaKey) {
  const prev = untracked(items);
  const next: Download[] = [];
  const removedIds: string[] = [];
  for (let i = 0; i < prev.length; i++) {
    const d = prev[i];
    if (sameMedia(d.meta.media, media)) {
      Downloads.remove(d.id);
      metaCache.delete(d.id);
      removedIds.push(d.id);
    } else {
      next.push(d);
    }
  }
  if (removedIds.length === 0) return;
  batch(() => {
    items.set(next);
    for (let i = 0; i < removedIds.length; i++) {
      itemSignals.get(removedIds[i])?.set(undefined);
    }
  });
}

let progressCache: { list: Download[]; value: number | null } | null = null;

/** The average progress (0 to 1) of the running downloads (downloading, waiting); null without any (memoized single pass). */
export function activeProgress(): number | null {
  const list = items();
  if (progressCache !== null && progressCache.list === list) return progressCache.value;
  let count = 0;
  let sum = 0;
  for (let i = 0; i < list.length; i++) {
    const d = list[i];
    if (d.state === "downloading" || d.state === "queued") {
      count += 1;
      sum += d.percent;
    }
  }
  const value = count === 0 ? null : sum / count / 100;
  progressCache = { list, value };
  return value;
}

/**
 * Starts polling when a page mounts, returning the stop function (one timer however many pages watch). The timer is not stopped when no page watches any more:
 * the next poll decides between falling back to every 5 seconds (with something running) and stopping.
 */
export function watchDownloads(): () => void {
  watchers += 1;
  if (watchers === 1) poll();
  return () => {
    watchers -= 1;
  };
}

/** Reads once and schedules the next accordingly: always polling while a page watches and otherwise every 5 seconds only while downloads run (for the renewal). */
function poll() {
  clearTimeout(timer);
  void refresh().then(() => {
    const list = untracked(items);
    let active = false;
    for (let i = 0; i < list.length; i++) {
      if (list[i].state === "downloading" || list[i].state === "queued") {
        active = true;
        break;
      }
    }
    if (watchers > 0) timer = setTimeout(poll, active ? POLL_ACTIVE : POLL_IDLE);
    else if (active) timer = setTimeout(poll, POLL_IDLE);
  });
}

function sameHeaders(a: Record<string, string> | undefined, b: Record<string, string> | undefined): boolean {
  if (a === b) return true;
  if (!a || !b) return false;
  const aKeys = Object.keys(a);
  if (aKeys.length !== Object.keys(b).length) return false;
  for (let i = 0; i < aKeys.length; i++) {
    const k = aKeys[i];
    if (a[k] !== b[k]) return false;
  }
  return true;
}

/** Compares immutable/dynamic fields of two Download snapshots to preserve object identity when unchanged. */
function sameDownload(prev: Download, next: DownloadItem, meta: DownloadMeta): boolean {
  return (
    prev.state === next.state &&
    prev.percent === next.percent &&
    prev.bytes === next.bytes &&
    prev.renew === next.renew &&
    prev.addedAt === next.addedAt &&
    prev.meta === meta &&
    prev.media.url === next.media.url &&
    prev.media.key === next.media.key &&
    prev.media.expiresAt === next.media.expiresAt &&
    prev.media.connections === next.media.connections &&
    prev.media.renewable === next.media.renewable &&
    sameHeaders(prev.media.headers, next.media.headers)
  );
}

/**
 * Reads once from the native module, caching parsed metadata by `(id, rawMeta)`, skipping unchanged snapshots to avoid UI re-renders,
 * and renewing items marked for renewal or approaching expiry.
 */
export function refresh(): Promise<void> {
  return Promise.resolve(Downloads.list()).then((list) => {
    const prevList = untracked(items);
    const prevById = byIdCache !== null && byIdCache.list === prevList ? byIdCache.map : new Map(prevList.map((d) => [d.id, d]));

    const parsed: Download[] = [];
    const nextById = new Map<string, Download>();
    let changed = list.length !== prevList.length;

    for (let i = 0; i < list.length; i++) {
      const raw = list[i];
      const meta = parseMetaCached(raw.id, raw.meta);
      if (!meta || typeof raw.media?.url !== "string" || !raw.media.url) {
        if (raw.state !== "removing") removeUnreadable(raw.id);
        changed = true;
        continue;
      }
      const prev = prevById.get(raw.id);
      let entry: Download;
      if (prev && sameDownload(prev, raw, meta)) {
        entry = prev;
      } else {
        entry = {
          id: raw.id,
          media: raw.media,
          renew: raw.renew,
          state: raw.state,
          percent: raw.percent,
          bytes: raw.bytes,
          addedAt: raw.addedAt,
          meta,
        };
        changed = true;
      }
      if (!changed && prevList[parsed.length] !== entry) changed = true;
      parsed.push(entry);
      nextById.set(entry.id, entry);
    }

    if (parsed.length !== prevList.length) changed = true;

    // Prune stale metadata cache entries for deleted downloads.
    if (metaCache.size > nextById.size) {
      for (const id of metaCache.keys()) {
        if (!nextById.has(id)) metaCache.delete(id);
      }
    }

    if (changed) {
      byIdCache = { list: parsed, map: nextById };
      batch(() => {
        items.set(parsed);
        syncItemSignals(nextById);
      });
    }

    const now = Date.now();
    for (let i = 0; i < parsed.length; i++) {
      const d = parsed[i];
      const active = d.state === "downloading" || d.state === "queued";
      if (d.renew) void renew(d, true);
      else if (active && renewDue(d.media, now)) void renew(d, false);
    }
  });
}

/** The unreadable downloads already asked to be deleted, deleted once each. */
const discarded = new Set<string>();

/**
 * A download whose metadata cannot be read (an old format, damaged data) cannot be seen or deleted in the UI, so it goes along with the data already downloaded and gives the space back to the user.
 * (One whose episode itself cannot be read is deleted by the native side at start-up.)
 */
function removeUnreadable(id: string) {
  if (discarded.has(id)) return;
  discarded.add(id);
  console.warn(`ntv.downloads: deleting the unreadable download ${id}`);
  Downloads.remove(id);
}

/** The source name in a group title and in offline playback: the current name while the source exists (following a rename) and the one recorded at download time once it is deleted. */
export const sourceNameOf = (meta: DownloadMeta) => instanceById(meta.instance)?.name ?? meta.sourceName;

/** The source name recorded when this media was downloaded on the source `instance` (used by offline playback after the source is deleted); undefined without a download. */
export function downloadedSourceName(media: MediaKey, instance: string): string | undefined {
  const group = downloadGroupOf(media);
  if (!group) return undefined;
  for (let i = 0; i < group.items.length; i++) {
    if (group.items[i].meta.instance === instance) return group.items[i].meta.sourceName;
  }
  return undefined;
}

function parseMetaCached(id: string, raw: string): DownloadMeta | null {
  const cached = metaCache.get(id);
  if (cached !== undefined && cached.raw === raw) return cached.meta;
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return null;
  }
  if (!isMeta(parsed)) return null;
  metaCache.set(id, { raw, meta: parsed });
  return parsed;
}

function isMeta(v: unknown): v is DownloadMeta {
  if (typeof v !== "object" || v === null) return false;
  const m = v as Record<string, unknown>;
  return (
    isSnapshot(m.media) &&
    typeof m.instance === "string" &&
    typeof m.sourceName === "string" &&
    typeof m.itemId === "string" &&
    typeof m.lineName === "string" &&
    typeof m.episodeIndex === "number" &&
    typeof m.episodeName === "string" &&
    typeof m.episode === "object" &&
    m.episode !== null &&
    typeof (m.episode as Record<string, unknown>).url === "string"
  );
}
