// Plugins: the built-in and subscribed ones with one row per plugin (a plugin offering several capabilities still appears once, its subtitle listing them);
// The icon tile takes the icon of a single capability and the generic one for several, colored while in use and grey otherwise.
import type { Capability } from "ntv-native";
import { Scroll, signal, View } from "nsh";
import { CapabilityFilter, CapabilityTile, capabilityNames } from "../components/capabilities";
import { nav } from "../nav";
import { isPrimary } from "../store/catalog";
import { allIndexes } from "../store/indexes";
import { activeInstances } from "../store/instances";
import { allPlugins, type Plugin, provides } from "../store/plugins";
import { isResolverEnabled } from "../store/resolvers";
import { isConfigured } from "../store/settings";
import { subscriptionByUrl } from "../store/subscriptions";
import { isActiveTheme } from "../store/theme";
import { Badge, Button, IconTile, ListItem, ListSection, Page, Separator } from "../ui";

export function Plugins() {
  /** The capability filtered by; null for all. */
  const filter = signal<Capability | null>(null);
  const shown = () => {
    const f = filter();
    return f ? allPlugins().filter((p) => provides(p, f)) : allPlugins();
  };
  return (
    <Page title="插件" onBack={() => nav.pop()}>
      <Scroll class="flex-1" scrollbar={false}>
        <View class="gap-6 p-4 pb-[env(safe-area-inset-bottom)]">
          <CapabilityFilter
            present={allPlugins().flatMap((p) => p.manifest.provides)}
            value={filter()}
            onChange={(c) => filter.set(c)}
          />
          <ListSection title={`${shown().length} 个`}>
            <Each of={shown()} key={(p) => p.manifest.id}>
              {(plugin, index) => (
                <View>
                  <If when={index() > 0}>
                    <Separator inset />
                  </If>
                  <ListItem
                    title={plugin().manifest.name}
                    subtitle={describe(plugin())}
                    leading={<CapabilityTile provides={plugin().manifest.provides} active={inUse(plugin())} />}
                    trailing={<PluginBadge plugin={plugin()} />}
                    onPress={() => nav.push({ name: "plugin", id: plugin().manifest.id })}
                  />
                </View>
              )}
            </Each>
          </ListSection>
          <If when={allIndexes().length > 0}>
            <ListSection title="插件仓库">
              <Each of={allIndexes()} key={(i) => i.url}>
                {(index, n) => (
                  <View>
                    <If when={n() > 0}>
                      <Separator inset />
                    </If>
                    <ListItem
                      title={index().name}
                      subtitle={index().url}
                      leading={<IconTile icon="grid" color="indigo" />}
                      onPress={() => nav.push({ name: "plugin-index", url: index().url })}
                    />
                  </View>
                )}
              </Each>
            </ListSection>
          </If>
          <Button
            label="添加插件"
            icon="plus"
            variant="secondary"
            size="lg"
            class="self-stretch"
            onPress={() => nav.push({ name: "plugin-add" })}
          />
        </View>
      </Scroll>
    </Page>
  );
}

/** The subtitle: the capabilities · the origin ("内置" or a subscribed version) · the number of playback sources. */
function describe(plugin: Plugin): string {
  const parts = [capabilityNames(plugin.manifest.provides)];
  parts.push(plugin.url ? `订阅 · 版本 ${plugin.manifest.version}` : "内置");
  if (provides(plugin, "source")) {
    const count = activeInstances().filter((i) => i.plugin.manifest.id === plugin.manifest.id).length;
    if (count > 0) parts.push(`${count} 个播放源`);
  }
  return parts.join(" · ");
}

const inUse = (plugin: Plugin) =>
  (provides(plugin, "catalog") && isPrimary(plugin)) ||
  isActiveTheme(plugin) ||
  (provides(plugin, "source") && activeInstances().some((i) => i.plugin.manifest.id === plugin.manifest.id)) ||
  (provides(plugin, "resolver") && isResolverEnabled(plugin) && isConfigured(plugin));

/** The state badge: in use > needs configuring > has an update waiting. */
function PluginBadge(props: { plugin: Plugin }) {
  const pending = () => (props.plugin.url ? (subscriptionByUrl(props.plugin.url)?.pendingVersion ?? null) : null);
  return (
    <If
      when={inUse(props.plugin)}
      else={
        <If when={!isConfigured(props.plugin)} else={<If when={pending() !== null}><Badge label="有更新" /></If>}>
          <Badge label="需要配置" variant="warning" />
        </If>
      }
    >
      <Badge label="使用中" variant="highlight" />
    </If>
  );
}
