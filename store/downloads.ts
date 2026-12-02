// Offline downloads: a layer over the native Downloads module (ext/ntv-player, on Android Media3 downloads plus the foreground service).
// Every download is one episode whose id is built from the media, the line name and the episode index, with the metadata (the media snapshot, the playback source instance and film, the line, the episode) stored in the download,
// so the download list itself is the only source of truth (nothing is stored on the app side). Progress comes from polling: every second while a download runs with a page watching and every 5 seconds otherwise;
// with no page watching but downloads still running (in the background too) it polls every 5 seconds, for the renewal:
// when a cloud drive's signed direct link expires the native side marks the item renew, this resolves the stored episode once more and hands the new URL back (Downloads.renew),
// and the download carries on from where it stopped (the transfer engine waiting up to 30 seconds for a renewal). A URL stating an expiry is renewed 1 minute before it rather than waiting for the expiry.
import { signal } from "nsh";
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

/** A download's id: media + line name + episode index. */
export const downloadId = (media: MediaKey, lineName: string, episodeIndex: number) =>
  `${mediaKeyOf(media)}|${lineName}|${episodeIndex}`;

/** Every download (subscribed where read). */
export const allDownloads = () => items();

/** One episode's download; undefined without one. */
export const downloadOf = (media: MediaKey, lineName: string, episodeIndex: number) => {
  const id = downloadId(media, lineName, episodeIndex);
  return items().find((d) => d.id === id);
};

/** Grouped by media with the most recently added first and ordered inside a group by line name and episode index. */
export function downloadGroups(): DownloadGroup[] {
  const groups: DownloadGroup[] = [];
  for (const d of [...items()].sort((a, b) => b.addedAt - a.addedAt)) {
    const group = groups.find((g) => sameMedia(g.media, d.meta.media));
    if (group) group.items.push(d);
    else groups.push({ media: d.meta.media, items: [d] });
  }
  for (const g of groups) {
    g.items.sort((a, b) => a.meta.lineName.localeCompare(b.meta.lineName) || a.meta.episodeIndex - b.meta.episodeIndex);
  }
  return groups;
}

/**
 * One media's finished episodes by line, for offline playback. The URL, headers and file identity are the ones from the download (the cache of a single file goes by its identity,
 * so an expired signed direct link still reads locally) and the player reads the local cache directly.
 */
export function offlineLines(media: MediaKey): PlayLine[] {
  const lines: PlayLine[] = [];
  for (const d of downloadGroups().find((g) => sameMedia(g.media, media))?.items ?? []) {
    if (d.state !== "done") continue;
    let line = lines.find((l) => l.name === d.meta.lineName);
    if (!line) {
      line = { name: d.meta.lineName, playable: true, episodes: [] };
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
  items.set(items().filter((d) => d.id !== id));
}

/** Deletes all of one media's downloads. */
export function removeDownloads(media: MediaKey) {
  for (const d of items()) if (sameMedia(d.meta.media, media)) Downloads.remove(d.id);
  items.set(items().filter((d) => !sameMedia(d.meta.media, media)));
}

/** The average progress (0 to 1) of the running downloads (downloading, waiting); null without any. It fills the ring of the download button at the top of a tablet's home page. */
export function activeProgress(): number | null {
  const active = items().filter((d) => d.state === "downloading" || d.state === "queued");
  if (active.length === 0) return null;
  return active.reduce((sum, d) => sum + d.percent, 0) / active.length / 100;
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
    const active = items().some((d) => d.state === "downloading" || d.state === "queued");
    if (watchers > 0) timer = setTimeout(poll, active ? POLL_ACTIVE : POLL_IDLE);
    else if (active) timer = setTimeout(poll, POLL_IDLE);
  });
}

/**
 * Reads once from the native module, skipping entries with broken metadata, and renews along the way the ones marked for renewal and the running ones close to expiry.
 * (The native list is synchronous while the stand-ins of the headless tests return Promises, and both are accepted.)
 */
export function refresh(): Promise<void> {
  return Promise.resolve(Downloads.list()).then((list) => {
    const parsed: Download[] = [];
    for (const d of list) {
      const item = parseItem(d);
      if (item) parsed.push(item);
      else if (d.state !== "removing") removeUnreadable(d.id);
    }
    items.set(parsed);
    for (const d of parsed) {
      const active = d.state === "downloading" || d.state === "queued";
      if (d.renew) void renew(d, true);
      else if (active && renewDue(d.media)) void renew(d, false);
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
export const downloadedSourceName = (media: MediaKey, instance: string) =>
  items().find((d) => d.meta.instance === instance && sameMedia(d.meta.media, media))?.meta.sourceName;

function parseItem(d: DownloadItem): Download | null {
  let meta: unknown;
  try {
    meta = JSON.parse(d.meta);
  } catch {
    return null;
  }
  if (!isMeta(meta)) return null;
  if (typeof d.media?.url !== "string" || !d.media.url) return null;
  return { id: d.id, media: d.media, renew: d.renew, state: d.state, percent: d.percent, bytes: d.bytes, addedAt: d.addedAt, meta };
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
