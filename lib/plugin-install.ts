// Installing a downloaded (or pasted) plugin: check the id for conflicts → list the version, the capabilities and the reachable hosts for the user to confirm → subscribe.
// Shared by the "添加插件" page and the plugin repository page, so the rules live in one place. A playback source plugin needing nothing filled in gets its source created along with the install.
// A pasted script with the id of an already pasted plugin is an update: after confirming (listing any newly reachable hosts) the source is replaced while the settings, storage and playback source stay.
import { addDefaultInstance } from "../store/instances";
import { isBuiltinId, pluginById } from "../store/plugins";
import { addSubscription, replaceSource } from "../store/subscriptions";
import { confirm } from "../ui";
import { addedHosts, checkScript, type Downloaded, describeAccess, describeHosts } from "./plugin-source";

/** Installs a plugin, returning false when the user cancels and throwing a Chinese reason on an id conflict. */
export async function installPlugin(downloaded: Downloaded): Promise<boolean> {
  const { id, name } = downloaded.manifest;
  if (isBuiltinId(id)) throw new Error(`插件 id「${id}」与内置插件重名`);
  if (pluginById(id)) throw new Error(`已经订阅过 id 为「${id}」的插件`);
  const ok = await confirm({ title: `添加「${name}」？`, description: describeAccess(downloaded.manifest), confirmLabel: "添加" });
  if (!ok) return false;
  addSubscription(downloaded);
  const installed = pluginById(id);
  if (installed) addDefaultInstance(installed);
  return true;
}

/** The result of a pasted script: added, updated the same pasted plugin, or null when the user cancelled. */
export type ScriptResult = { id: string; updated: boolean } | null;

/** Installs or updates a pasted script, throwing a Chinese reason when it is not a valid plugin or shares an id with a built-in or subscribed one. */
export async function installScript(text: string): Promise<ScriptResult> {
  const pasted = checkScript(text);
  const { id, name, version } = pasted.manifest;
  const current = pluginById(id);
  if (current?.origin !== "pasted") return (await installPlugin(pasted)) ? { id, updated: false } : null;
  if (current.source === pasted.source) throw new Error(`「${name}」已经是这份脚本`);
  const added = addedHosts(current.manifest, pasted.manifest);
  const ok = await confirm({
    title: `更新「${name}」到版本 ${version}？`,
    description: added.length > 0
      ? `新版本需要访问新的域名：${describeHosts(added)}\n\n${describeAccess(pasted.manifest)}`
      : describeAccess(pasted.manifest),
    confirmLabel: "更新",
  });
  if (!ok) return null;
  replaceSource(id, pasted.source);
  return { id, updated: true };
}
