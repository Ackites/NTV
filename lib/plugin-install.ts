// Installing a downloaded (or pasted) plugin: check the id for conflicts → list the version, the capabilities and the reachable hosts for the user to confirm → subscribe.
// Shared by the "添加插件" page and the plugin repository page, so the rules live in one place. A playback source plugin needing nothing filled in gets its source created along with the install.
// A pasted script with the id of an already pasted plugin is an update: after confirming (listing any newly reachable hosts) the source is replaced while the settings, storage and playback source stay.
import { addDefaultInstance } from "../store/instances";
import { isBuiltinId, pluginById } from "../store/plugins";
import { addSubscription, replaceSource } from "../store/subscriptions";
import { confirm } from "../ui";
import { addedHosts, checkScript, type Downloaded, describeAccess, describeHosts } from "./plugin-source";
import { t } from "./i18n";

/** Installs a plugin, returning false when the user cancels and throwing a reason on an id conflict. */
export async function installPlugin(downloaded: Downloaded): Promise<boolean> {
  const { id, name } = downloaded.manifest;
  if (isBuiltinId(id)) throw new Error(t("plugins.builtin_id", { id }));
  // Whatever its origin: a pasted plugin holds the id as firmly as a subscribed one
  if (pluginById(id)) throw new Error(t("plugins.existing_id", { id }));
  const ok = await confirm({ title: t("plugins.add_confirm", { name }), description: describeAccess(downloaded.manifest), confirmLabel: t("common.add") });
  if (!ok) return false;
  addSubscription(downloaded);
  const installed = pluginById(id);
  if (installed) addDefaultInstance(installed);
  return true;
}

/** The result of a pasted script: added, updated the same pasted plugin, or null when the user cancelled. */
export type ScriptResult = { id: string; updated: boolean } | null;

/** Installs or updates a pasted script, throwing a reason when it is not a valid plugin or shares an id with a built-in or subscribed one. */
export async function installScript(text: string): Promise<ScriptResult> {
  const pasted = checkScript(text);
  const { id, name, version } = pasted.manifest;
  const current = pluginById(id);
  if (current?.origin !== "pasted") return (await installPlugin(pasted)) ? { id, updated: false } : null;
  if (current.source === pasted.source) throw new Error(t("plugins.same_script", { name }));
  const added = addedHosts(current.manifest, pasted.manifest);
  const ok = await confirm({
    title: t("plugins.update_confirm", { name, version }),
    description: added.length > 0
      ? t("plugins.update_new_hosts", { hosts: describeHosts(added), access: describeAccess(pasted.manifest) })
      : describeAccess(pasted.manifest),
    confirmLabel: t("plugins.update"),
  });
  if (!ok) return null;
  replaceSource(id, pasted.source);
  return { id, updated: true };
}
