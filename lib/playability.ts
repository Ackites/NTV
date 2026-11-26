import { type Episode, type PlayLine, Plugins, Resolvers } from "ntv-native";
import { type Plugin, pluginsProviding } from "../store/plugins";
import { isConfigured, refOf } from "../store/settings";

export function resolverFor(url: string): Plugin | null {
  return (
    pluginsProviding("resolver").find((p) => isConfigured(p) && Plugins.hostAllowed(p.manifest.matches, url)) ?? null
  );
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

export async function playUrlOf(episode: Episode): Promise<PlayUrl> {
  if (episode.playable) return { url: episode.url, headers: episode.headers };
  const resolver = resolverFor(episode.url);
  if (!resolver) throw new Error("没有能解析这个地址的插件");
  const resolved = await Resolvers.resolve(refOf(resolver), episode.url);
  if (!resolved) throw new Error(`「${resolver.manifest.name}」没能解析这个地址`);
  return { url: resolved.url, headers: { ...episode.headers, ...resolved.headers } };
}
