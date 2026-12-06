// Config items given to a run: `ntvp run --config NAME=value` or the harness's `config` option.
//
// The app only ever hands a plugin the items its manifest declares, so it never meets a name that
// is not one; the engine drops such a name the same way. On the command line and in a test the
// names are typed by hand, though, and a dropped one looks like a setting with no effect, which is
// slow to find. So a name the manifest does not declare is refused here, naming the ones it does.
import { fail } from "./util.mjs";

/**
 * Fails when `config` names an item the manifest declares neither as a `@setting` nor a `@field`.
 * @param {{ settings: { name: string }[], fields: { name: string }[] }} manifest
 * @param {Record<string, unknown> | undefined} config
 */
export function checkConfig(manifest, config) {
  const declared = [...manifest.settings, ...manifest.fields].map((item) => item.name);
  const unknown = Object.keys(config ?? {}).filter((name) => !declared.includes(name));
  if (unknown.length === 0) return;
  const names = unknown.map((n) => `“${n}”`).join(", ");
  fail(
    declared.length > 0
      ? `config ${names}: the manifest declares no such item (it declares ${declared.join(", ")})`
      : `config ${names}: the manifest declares no config items (@setting, @field)`,
  );
}
