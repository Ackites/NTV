// The download state texts: on an episode chip and in the downloads page's captions.
import type { Download } from "../store/downloads";
import { t, tn } from "./i18n";

/** One episode's state: downloaded, 45%, waiting, paused, failed, being deleted. */
export function stateLabel(d: Pick<Download, "state" | "percent">): string {
  switch (d.state) {
    case "done":
      return t("downloads.state.done");
    case "downloading":
      return `${Math.floor(d.percent)}%`;
    case "paused":
      return t("downloads.state.paused");
    case "failed":
      return t("downloads.state.failed");
    case "removing":
      return t("downloads.state.removing");
    default:
      return t("downloads.state.queued");
  }
}

/** A media's caption: the downloaded episodes, then how many are running, paused and failed, each only when there are any (single-pass zero-filter loop). */
export function groupCaption(items: readonly Pick<Download, "state">[]): string {
  let done = 0;
  let active = 0;
  let paused = 0;
  let failed = 0;
  for (let i = 0; i < items.length; i++) {
    switch (items[i].state) {
      case "done":
        done += 1;
        break;
      case "downloading":
      case "queued":
        active += 1;
        break;
      case "paused":
        paused += 1;
        break;
      case "failed":
        failed += 1;
        break;
    }
  }
  let out = "";
  if (done > 0) out = tn("downloads.done", done);
  if (active > 0) {
    const s = t("downloads.active", { count: active });
    out = out ? `${out} · ${s}` : s;
  }
  if (paused > 0) {
    const s = t("downloads.paused", { count: paused });
    out = out ? `${out} · ${s}` : s;
  }
  if (failed > 0) {
    const s = t("downloads.failed", { count: failed });
    out = out ? `${out} · ${s}` : s;
  }
  return out || t("common.none");
}

/** The caption of the downloads item in "我的": the finished episodes with the running ones added, or none without a single one (single-pass). */
export function downloadCaption(items: readonly Pick<Download, "state">[]): string {
  if (items.length === 0) return t("common.none");
  let active = 0;
  let doneCount = 0;
  for (let i = 0; i < items.length; i++) {
    const s = items[i].state;
    if (s === "done") doneCount += 1;
    else if (s === "downloading" || s === "queued") active += 1;
  }
  const done = tn("downloads.episodes", doneCount);
  return active > 0 ? `${done} · ${t("downloads.active", { count: active })}` : done;
}

const GB = 1024 ** 3;
const MB = 1024 ** 2;

/** Bytes written as MB / GB. */
export function formatBytes(bytes: number): string {
  if (bytes >= GB) return `${(bytes / GB).toFixed(1)} GB`;
  return `${Math.max(0, Math.round(bytes / MB))} MB`;
}
