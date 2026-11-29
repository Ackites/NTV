// The user text of a playback error: the error code the player reports (ExoPlayer's getErrorCodeName) and the HTTP status code become Chinese explanations,
// using the reason the player gives when it can be read directly (reason, such as an SMB login failure).
// The raw error code and message are not shown to the user and the caller logs them.

/** The error the player reports (the same as components/VideoPlayer's error event). */
export interface PlaybackError {
  message: string;
  code?: string;
  status?: number;
  /** The Chinese reason the player gives that can be shown directly (an SMB login failure, a missing file and so on). */
  reason?: string;
}

/** An unrecognized error code. */
const UNKNOWN = "未知错误";

/** The common error codes matched one by one. */
const EXACT: Record<string, string> = {
  ERR_PLAYER_UNAVAILABLE: "播放器不可用",
  ERROR_CODE_IO_NETWORK_CONNECTION_FAILED: "网络连接失败，请检查网络",
  ERROR_CODE_IO_NETWORK_CONNECTION_TIMEOUT: "网络连接超时",
  ERROR_CODE_TIMEOUT: "加载超时",
  ERROR_CODE_IO_CLEARTEXT_NOT_PERMITTED: "不允许使用明文 HTTP 地址",
  ERROR_CODE_IO_FILE_NOT_FOUND: "视频资源不存在",
  ERROR_CODE_IO_INVALID_HTTP_CONTENT_TYPE: "视频地址返回的不是视频",
  ERROR_CODE_IO_NO_PERMISSION: "没有访问视频的权限",
  ERROR_CODE_PARSING_CONTAINER_UNSUPPORTED: "不支持这种视频格式",
  ERROR_CODE_PARSING_MANIFEST_UNSUPPORTED: "不支持这种播放列表格式",
  ERROR_CODE_DECODING_FORMAT_UNSUPPORTED: "设备不支持这种视频编码",
  ERROR_CODE_DECODING_FORMAT_EXCEEDS_CAPABILITIES: "视频规格超出设备的解码能力",
  ERROR_CODE_BEHIND_LIVE_WINDOW: "直播进度已过期，请重试",
};

/** The rest grouped by prefix, the earlier ones matching first. */
const PREFIXES: ReadonlyArray<readonly [string, string]> = [
  ["ERROR_CODE_IO_", "网络异常，视频加载失败"],
  ["ERROR_CODE_PARSING_", "视频数据损坏或格式不支持"],
  ["ERROR_CODE_DECOD", "视频解码失败"],
  ["ERROR_CODE_AUDIO_TRACK_", "音频输出失败"],
  ["ERROR_CODE_DRM_", "视频受版权保护，无法播放"],
];

/** Explained by HTTP status code, telling a dead resource from a lack of permission and a server failure. */
function describeHttpStatus(status: number | undefined): string {
  if (!status) return "视频服务器返回异常";
  if (status === 404 || status === 410) return `视频资源已失效（${status}）`;
  if (status === 401 || status === 403) return `没有访问视频的权限（${status}）`;
  if (status >= 500) return `视频服务器出错（${status}）`;
  return `视频服务器返回异常（${status}）`;
}

/** The error explanation for the user (without the "播放失败" prefix). */
export function describePlaybackError(error: PlaybackError): string {
  if (error.reason) return error.reason;
  const code = error.code ?? "";
  if (code === "ERROR_CODE_IO_BAD_HTTP_STATUS" || (error.status ?? 0) > 0) return describeHttpStatus(error.status);
  const exact = EXACT[code];
  if (exact) return exact;
  for (const [prefix, text] of PREFIXES) {
    if (code.startsWith(prefix)) return text;
  }
  return UNKNOWN;
}
