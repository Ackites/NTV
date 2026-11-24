import { createNavStack } from "nsh/base";

export type Route =
  | { name: "main" }
  | { name: "sources" }
  | { name: "source-add" }
  | { name: "gallery" };

export const nav = createNavStack<Route>([{ name: "main" }]);
