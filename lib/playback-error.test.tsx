// Unit tests for the playback error texts: exact matches, HTTP status codes, prefix grouping and unknown codes.
import { setLocale } from "nsh/i18n";
import { expect, test } from "nsh/test";
import { describePlaybackError } from "./playback-error";

test("HTTP 状态码区分失效、无权限与服务器出错", () => {
  setLocale("zh-CN");
  const bad = (status?: number) =>
    describePlaybackError({ message: "Source error", code: "ERROR_CODE_IO_BAD_HTTP_STATUS", status });
  expect(bad(503)).toBe("视频服务器出错（503）");
  expect(bad(404)).toBe("视频资源已失效（404）");
  expect(bad(403)).toBe("没有访问视频的权限（403）");
  expect(bad(302)).toBe("视频服务器返回异常（302）");
  expect(bad()).toBe("视频服务器返回异常");
});

test("常见错误码逐个对应", () => {
  setLocale("zh-CN");
  expect(describePlaybackError({ message: "x", code: "ERROR_CODE_IO_NETWORK_CONNECTION_FAILED" })).toBe(
    "网络连接失败，请检查网络",
  );
  expect(describePlaybackError({ message: "播放器不可用", code: "ERR_PLAYER_UNAVAILABLE" })).toBe("播放器不可用");
});

test("其余错误码按前缀归类", () => {
  setLocale("zh-CN");
  expect(describePlaybackError({ message: "x", code: "ERROR_CODE_IO_UNSPECIFIED" })).toBe("网络异常，视频加载失败");
  expect(describePlaybackError({ message: "x", code: "ERROR_CODE_PARSING_CONTAINER_MALFORMED" })).toBe(
    "视频数据损坏或格式不支持",
  );
  expect(describePlaybackError({ message: "x", code: "ERROR_CODE_DECODER_INIT_FAILED" })).toBe("视频解码失败");
});

test("认不出或缺少错误码时显示未知错误，不透出原始信息", () => {
  setLocale("zh-CN");
  expect(describePlaybackError({ message: "Source error", code: "ERROR_CODE_UNSPECIFIED" })).toBe("未知错误");
  // The player gave a reason (SMB): it is used instead of guessing from the error code
  expect(
    describePlaybackError({ message: "Source error", code: "ERROR_CODE_IO_UNSPECIFIED", reason: "SMB 登录失败：用户名或密码不对" }),
  ).toBe("SMB 登录失败：用户名或密码不对");
  expect(describePlaybackError({ message: "Source error" })).toBe("未知错误");
});

test("playback errors in English", () => {
  setLocale("en-US");
  expect(describePlaybackError({ message: "x", code: "ERROR_CODE_IO_BAD_HTTP_STATUS", status: 404 })).toBe("The video is gone (404)");
  expect(describePlaybackError({ message: "x", code: "ERROR_CODE_IO_NETWORK_CONNECTION_FAILED" })).toBe("Network connection failed, check the network");
  expect(describePlaybackError({ message: "x", code: "ERROR_CODE_DECODER_INIT_FAILED" })).toBe("Video decoding failed");
  expect(describePlaybackError({ message: "x" })).toBe("Unknown error");
});
