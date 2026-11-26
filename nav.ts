import { createNavStack } from "nsh/base";
import type { PlayLine } from "ntv-native";
import type { MediaRef, MediaSnapshot } from "./store/snapshot";

export type Route =
  | { name: "main" }
  | { name: "sources" }
  | { name: "source-add" }
  | { name: "source-edit"; id: string }
  | { name: "history" }
  | { name: "favorites" }
  | { name: "gallery" }
  | { name: "extensions" }
  | { name: "extension"; id: string }
  | { name: "extension-add" }
  | { name: "media-list"; ext: string; listId: string; title: string }
  | ({ name: "media" } & MediaRef)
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

export function openMedia(ext: string, m: Omit<MediaRef, "ext">) {
  nav.push({ name: "media", ext, id: m.id, title: m.title, poster: m.poster ?? null, backdrop: m.backdrop ?? null });
}
