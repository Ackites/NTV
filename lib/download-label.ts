// The download state texts: on an episode chip and in the downloads page's captions.
import type { Download } from "../store/downloads";

/** One episode's state: downloaded, 45%, waiting, paused, failed, being deleted. */
export function stateLabel(d: Pick<Download, "state" | "percent">): string {
  switch (d.state) {
    case "done":
      return "已下载";
    case "downloading":
      return `${Math.floor(d.percent)}%`;
    case "paused":
      return "已暂停";
    case "failed":
      return "失败";
    case "removing":
      return "删除中";
    default:
      return "等待";
  }
}

/** A media's caption: "已下载 3 集", adding " · 下载中 2" while some are running and " · 失败 1" for failures. */
export function groupCaption(items: Pick<Download, "state">[]): string {
  const count = (state: Download["state"]) => items.filter((d) => d.state === state).length;
  const done = count("done");
  const active = count("downloading") + count("queued");
  const failed = count("failed");
  const paused = count("paused");
  const parts = [done > 0 ? `已下载 ${done} 集` : null, active > 0 ? `下载中 ${active}` : null, paused > 0 ? `暂停 ${paused}` : null, failed > 0 ? `失败 ${failed}` : null];
  return parts.filter(Boolean).join(" · ") || "无";
}

/** The caption of the downloads item in "我的": the finished episodes with the running ones added ("3 集 · 下载中 2") and "暂无" without a single one. */
export function downloadCaption(items: Pick<Download, "state">[]): string {
  if (items.length === 0) return "暂无";
  const active = items.filter((d) => d.state === "downloading" || d.state === "queued").length;
  const done = items.filter((d) => d.state === "done").length;
  return active > 0 ? `${done} 集 · 下载中 ${active}` : `${done} 集`;
}

/** Bytes written as MB / GB. */
export function formatBytes(bytes: number): string {
  if (bytes >= 1024 ** 3) return `${(bytes / 1024 ** 3).toFixed(1)} GB`;
  return `${Math.max(0, Math.round(bytes / 1024 ** 2))} MB`;
}
