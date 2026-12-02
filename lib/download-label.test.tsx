// Unit tests for the download state texts, in both languages (each case sets the locale it checks).
import { setLocale } from "nsh/i18n";
import { expect, test } from "nsh/test";
import { downloadCaption, formatBytes, groupCaption, stateLabel } from "./download-label";

test("下载状态：进度取整，其余按状态", () => {
  setLocale("zh-CN");
  expect(stateLabel({ state: "downloading", percent: 45.8 })).toBe("45%");
  expect(stateLabel({ state: "done", percent: 100 })).toBe("已下载");
  expect(stateLabel({ state: "queued", percent: 0 })).toBe("等待");
  expect(stateLabel({ state: "paused", percent: 30 })).toBe("已暂停");
  expect(stateLabel({ state: "failed", percent: 30 })).toBe("失败");
});

test("下载页说明：已下载、下载中、暂停、失败分别计数", () => {
  setLocale("zh-CN");
  expect(groupCaption([{ state: "done" }, { state: "done" }, { state: "downloading" }, { state: "queued" }])).toBe("已下载 2 集 · 下载中 2");
  expect(groupCaption([{ state: "failed" }, { state: "paused" }])).toBe("暂停 1 · 失败 1");
  expect(groupCaption([])).toBe("暂无");
});

test("“我的”里的下载：下完的集数，有进行中的另写，没有时为暂无", () => {
  setLocale("zh-CN");
  expect(downloadCaption([])).toBe("暂无");
  expect(downloadCaption([{ state: "done" }, { state: "paused" }])).toBe("1 集");
  expect(downloadCaption([{ state: "done" }, { state: "downloading" }, { state: "queued" }])).toBe("1 集 · 下载中 2");
});

test("download texts in English, singular and plural", () => {
  setLocale("en-US");
  expect(stateLabel({ state: "done", percent: 100 })).toBe("Downloaded");
  expect(groupCaption([{ state: "done" }, { state: "downloading" }])).toBe("1 episode downloaded · 1 downloading");
  expect(groupCaption([{ state: "done" }, { state: "done" }])).toBe("2 episodes downloaded");
  expect(downloadCaption([])).toBe("None");
  expect(downloadCaption([{ state: "done" }, { state: "done" }, { state: "failed" }])).toBe("2 episodes");
});

test("字节数：不到 1 GB 写 MB，以上写 GB", () => {
  expect(formatBytes(0)).toBe("0 MB");
  expect(formatBytes(350 * 1024 * 1024)).toBe("350 MB");
  expect(formatBytes(1.5 * 1024 ** 3)).toBe("1.5 GB");
});
