import { createNavStack } from "nsh/base";
import type { PlayLine } from "ntv-native";
import type { MediaSnapshot } from "./store/snapshot";

export type Route =
  | { name: "main" }
  | { name: "sources" }
  | { name: "source-add" }
  | { name: "history" }
  | { name: "favorites" }
  | { name: "gallery" }
  | { name: "extensions" }
  | { name: "extension"; id: string }
  | { name: "extension-add" }
  | { name: "media-list"; ext: string; listId: string; title: string }
  | { name: "media"; ext: string; id: string; title: string; poster?: string | null; backdrop?: string | null }
  | { name: "match"; ext: string; id: string; title: string; year: string | null }
  | {
      name: "player";
      media: MediaSnapshot;
      api: string;
      vodId: string;
      lines: PlayLine[];
      line: number;
      episode: number;
      start: number;
    };

export const nav = createNavStack<Route>([{ name: "main" }]);

export function openMedia(ext: string, m: { id: string; title: string; poster?: string | null; backdrop?: string | null }) {
  nav.push({ name: "media", ext, id: m.id, title: m.title, poster: m.poster ?? null, backdrop: m.backdrop ?? null });
}
