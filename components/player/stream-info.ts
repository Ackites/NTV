// The video information (the "info" in the playback settings): the StreamInfo the player reports becomes lines of "name: value", leaving out what is unknown.
import type { StreamInfo } from "../VideoPlayer";
import { t } from "../../lib/i18n";

export interface InfoFact {
  label: string;
  value: string;
}

/** The bitrate: Mbps (one decimal) from 1 Mbps up and kbps below. */
export function formatBitrate(bps: number): string {
  if (bps >= 1_000_000) return `${(bps / 1_000_000).toFixed(1)} Mbps`;
  return `${Math.round(bps / 1000)} kbps`;
}

/** The frame rate: a whole number as it is and the rest with three decimals and trailing zeros removed (23.976, 29.97). */
export function formatFrameRate(fps: number): string {
  return `${Number.isInteger(fps) ? fps : Number(fps.toFixed(3))} fps`;
}

const join = (parts: (string | false | null | undefined)[]) => parts.filter(Boolean).join(" · ");

export function infoFacts(info: StreamInfo | null): InfoFact[] {
  if (!info) return [];
  const facts: InfoFact[] = [];
  const v = info.video;
  if (v) {
    const size = v.width > 0 && v.height > 0 ? `${v.width}×${v.height}` : "";
    const picture = join([size, v.frameRate > 0 && formatFrameRate(v.frameRate)]);
    if (picture) facts.push({ label: t("player.info.picture"), value: picture });
    const video = join([v.codec, v.range, v.bitDepth > 0 && `${v.bitDepth}-bit`, v.bitrate > 0 && formatBitrate(v.bitrate)]);
    if (video) facts.push({ label: t("player.info.video"), value: video });
    if (v.decoder) facts.push({ label: t("player.info.video_decoder"), value: v.decoder });
  }
  const a = info.audio;
  if (a) {
    const audio = join([
      a.codec,
      a.channels,
      a.sampleRate > 0 && `${Number((a.sampleRate / 1000).toFixed(1))} kHz`,
      a.bitrate > 0 && formatBitrate(a.bitrate),
    ]);
    if (audio) facts.push({ label: t("player.info.audio"), value: audio });
    if (a.decoder) facts.push({ label: t("player.info.audio_decoder"), value: a.decoder });
    facts.push({
      label: t("player.info.audio_output"),
      value: a.passthrough ? t("player.info.audio_output_passthrough") : t("player.info.audio_output_pcm"),
    });
  }
  if (info.audioPassthroughCapabilities && info.audioPassthroughCapabilities.length > 0) {
    facts.push({
      label: t("player.info.audio_output_capabilities"),
      value: info.audioPassthroughCapabilities.join(" / "),
    });
  }
  if (v) facts.push({ label: t("player.info.dropped"), value: String(info.droppedFrames) });
  facts.push({ label: t("player.info.display"), value: info.displayHdr.length > 0 ? info.displayHdr.join(" / ") : "SDR" });
  return facts;
}
