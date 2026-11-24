import { createNavStack } from "nsh/base";
import type { PlayLine } from "ntv-native";

export type Route =
  | { name: "main" }
  | { name: "sources" }
  | { name: "source-add" }
  | { name: "gallery" }
  | { name: "detail"; api: string; id: string; title: string }
  | { name: "player"; title: string; lines: PlayLine[]; line: number; episode: number };

export const nav = createNavStack<Route>([{ name: "main" }]);
