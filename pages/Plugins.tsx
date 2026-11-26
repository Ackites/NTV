import type { Capability } from "ntv-native";
import { Scroll, View } from "nsh";
import { CAPABILITY_LABELS } from "../lib/plugin-source";
import { nav } from "../nav";
import { isPrimary } from "../store/catalog";
import { allIndexes } from "../store/indexes";
import { allInstances } from "../store/instances";
import { allPlugins, type Plugin, provides } from "../store/plugins";
import { isConfigured } from "../store/settings";
import { subscriptionByUrl } from "../store/subscriptions";
import { isActiveTheme } from "../store/theme";
import { Badge, Button, type IconName, IconTile, ListItem, ListSection, Page, Separator, type TileColor } from "../ui";

const GROUPS: readonly { capability: Capability; icon: IconName; color: TileColor; footer: string }[] = [
  { capability: "catalog", icon: "film", color: "blue", footer: "首页、榜单、搜索与影视资料来自标“使用中”的那个。" },
  { capability: "source", icon: "server", color: "green", footer: "在「我的 → 播放源」中用它们添加播放源，点“播放”时按片名在所有播放源中查找。" },
  { capability: "resolver", icon: "bolt", color: "orange", footer: "播放前把网页播放页等地址换成能直接播放的地址。" },
  { capability: "theme", icon: "sparkles", color: "purple", footer: "界面的颜色与浮层控件的玻璃材质。" },
];

const groupOf = (plugin: Plugin): Capability => plugin.manifest.provides[0];

export function Plugins() {
  return (
    <Page title="插件" onBack={() => nav.pop()}>
      <Scroll class="flex-1" scrollbar={false}>
        <View class="gap-6 p-4 pb-[env(safe-area-inset-bottom)]">
          <Each of={[...GROUPS]} key={(g) => g.capability}>
            {(group) => {
              const plugins = () => allPlugins().filter((p) => groupOf(p) === group().capability);
              return (
                <If when={plugins().length > 0}>
                  <ListSection title={CAPABILITY_LABELS[group().capability]} footer={group().footer}>
                    <Each of={plugins()} key={(p) => p.manifest.id}>
                      {(plugin, index) => (
                        <View>
                          <If when={index() > 0}>
                            <Separator inset />
                          </If>
                          <ListItem
                            title={plugin().manifest.name}
                            subtitle={describe(plugin())}
                            leading={<IconTile icon={group().icon} color={inUse(plugin()) ? group().color : "gray"} />}
                            trailing={<PluginBadge plugin={plugin()} />}
                            onPress={() => nav.push({ name: "plugin", id: plugin().manifest.id })}
                          />
                        </View>
                      )}
                    </Each>
                  </ListSection>
                </If>
              );
            }}
          </Each>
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

function describe(plugin: Plugin): string {
  const parts = [plugin.url ? `订阅 · 版本 ${plugin.manifest.version}` : "内置"];
  if (provides(plugin, "source")) {
    const count = allInstances().filter((i) => i.plugin === plugin.manifest.id).length;
    parts.push(count > 0 ? `${count} 个播放源` : "未添加播放源");
  }
  const others = plugin.manifest.provides.slice(1).map((c) => CAPABILITY_LABELS[c]);
  if (others.length > 0) parts.push(`也提供${others.join("、")}`);
  return parts.join(" · ");
}

const inUse = (plugin: Plugin) =>
  (provides(plugin, "catalog") && isPrimary(plugin)) ||
  isActiveTheme(plugin) ||
  (provides(plugin, "source") && allInstances().some((i) => i.plugin === plugin.manifest.id));

function PluginBadge(props: { plugin: Plugin }) {
  const pending = () => (props.plugin.url ? (subscriptionByUrl(props.plugin.url)?.pendingVersion ?? null) : null);
  const inUse = () => (provides(props.plugin, "catalog") && isPrimary(props.plugin)) || isActiveTheme(props.plugin);
  return (
    <If
      when={inUse()}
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
