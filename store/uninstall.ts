// Uninstalling a third-party plugin (subscribed or pasted): its subscription (source) goes along with its settings, playback source instances, web resolver enablement and order and plugin storage, and the defaults return when it was the home source or the current theme.
// The history and favorites entries coming from it stay: opening them shows only the recorded title and poster and still matches a source by title. Built-in plugins cannot be uninstalled.
import { Plugins } from "ntv-native";
import { forgetPrimary } from "./catalog";
import { removeInstancesOf } from "./instances";
import { forgetResolver } from "./resolvers";
import type { Plugin } from "./plugins";
import { removeSettings } from "./settings";
import { removeSubscription } from "./subscriptions";
import { forgetTheme } from "./theme";

export function uninstall(plugin: Plugin) {
  if (plugin.origin === "builtin") return;
  const id = plugin.manifest.id;
  removeSubscription(id);
  removeSettings(id);
  removeInstancesOf(id);
  forgetPrimary(id);
  forgetTheme(id);
  forgetResolver(id);
  void Plugins.clearStorage(id);
}
