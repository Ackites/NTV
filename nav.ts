import { createNavStack } from "nsh/base";
import type { PlayLine } from "ntv-native";

export type Route =
  | { name: "main" }
  | { name: "sources" }
  | { name: "source-add" }
  | { name: "history" }
  | { name: "favorites" }
  | { name: "gallery" }
  | { name: "detail"; api: string; id: string; title: string }
  | {
      name: "player";
      api: string;
      id: string;
      title: string;
      pic: string | null;
      lines: PlayLine[];
      line: number;
      episode: number;
      start: number;
    };

export const nav = createNavStack<Route>([{ name: "main" }]);
