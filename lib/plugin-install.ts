import { isBuiltinId, pluginById } from "../store/plugins";
import { addSubscription } from "../store/subscriptions";
import { confirm } from "../ui";
import { type Downloaded, describeAccess } from "./plugin-source";

/** Installs a plugin, returning false when the user cancels and throwing a Chinese reason on an id conflict. */
export async function installPlugin(downloaded: Downloaded): Promise<boolean> {
  const { id, name } = downloaded.manifest;
  if (isBuiltinId(id)) throw new Error(`插件 id「${id}」与内置插件重名`);
  if (pluginById(id)) throw new Error(`已经订阅过 id 为「${id}」的插件`);
  const ok = await confirm({ title: `添加「${name}」？`, description: describeAccess(downloaded.manifest), confirmLabel: "添加" });
  if (!ok) return false;
  addSubscription(downloaded);
  return true;
}
