// Whether it can play: an episode holds a directly playable media URL, or its playback source resolves one itself (resolve: true, source.resolve)
// or a web resolver plugin declares it can resolve that site (@match); a line can play when it has a playable episode.
// The source matching, the resume position and the playback page's lines and episodes all decide by this, so the rules live in one place.
// Before playback an episode becomes what really reaches the player (playUrlOf): the URL, the headers and the transfer settings (see docs/transfer.md).
import { type Episode, type PlayLine, Plugins, Resolvers, type Resolved, Sources } from "ntv-native";
import type { PlayMedia } from "ntv-player";
import { activate, instanceById } from "../store/instances";
import type { Plugin } from "../store/plugins";
import { activeResolvers, activeResolversVersion } from "../store/resolvers";
import { refOf } from "../store/settings";
import { cancellable } from "./cancel";
import { isDirectTorrentUrl, parseDirectTorrentUrl, resolveDirectTorrentUrl } from "./direct-torrent";
import { t } from "./i18n";

const MAX_HOST_CACHE = 512;
const SIMPLE_ORIGIN = /^https?:\/\/[a-z0-9.-]+(?=[/?#]|$)/;

/** The match results remembered per host: @match only looks at the host and a show of a thousand episodes usually shares one, so Rust is not asked for every episode. Changing the resolver plugins (or their order or enablement) drops it. */
let memoVersion = -1;
const memoByHost = new Map<string, Plugin | null>();

/** Fast `scheme://hostname` extractor for standard http(s) URLs, falling back to WHATWG `new URL` for userinfo, ports, IPv6, or uppercase/non-ASCII. */
function extractSchemeHost(url: string): string | null {
  const match = SIMPLE_ORIGIN.exec(url);
  if (match) return match[0];
  try {
    const { protocol, hostname } = new URL(url);
    return `${protocol}//${hostname}`;
  } catch {
    return null;
  }
}

/** The plugin that can resolve `url` (the first enabled and available one in the user's priority); null without one. */
export function resolverFor(url: string): Plugin | null {
  const resolvers = activeResolvers();
  if (resolvers.length === 0) return null;
  const host = extractSchemeHost(url);
  if (host === null) return null;
  const version = activeResolversVersion();
  if (memoVersion !== version) {
    memoVersion = version;
    memoByHost.clear();
  }
  let hit = memoByHost.get(host);
  if (hit === undefined) {
    hit = resolvers.find((r) => Plugins.hostAllowed(r.manifest.matches, url)) ?? null;
    if (memoByHost.size >= MAX_HOST_CACHE) memoByHost.clear();
    memoByHost.set(host, hit);
  }
  return hit;
}

/** This episode can play. */
export const canPlay = (episode: Episode): boolean =>
  episode.playable || episode.resolve || parseDirectTorrentUrl(episode.url) !== null || resolverFor(episode.url) !== null;

/** This line has a playable episode. */
export const lineCanPlay = (line: PlayLine): boolean => line.episodes.some(canPlay);

/** The index of the first playable line; -1 without one. */
export const firstPlayableLine = (lines: readonly PlayLine[]): number => lines.findIndex(lineCanPlay);

/** A resolved URL is renewed this long (ms) before it expires, so playback and downloads never hit the expiry. */
export const RENEW_AHEAD = 60_000;

/** Whether this episode's URL should be renewed early: renewable, with a known expiry less than RENEW_AHEAD away. */
export const renewDue = (media: PlayMedia, now = Date.now()): boolean =>
  media.renewable && media.expiresAt != null && media.expiresAt - RENEW_AHEAD <= now;

/**
 * An episode's playback URL: a directly playable one is used as it is, a `resolve` one goes to the playback source instance `instance` that provides it (source.resolve, with the instance's settings)
 * and the rest to a web resolver. The resolved headers win (overriding the episode's by name) and the resolved connection count is used when given.
 * The file identity is the episode's key (its URL when absent): a resolved signed direct link differs every time while the identity stays. A resolved URL is renewable (resolved once more after expiry).
 * External subtitles: resolved ones are used when given (a signed URL usually changes with the video) and the episode's own otherwise.
 */
export async function playUrlOf(episode: Episode, instance: string, signal?: AbortSignal): Promise<PlayMedia> {
  if (isDirectTorrentUrl(episode.url)) {
    const resolved = await resolveDirectTorrentUrl(episode.url, undefined, signal);
    const key = episode.key || resolved.key;
    const subtitles = resolved.subtitles.length > 0 ? resolved.subtitles : episode.subtitles;
    return key === resolved.key && subtitles === resolved.subtitles ? resolved : { ...resolved, key, subtitles };
  }
  const key = episode.key || episode.url;
  if (episode.playable) {
    return {
      url: episode.url,
      headers: episode.headers,
      key,
      connections: episode.connections,
      renewable: false,
      expiresAt: null,
      subtitles: episode.subtitles,
    };
  }
  const resolved = episode.resolve ? await resolveBySource(episode, instance, signal) : await resolveByPage(episode, signal);
  return {
    url: resolved.url,
    headers: { ...episode.headers, ...resolved.headers },
    key,
    connections: resolved.connections ?? episode.connections,
    renewable: true,
    expiresAt: resolved.expiresAt ?? null,
    subtitles: resolved.subtitles.length > 0 ? resolved.subtitles : episode.subtitles,
  };
}

/** The source resolving its own URL, giving the reason when the plugin is deleted or its settings are incomplete. */
async function resolveBySource(episode: Episode, instance: string, signal?: AbortSignal): Promise<Resolved> {
  const saved = instanceById(instance);
  if (!saved) throw new Error(t("playback.source_deleted"));
  const active = activate(saved);
  if (!active) throw new Error(t("playback.source_unavailable", { name: saved.name }));
  const resolved = await Sources.resolve(cancellable(active.ref, signal), episode.url);
  if (!resolved) throw new Error(t("playback.no_address", { name: saved.name }));
  return resolved;
}

/** Web resolving: by the site the URL is on, handed to the first plugin that can resolve it. */
async function resolveByPage(episode: Episode, signal?: AbortSignal): Promise<Resolved> {
  const resolver = resolverFor(episode.url);
  if (!resolver) throw new Error(t("playback.no_resolver"));
  const resolved = await Resolvers.resolve(cancellable(refOf(resolver), signal), episode.url);
  if (!resolved) throw new Error(t("playback.resolve_failed", { name: resolver.manifest.name }));
  return resolved;
}
