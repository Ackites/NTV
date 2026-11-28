// Where a third-party plugin comes from: tidying, downloading and validating a subscription URL, recognizing and validating a pasted script and deciding on updates. It holds no state (the subscriptions are in store/subscriptions).
import { type Capability, type PluginManifest, Plugins } from "ntv-native";
import { errorMessage } from "./error";

/** The size limit of a plugin file (bytes): the built-in ones are only tens of KB and anything beyond is mostly not a plugin. */
export const MAX_SIZE = 512 * 1024;

/** The download timeout (ms). */
const TIMEOUT = 20_000;

/** A plugin downloaded (or pasted) and validated. */
export interface Downloaded {
  /** The subscription URL; null for a pasted script. */
  url: string | null;
  source: string;
  manifest: PluginManifest;
}

/** The capabilities' names as the user sees them. */
export const CAPABILITY_LABELS: Record<Capability, string> = {
  catalog: "媒体库",
  source: "播放源",
  resolver: "网页解析",
  theme: "主题",
};

/**
 * Tidies the URL the user filled in: surrounding whitespace trimmed and http(s) only accepted,
 * with a GitHub file page (`github.com/user/repo/blob/branch/path`) turned into the raw file URL. An invalid URL throws a Chinese reason.
 */
export function normalizePluginUrl(input: string): string {
  const url = input.trim();
  if (!url) throw new Error("请填写插件地址");
  if (!/^https?:\/\/[^\s/?#]+[^\s]*$/i.test(url)) throw new Error("插件地址应以 http:// 或 https:// 开头");
  const github = /^https:\/\/github\.com\/([^/]+)\/([^/]+)\/(?:blob|raw)\/(.+)$/i.exec(url);
  return github ? `https://raw.githubusercontent.com/${github[1]}/${github[2]}/${github[3]}` : url;
}

const TOO_LARGE = "文件过大，不像是 NTV 插件";

/** Downloads the text at a URL, throwing a Chinese reason on a network failure or an oversized file. When the declared size in the headers is already too large the body is not read. */
export async function downloadText(url: string): Promise<string> {
  let text: string;
  try {
    const response = await fetch(url, { signal: AbortSignal.timeout(TIMEOUT) });
    if (!response.ok) throw new Error(`服务器返回 HTTP ${response.status}`);
    if (Number(response.headers.get("content-length")) > MAX_SIZE) throw new Error(TOO_LARGE);
    text = await response.text();
  } catch (e) {
    if (e instanceof Error && e.message === TOO_LARGE) throw e;
    throw new Error(`下载失败：${errorMessage(e)}`);
  }
  if (text.length > MAX_SIZE) throw new Error(TOO_LARGE);
  return text;
}

/** Whether what was pasted is a plugin script (with an `==NTVPlugin==` declaration block) rather than a URL. */
export const isScript = (text: string) => text.includes("==NTVPlugin==");

/** Validates a pasted script's size and manifest, throwing a Chinese reason when it is not a valid plugin. */
export function checkScript(text: string): Downloaded {
  if (text.length > MAX_SIZE) throw new Error(TOO_LARGE);
  return checkPlugin(null, text.trim());
}

/** Reads a source's manifest, throwing a Chinese reason when it is not a valid plugin. */
export function checkPlugin(url: string | null, source: string): Downloaded {
  try {
    return { url, source, manifest: Plugins.manifest(source) };
  } catch (e) {
    throw new Error(`不是有效的 NTV 插件：${errorMessage(e)}`);
  }
}

/** Downloads a plugin file and reads its manifest. */
export async function downloadPlugin(url: string): Promise<Downloaded> {
  return checkPlugin(url, await downloadText(url));
}

/** The hosts a plugin can reach that the installed version cannot. */
export const addedHosts = (current: PluginManifest, next: PluginManifest): string[] =>
  next.hosts.filter((h) => !current.hosts.includes(h));

/**
 * How the remote version relates to the installed one:
 * - latest: the version is no higher than the installed one, so no update;
 * - mismatch: the id changed and the URL now holds another plugin, so no update;
 * - auto: it can be updated directly (no newly reachable hosts);
 * - confirm: newly reachable hosts need the user's confirmation.
 */
export type UpdateKind = "latest" | "mismatch" | "auto" | "confirm";

export function updateKind(current: PluginManifest, next: PluginManifest): UpdateKind {
  if (next.id !== current.id) return "mismatch";
  if (next.version <= current.version) return "latest";
  return addedHosts(current, next).length > 0 ? "confirm" : "auto";
}

/** The reachable hosts as the user sees them, with `*` written "任意域名". */
export function describeHosts(hosts: readonly string[]): string {
  if (hosts.length === 0) return "不联网";
  return hosts.map((h) => (h === "*" ? "任意域名" : h)).join("、");
}

/** The note for the user to confirm: the version, the capabilities and the reachable hosts. */
export function describeAccess(manifest: PluginManifest): string {
  const provides = manifest.provides.map((c) => CAPABILITY_LABELS[c]).join("、");
  return `版本 ${manifest.version} · 提供：${provides}\n可访问：${describeHosts(manifest.hosts)}\n插件的脚本在本机沙箱中运行，只能访问以上域名。请只添加你信任的插件。`;
}
