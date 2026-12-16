// Compact live P2P BitTorrent HUD pill for the player overlay.
// Subscribes to `activeTorrentStats()` and `activeTorrentHandle()` and displays only an icon or
// spinner plus live numeric state (peers, speed, buffer percent, paused/error state) with zero
// explanatory prose.
import { computed, Text, View } from "nsh";
import type { TorrentStats } from "ntv-torrent";
import { t } from "../../lib/i18n";
import { activeTorrentHandle, activeTorrentStats } from "../../store/torrent";
import { GAP, Icon, PAD_X, PAD_Y, Spinner, TABULAR } from "../../ui";

const POINTER_NONE = { pointerEvents: "none" } as const;
const MB = 1024 * 1024;
const KB = 1024;

/** Formats transfer throughput into a compact numeric label (`6.4 MB/s`, `420 KB/s`, `0.0 MB/s`). */
export function formatTorrentSpeed(bytesPerSec: number): string {
  if (!Number.isFinite(bytesPerSec) || bytesPerSec <= 0) return "0.0 MB/s";
  if (bytesPerSec >= MB) return `${(bytesPerSec / MB).toFixed(1)} MB/s`;
  if (bytesPerSec >= KB) return `${Math.round(bytesPerSec / KB)} KB/s`;
  return `${Math.round(bytesPerSec)} B/s`;
}

/** Formats live `TorrentStats` into a compact, zero-prose numeric HUD string. */
export function formatTorrentHudText(stats: TorrentStats): string {
  const speed = formatTorrentSpeed(stats.downloadBytesPerSec);
  const pct = Math.max(0, Math.min(100, Math.round((Number.isFinite(stats.progress) ? stats.progress : 0) * 100)));
  switch (stats.state) {
    case "resolving":
      return stats.peersLive > 0 || stats.downloadBytesPerSec > 0
        ? `${stats.peersLive} · ${speed}`
        : t("torrent.resolving");
    case "buffering":
      return stats.peersLive > 0 ? `${stats.peersLive} · ${pct}% · ${speed}` : `${pct}% · ${speed}`;
    case "streaming":
      return `${stats.peersLive} · ${speed}`;
    case "paused":
      return `${t("torrent.paused")} · ${pct}%`;
    case "error":
      return stats.error?.trim() || t("torrent.error");
  }
}

export function TorrentHud(props: { class?: string }) {
  const stats = computed(() => activeTorrentStats());
  const visible = computed(() => stats() !== null || activeTorrentHandle() !== null);
  const state = computed(() => stats()?.state ?? "resolving");
  const busy = computed(() => state() === "resolving" || state() === "buffering");
  const isError = computed(() => state() === "error");
  const label = computed(() => {
    const s = stats();
    return s ? formatTorrentHudText(s) : t("torrent.resolving");
  });

  return (
    <If when={visible()}>
      <View
        class={`flex-row items-center ${GAP.compact} rounded-full border border-glass-border bg-scrim ${PAD_X.element} ${PAD_Y.tight} ${props.class ?? ""}`}
        style={POINTER_NONE}
        accessibilityLabel={label()}
      >
        <If
          when={busy()}
          else={
            <Icon
              name={isError() ? "alert" : state() === "paused" ? "pause" : "bolt"}
              size="sm"
              tone={isError() ? "destructive" : "on-scrim"}
            />
          }
        >
          <Spinner size="sm" tone="on-scrim" />
        </If>
        <Text
          class={`text-[12px] font-semibold line-clamp-1 ${isError() ? "text-destructive" : "text-scrim-foreground"}`}
          style={TABULAR}
        >
          {label()}
        </Text>
      </View>
    </If>
  );
}
