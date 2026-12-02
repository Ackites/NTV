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

/** A media's caption: the downloaded episodes, then how many are running, paused and failed, each only when there are any. */
export function groupCaption(items: Pick<Download, "state">[]): string {
  const count = (state: Download["state"]) => items.filter((d) => d.state === state).length;
  const done = count("done");
  const active = count("downloading") + count("queued");
  const failed = count("failed");
  const paused = count("paused");
  const parts = [
    done > 0 ? tn("downloads.done", done) : null,
    active > 0 ? t("downloads.active", { count: active }) : null,
    paused > 0 ? t("downloads.paused", { count: paused }) : null,
    failed > 0 ? t("downloads.failed", { count: failed }) : null,
  ];
  return parts.filter(Boolean).join(" · ") || t("common.none");
}

/** The caption of the downloads item in "我的": the finished episodes with the running ones added, or none without a single one. */
export function downloadCaption(items: Pick<Download, "state">[]): string {
  if (items.length === 0) return t("common.none");
  const active = items.filter((d) => d.state === "downloading" || d.state === "queued").length;
  const done = tn("downloads.episodes", items.filter((d) => d.state === "done").length);
  return active > 0 ? `${done} · ${t("downloads.active", { count: active })}` : done;
}

/** Bytes written as MB / GB. */
export function formatBytes(bytes: number): string {
  if (bytes >= 1024 ** 3) return `${(bytes / 1024 ** 3).toFixed(1)} GB`;
  return `${Math.max(0, Math.round(bytes / 1024 ** 2))} MB`;
}
