// Unit tests for the quality and the video information: how preferences map to levels, the names and the lines of the info panel.
import { setLocale } from "nsh/i18n";
import { expect, test } from "nsh/test";
import { preferenceFor, tierLabel, tierOf } from "./quality";
import { formatBitrate, formatFrameRate, infoFacts } from "./stream-info";

const HEIGHTS = [2160, 1080, 720, 480];

test("清晰度：选最高一档记 highest，其余记高度；按偏好算出会播的一档", () => {
  setLocale("zh-CN");
  expect(preferenceFor(2160, HEIGHTS)).toBe("highest");
  expect(preferenceFor(720, HEIGHTS)).toBe(720);
  expect(tierOf("auto", HEIGHTS)).toBe(null);
  expect(tierOf("highest", HEIGHTS)).toBe(2160);
  expect(tierOf(720, HEIGHTS)).toBe(720);
  // 720p is remembered and the next film only has 1080 / 576 / 360: the highest level not above it
  expect(tierOf(720, [1080, 576, 360])).toBe(576);
  // All above the preference: the lowest level
  expect(tierOf(360, [1080, 720])).toBe(720);
  expect(tierOf(720, [])).toBe(null);
});

test("清晰度：档名", () => {
  setLocale("zh-CN");
  expect([2160, 4320, 1440, 1080, 720].map(tierLabel)).toEqual(["4K", "4K", "2K", "1080p", "720p"]);
});

test("视频信息：各行按知道的写，不知道的不写", () => {
  setLocale("zh-CN");
  expect(formatBitrate(18_240_000)).toBe("18.2 Mbps");
  expect(formatBitrate(640_000)).toBe("640 kbps");
  expect(formatFrameRate(23.976023)).toBe("23.976 fps");
  expect(formatFrameRate(25)).toBe("25 fps");
  const facts = infoFacts({
    video: { width: 3840, height: 2160, frameRate: 23.976, codec: "HEVC", range: "杜比视界 P8", bitDepth: 10, bitrate: 0, decoder: "c2.qti.hevc.decoder" },
    audio: { codec: "TrueHD", channels: "7.1", sampleRate: 48000, bitrate: 0, decoder: "ffmpeg-6.0.1" },
    droppedFrames: 3,
    displayHdr: ["HDR10", "HLG"],
  });
  expect(facts).toEqual([
    { label: "画面", value: "3840×2160 · 23.976 fps" },
    { label: "视频", value: "HEVC · 杜比视界 P8 · 10-bit" },
    { label: "视频解码", value: "c2.qti.hevc.decoder" },
    { label: "音频", value: "TrueHD · 7.1 · 48 kHz" },
    { label: "音频解码", value: "ffmpeg-6.0.1" },
    { label: "音频输出", value: "PCM 解码" },
    { label: "丢帧", value: "3" },
    { label: "屏幕", value: "HDR10 / HLG" },
  ]);
  const passthroughFacts = infoFacts({
    video: null,
    audio: { codec: "TrueHD", channels: "7.1", sampleRate: 48000, bitrate: 0, decoder: "ad_spdif", passthrough: true },
    droppedFrames: 0,
    displayHdr: [],
    audioPassthroughCapabilities: ["AC-3", "E-AC-3", "TrueHD"],
  });
  expect(passthroughFacts).toEqual([
    { label: "音频", value: "TrueHD · 7.1 · 48 kHz" },
    { label: "音频解码", value: "ad_spdif" },
    { label: "音频输出", value: "源码直通" },
    { label: "HDMI 直通", value: "AC-3 / E-AC-3 / TrueHD" },
    { label: "屏幕", value: "SDR" },
  ]);
  // An episode just changed with no formats reported yet: only the screen line
  expect(infoFacts({ video: null, audio: null, droppedFrames: 0, displayHdr: [] })).toEqual([{ label: "屏幕", value: "SDR" }]);
  expect(infoFacts(null)).toEqual([]);
});
