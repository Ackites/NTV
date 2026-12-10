// The download state texts: on an episode chip and in the downloads page's captions.
import type { Download } from "../store/downloads";
import { type MessageKey, t, tn } from "./i18n";

const STATE_KEYS: Partial<Record<Download["state"], MessageKey>> = {
  done: "downloads.state.done",
  paused: "downloads.state.paused",
  failed: "downloads.state.failed",
  removing: "downloads.state.removing",
};

/** One episode's state: downloaded, 45%, waiting, paused, failed, being deleted. */
export function stateLabel(d: Pick<Download, "state" | "percent">): string {
  if (d.state === "downloading") return `${Math.floor(d.percent)}%`;
  return t(STATE_KEYS[d.state] ?? "downloads.state.queued");
}

/** A media's caption: the downloaded episodes, then how many are running, paused and failed, each only when there are any (single-pass zero-filter loop). */
export function groupCaption(items: readonly Pick<Download, "state">[]): string {
  let done = 0;
  let active = 0;
  let paused = 0;
  let failed = 0;
  for (const item of items) {
    if (item.state === "done") done += 1;
    else if (item.state === "downloading" || item.state === "queued") active += 1;
    else if (item.state === "paused") paused += 1;
    else if (item.state === "failed") failed += 1;
  }
  const parts: string[] = [];
  if (done > 0) parts.push(tn("downloads.done", done));
  if (active > 0) parts.push(t("downloads.active", { count: active }));
  if (paused > 0) parts.push(t("downloads.paused", { count: paused }));
  if (failed > 0) parts.push(t("downloads.failed", { count: failed }));
  return parts.join(" · ") || t("common.none");
}

/** The caption of the downloads item in "我的": the finished episodes with the running ones added, or none without a single one (single-pass). */
export function downloadCaption(items: readonly Pick<Download, "state">[]): string {
  if (items.length === 0) return t("common.none");
  let active = 0;
  let doneCount = 0;
  for (const { state } of items) {
    if (state === "done") doneCount += 1;
    else if (state === "downloading" || state === "queued") active += 1;
  }
  const done = tn("downloads.episodes", doneCount);
  return active > 0 ? `${done} · ${t("downloads.active", { count: active })}` : done;
}

const GB = 1024 ** 3;
const MB = 1024 ** 2;

/** Bytes written as MB / GB. */
export const formatBytes = (bytes: number): string =>
  bytes >= GB ? `${(bytes / GB).toFixed(1)} GB` : `${Math.max(0, Math.round(bytes / MB))} MB`;
