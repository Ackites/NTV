import { type ExtensionManifest, Library } from "ntv-native";
import { errorMessage } from "./error";

const MAX_SIZE = 512 * 1024;

/** The download timeout (ms). */
const TIMEOUT = 20_000;

export interface Downloaded {
  url: string;
  source: string;
  manifest: ExtensionManifest;
}

/**
 * with a GitHub file page (`github.com/user/repo/blob/branch/path`) turned into the raw file URL. An invalid URL throws a Chinese reason.
 */
export function normalizeExtensionUrl(input: string): string {
  const url = input.trim();
  if (!url) throw new Error("请填写扩展地址");
  if (!/^https?:\/\/[^\s/?#]+[^\s]*$/i.test(url)) throw new Error("扩展地址应以 http:// 或 https:// 开头");
  const github = /^https:\/\/github\.com\/([^/]+)\/([^/]+)\/(?:blob|raw)\/(.+)$/i.exec(url);
  return github ? `https://raw.githubusercontent.com/${github[1]}/${github[2]}/${github[3]}` : url;
}

export async function downloadExtension(url: string): Promise<Downloaded> {
  let source: string;
  try {
    const response = await fetch(url, { signal: AbortSignal.timeout(TIMEOUT) });
    if (!response.ok) throw new Error(`服务器返回 HTTP ${response.status}`);
    source = await response.text();
  } catch (e) {
    throw new Error(`下载失败：${errorMessage(e)}`);
  }
  if (source.length > MAX_SIZE) throw new Error("文件过大，不像是 NTV 扩展");
  let manifest: ExtensionManifest;
  try {
    manifest = Library.manifest(source);
  } catch (e) {
    throw new Error(`不是有效的 NTV 扩展：${errorMessage(e)}`);
  }
  return { url, source, manifest };
}

export const addedHosts = (current: ExtensionManifest, next: ExtensionManifest): string[] =>
  next.hosts.filter((h) => !current.hosts.includes(h));

/**
 * How the remote version relates to the installed one:
 * - latest: the version is no higher than the installed one, so no update;
 * - auto: it can be updated directly (no newly reachable hosts);
 * - confirm: newly reachable hosts need the user's confirmation.
 */
export type UpdateKind = "latest" | "mismatch" | "auto" | "confirm";

export function updateKind(current: ExtensionManifest, next: ExtensionManifest): UpdateKind {
  if (next.id !== current.id) return "mismatch";
  if (next.version <= current.version) return "latest";
  return addedHosts(current, next).length > 0 ? "confirm" : "auto";
}

export function describeAccess(manifest: ExtensionManifest): string {
  const hosts = manifest.hosts.length > 0 ? manifest.hosts.join("、") : "不联网";
  return `版本 ${manifest.version}\n可访问：${hosts}\n扩展的脚本在本机沙箱中运行，只能访问以上域名。请只添加你信任的扩展。`;
}
