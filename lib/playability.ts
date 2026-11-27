import { type Episode, type PlayLine, Plugins, Resolvers } from "ntv-native";
import type { Plugin } from "../store/plugins";
import { activeResolvers } from "../store/resolvers";
import { refOf } from "../store/settings";
import { cancellable } from "./cancel";

/** The match results remembered per host: @match only looks at the host and a show of a thousand episodes usually shares one, so Rust is not asked for every episode. Changing the resolver plugins (or their order or enablement) drops it. */
let memo = { key: "", byHost: new Map<string, Plugin | null>() };

/** The plugin that can resolve `url` (the first enabled and available one in the user's priority); null without one. */
export function resolverFor(url: string): Plugin | null {
  const resolvers = activeResolvers();
  if (resolvers.length === 0) return null;
  // The scheme counts too: only http(s) is matched
  let host: string;
  try {
    const parsed = new URL(url);
    host = `${parsed.protocol}//${parsed.hostname}`;
  } catch {
    return null;
  }
  const key = resolvers.map((p) => `${p.manifest.id}@${p.manifest.version}`).join(",");
  if (memo.key !== key) memo = { key, byHost: new Map() };
  let hit = memo.byHost.get(host);
  if (hit === undefined) {
    hit = resolvers.find((p) => Plugins.hostAllowed(p.manifest.matches, url)) ?? null;
    memo.byHost.set(host, hit);
  }
  return hit;
}

/** This episode can play. */
export const canPlay = (episode: Episode): boolean => episode.playable || resolverFor(episode.url) !== null;

/** This line has a playable episode. */
export const lineCanPlay = (line: PlayLine): boolean => line.episodes.some(canPlay);

/** The index of the first playable line; -1 without one. */
export const firstPlayableLine = (lines: readonly PlayLine[]): number => lines.findIndex(lineCanPlay);

export interface PlayUrl {
  url: string;
  headers: Record<string, string>;
}

export async function playUrlOf(episode: Episode, signal?: AbortSignal): Promise<PlayUrl> {
  if (episode.playable) return { url: episode.url, headers: episode.headers };
  const resolver = resolverFor(episode.url);
  if (!resolver) throw new Error("没有能解析这个地址的插件");
  const resolved = await Resolvers.resolve(cancellable(refOf(resolver), signal), episode.url);
  if (!resolved) throw new Error(`「${resolver.manifest.name}」没能解析这个地址`);
  return { url: resolved.url, headers: { ...episode.headers, ...resolved.headers } };
}
