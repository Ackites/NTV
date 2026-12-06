// Mapping a sandbox stack back to the TypeScript sources.
//
// The plugin the engine runs is the bundle, so a failure's stack names lines in it:
//
//   at boom (plugin:14:10)
//   at list (plugin:24:5)
//
// With the bundle's source map those become the project's own files and lines. The map is read
// through node:module's SourceMap, which Node and Bun both provide.
import { readFileSync } from "node:fs";
import { SourceMap } from "node:module";
import path from "node:path";

/** `at <name> (plugin:<line>:<column>)`, as the sandbox writes a frame (the file is always `plugin`). */
const FRAME = /\(plugin:(\d+):(\d+)\)/g;

/**
 * A mapper for one built plugin, or null when there is no usable map.
 * @param {string} mapFile the bundle's `.map`
 * @param {string} [root] paths are written relative to it
 */
export function stackMapper(mapFile, root = process.cwd()) {
  let map;
  try {
    map = new SourceMap(JSON.parse(readFileSync(mapFile, "utf8")));
  } catch {
    return null;
  }
  /** Rewrites every sandbox frame of `text` to its place in the sources. */
  return (text) =>
    String(text).replace(FRAME, (frame, line, column) => {
      // esbuild wrote the banner (the declaration block) itself, so the map's lines are the bundle's;
      // findEntry takes 0-based lines and columns, the sandbox writes 1-based ones
      const entry = map.findEntry(Number(line) - 1, Number(column) - 1);
      const source = entry?.originalSource;
      if (!source) return frame;
      // esbuild names the sources relative to the map file
      const file = source.startsWith("file://")
        ? new URL(source).pathname.replace(/^\/([A-Za-z]:)/, "$1")
        : path.resolve(path.dirname(mapFile), source);
      const shown = path.relative(root, file).replaceAll("\\", "/") || file;
      return `(${shown}:${entry.originalLine + 1}:${entry.originalColumn + 1})`;
    });
}
