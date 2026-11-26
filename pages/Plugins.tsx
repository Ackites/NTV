import { Scroll, View } from "nsh";
import { CAPABILITY_LABELS } from "../lib/plugin-source";
import { nav } from "../nav";
import { isPrimary } from "../store/catalog";
import { allIndexes } from "../store/indexes";
import { builtinPlugins, type Plugin, provides, subscribedPlugins } from "../store/plugins";
import { isConfigured } from "../store/settings";
import { isActiveTheme } from "../store/theme";
import { subscriptionByUrl } from "../store/subscriptions";
import { Badge, Button, type IconName, IconTile, ListItem, ListSection, Page, Separator } from "../ui";

export function Plugins() {
  return (
    <Page title="插件" onBack={() => nav.pop()}>
      <Scroll class="flex-1" scrollbar={false}>
        <View class="gap-6 p-4 pb-[env(safe-area-inset-bottom)]">
          <ListSection title="内置" footer="首页、榜单、搜索与影视资料来自正在使用的媒体库插件；播放来自播放源插件；界面的颜色与玻璃材质可以换成主题插件。">
            <PluginRows plugins={builtinPlugins()} />
          </ListSection>
          <If when={subscribedPlugins().length > 0}>
            <ListSection title="已订阅">
              <PluginRows plugins={subscribedPlugins()} />
            </ListSection>
          </If>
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
                      leading={<IconTile icon="grid" color="purple" />}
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

const ICONS: Record<string, IconName> = { catalog: "film", source: "server", resolver: "bolt", theme: "sparkles" };

function PluginRows(props: { plugins: Plugin[] }) {
  return (
    <Each of={props.plugins} key={(p) => p.manifest.id}>
      {(plugin, index) => (
        <View>
          <If when={index() > 0}>
            <Separator inset />
          </If>
          <ListItem
            title={plugin().manifest.name}
            subtitle={plugin().manifest.provides.map((c) => CAPABILITY_LABELS[c]).join("、")}
            leading={<IconTile icon={ICONS[plugin().manifest.provides[0]] ?? "gear"} color={isPrimary(plugin()) ? "blue" : "gray"} />}
            trailing={<PluginBadge plugin={plugin()} />}
            onPress={() => nav.push({ name: "plugin", id: plugin().manifest.id })}
          />
        </View>
      )}
    </Each>
  );
}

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
