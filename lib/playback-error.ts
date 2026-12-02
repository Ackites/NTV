// The user text of a playback error: the error code the player reports (ExoPlayer's getErrorCodeName) and the HTTP status code become
// explanations in the language shown, using the reason the player gives when it can be read directly (reason, such as an SMB login failure).
// The raw error code and message are not shown to the user and the caller logs them.
import { type MessageKey, t } from "./i18n";

/** The error the player reports (the same as components/VideoPlayer's error event). */
export interface PlaybackError {
  message: string;
  code?: string;
  status?: number;
  /** A reason the player gives that can be shown directly (an SMB login failure, a missing file and so on). */
  reason?: string;
}

/** The common error codes matched one by one. */
const EXACT = {
  ERR_PLAYER_UNAVAILABLE: "playback_error.player_unavailable",
  ERROR_CODE_IO_NETWORK_CONNECTION_FAILED: "playback_error.connection_failed",
  ERROR_CODE_IO_NETWORK_CONNECTION_TIMEOUT: "playback_error.connection_timeout",
  ERROR_CODE_TIMEOUT: "playback_error.timeout",
  ERROR_CODE_IO_CLEARTEXT_NOT_PERMITTED: "playback_error.cleartext",
  ERROR_CODE_IO_FILE_NOT_FOUND: "playback_error.not_found",
  ERROR_CODE_IO_INVALID_HTTP_CONTENT_TYPE: "playback_error.not_video",
  ERROR_CODE_IO_NO_PERMISSION: "playback_error.no_permission",
  ERROR_CODE_PARSING_CONTAINER_UNSUPPORTED: "playback_error.container_unsupported",
  ERROR_CODE_PARSING_MANIFEST_UNSUPPORTED: "playback_error.playlist_unsupported",
  ERROR_CODE_DECODING_FORMAT_UNSUPPORTED: "playback_error.codec_unsupported",
  ERROR_CODE_DECODING_FORMAT_EXCEEDS_CAPABILITIES: "playback_error.exceeds_device",
  ERROR_CODE_BEHIND_LIVE_WINDOW: "playback_error.behind_live",
} as const satisfies Record<string, MessageKey>;

/** The rest grouped by prefix, the earlier ones matching first. */
const PREFIXES = [
  ["ERROR_CODE_IO_", "playback_error.network"],
  ["ERROR_CODE_PARSING_", "playback_error.parsing"],
  ["ERROR_CODE_DECOD", "playback_error.decoding"],
  ["ERROR_CODE_AUDIO_TRACK_", "playback_error.audio_output"],
  ["ERROR_CODE_DRM_", "playback_error.drm"],
] as const satisfies ReadonlyArray<readonly [string, MessageKey]>;

/** Explained by HTTP status code, telling a dead resource from a lack of permission and a server failure. */
function describeHttpStatus(status: number | undefined): string {
  if (!status) return t("playback_error.server");
  if (status === 404 || status === 410) return t("playback_error.gone", { status });
  if (status === 401 || status === 403) return t("playback_error.forbidden", { status });
  if (status >= 500) return t("playback_error.server_error", { status });
  return t("playback_error.server_status", { status });
}

/** The error explanation for the user (without the "playback failed" prefix). */
export function describePlaybackError(error: PlaybackError): string {
  if (error.reason) return error.reason;
  const code = error.code ?? "";
  if (code === "ERROR_CODE_IO_BAD_HTTP_STATUS" || (error.status ?? 0) > 0) return describeHttpStatus(error.status);
  if (code in EXACT) return t(EXACT[code as keyof typeof EXACT]);
  for (const [prefix, key] of PREFIXES) {
    if (code.startsWith(prefix)) return t(key);
  }
  return t("playback_error.unknown");
}
