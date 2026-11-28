// Offline downloads: a layer over the native Downloads module (ext/ntv-player, on Android Media3 downloads plus the foreground service).
// Every download is one episode whose id is built from the media, the line name and the episode index, with the metadata (the media snapshot, the playback source instance and film, the line, the episode) stored in the download,
import { signal } from "nsh";
import type { Episode, PlayLine } from "ntv-native";
import { type DownloadItem, Downloads } from "ntv-player";
import { playUrlOf } from "../lib/playability";
import { isSnapshot, type MediaKey, type MediaSnapshot, mediaKeyOf, sameMedia } from "./snapshot";

/** The metadata stored in a download, needed for offline playback and the history. */
export interface DownloadMeta {
  media: MediaSnapshot;
  instance: string;
  itemId: string;
  lineName: string;
  episodeIndex: number;
  episodeName: string;
}

export type DownloadState = "queued" | "downloading" | "paused" | "done" | "failed" | "removing";

export interface Download {
  id: string;
  url: string;
  headers: Record<string, string>;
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

const STATES: DownloadState[] = ["queued", "downloading", "paused", "done", "failed", "removing"];

const items = signal<Download[]>([]);
let watchers = 0;
let timer: ReturnType<typeof setTimeout> | undefined;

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

export function offlineLines(media: MediaKey): PlayLine[] {
  const lines: PlayLine[] = [];
  for (const d of downloadGroups().find((g) => sameMedia(g.media, media))?.items ?? []) {
    if (d.state !== "done") continue;
    let line = lines.find((l) => l.name === d.meta.lineName);
    if (!line) {
      line = { name: d.meta.lineName, playable: true, episodes: [] };
      lines.push(line);
    }
    line.episodes.push({ name: d.meta.episodeName, url: d.url, playable: true, headers: d.headers });
  }
  return lines;
}

export async function startDownload(meta: DownloadMeta, episode: Episode) {
  const { url, headers } = await playUrlOf(episode);
  await Downloads.add({
    id: downloadId(meta.media, meta.lineName, meta.episodeIndex),
    url,
    headers,
    title: `${meta.media.title} ${meta.episodeName}`,
    meta: JSON.stringify(meta),
  });
  refresh();
}

export function pauseDownload(id: string) {
  Downloads.pause(id);
  refresh();
}

export function resumeDownload(id: string) {
  Downloads.resume(id);
  refresh();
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

export function watchDownloads(): () => void {
  watchers += 1;
  if (watchers === 1) poll();
  return () => {
    watchers -= 1;
    if (watchers === 0) clearTimeout(timer);
  };
}

function poll() {
  clearTimeout(timer);
  refresh();
  if (watchers === 0) return;
  const active = items().some((d) => d.state === "downloading" || d.state === "queued");
  timer = setTimeout(poll, active ? POLL_ACTIVE : POLL_IDLE);
}

export function refresh() {
  void Promise.resolve(Downloads.list()).then((list) => items.set(list.flatMap((d) => parseItem(d) ?? [])));
}

function parseItem(d: DownloadItem): Download | null {
  let meta: unknown;
  try {
    meta = JSON.parse(d.meta);
  } catch {
    return null;
  }
  if (!isMeta(meta)) return null;
  const state = STATES.includes(d.state as DownloadState) ? (d.state as DownloadState) : "queued";
  return { id: d.id, url: d.url, headers: d.headers, state, percent: d.percent, bytes: d.bytes, addedAt: d.addedAt, meta };
}

function isMeta(v: unknown): v is DownloadMeta {
  if (typeof v !== "object" || v === null) return false;
  const m = v as Record<string, unknown>;
  return (
    isSnapshot(m.media) &&
    typeof m.instance === "string" &&
    typeof m.itemId === "string" &&
    typeof m.lineName === "string" &&
    typeof m.episodeIndex === "number" &&
    typeof m.episodeName === "string"
  );
}
