import { createNavStack } from "nsh/base";
import type { PlayLine } from "ntv-native";
import type { MatchTarget } from "./lib/match/target";
import type { MediaRef, MediaSnapshot } from "./store/snapshot";

export type Route =
  | { name: "main" }
  /** The playback source instances, adding one (`plugin` being the plugin providing source, with the plugin picked first when absent) and editing one (rename, delete). */
  | { name: "sources" }
  | { name: "source-add"; plugin?: string }
  | { name: "source-edit"; id: string }
  | { name: "history" }
  /** Downloads grouped by media, and one media's downloads (the episodes, pausing, deleting, offline playback). */
  | { name: "downloads" }
  | { name: "download-detail"; catalog: string; id: string; season: number | null }
  | { name: "favorites" }
  /** The component gallery, reachable only from a development build's "我的". */
  | { name: "gallery" }
  | { name: "about" }
  | { name: "catalogs" }
  | { name: "themes" }
  | { name: "resolvers" }
  /** The plugin list (filtered by capability), one plugin's settings and subscription, and adding a plugin or a repository by URL. */
  | { name: "plugins" }
  | { name: "plugin"; id: string }
  | { name: "plugin-add" }
  /** A plugin repository: the plugins of its index, to install from. */
  | { name: "plugin-index"; url: string }
  /** A ranking page: the media library plugin id, the ranking id and its name. */
  | { name: "media-list"; catalog: string; listId: string; title: string }
  | ({ name: "media" } & MediaRef)
  /** Choosing a playback source: looking for a media (media library plugin + entry id) across the sources by its match target (title, alternative titles, year and so on) and remembering the choice. */
  | { name: "match"; catalog: string; id: string; season: number | null; target: MatchTarget }
  /** Playback: the media snapshot (for the history), the matched playback source instance and film, every line, the starting line and episode index and the starting position (seconds, for resuming). */
  | {
      name: "player";
      media: MediaSnapshot;
      instance: string;
      itemId: string;
      lines: PlayLine[];
      line: number;
      episode: number;
      start: number;
    };

export const nav = createNavStack<Route>([{ name: "main" }]);

/** Opens a media detail, showing the card's title, poster and backdrop first and replacing them once the detail loads. A season number (continue watching, the history) opens that season. */
export function openMedia(catalog: string, m: Omit<MediaRef, "catalog">) {
  nav.push({ name: "media", catalog, id: m.id, title: m.title, poster: m.poster ?? null, backdrop: m.backdrop ?? null, season: m.season ?? null });
}
