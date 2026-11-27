import { Scroll, View } from "nsh";
import { nav } from "../nav";
import { activate, allInstances, type Instance } from "../store/instances";
import { pluginById } from "../store/plugins";
import { Badge, Button, Empty, IconButton, IconTile, ListItem, ListSection, Page, Separator } from "../ui";

export function Sources() {
  const add = () => nav.push({ name: "source-add" });

  return (
    <Page title="播放源" onBack={() => nav.pop()} actions={<IconButton icon="plus" variant="glass" label="添加播放源" onPress={add} />}>
      <View class="flex-1">
        <If
          when={allInstances().length > 0}
          else={
            <Empty icon="server" title="还没有播放源" class="flex-1">
              <Button label="添加播放源" icon="plus" onPress={add} />
            </Empty>
          }
        >
          <Scroll class="flex-1" scrollbar={false}>
            <View class="p-4 pb-[env(safe-area-inset-bottom)]">
              <ListSection title="已添加">
                <Each of={allInstances()} key={(i) => i.id}>
                  {(instance, index) => (
                    <View>
                      <If when={index() > 0}>
                        <Separator inset />
                      </If>
                      <ListItem
                        title={instance().name}
                        subtitle={describe(instance())}
                        leading={<IconTile icon="server" color={activate(instance()) ? "green" : "gray"} />}
                        trailing={<If when={!activate(instance())}><Badge label="不可用" variant="warning" /></If>}
                        onPress={() => nav.push({ name: "source-edit", id: instance().id })}
                      />
                    </View>
                  )}
                </Each>
              </ListSection>
            </View>
          </Scroll>
        </If>
      </View>
    </Page>
  );
}

/** The caption: the plugin name and the first text or URL setting (an API address, say), stating it when the plugin is gone. */
function describe(instance: Instance): string {
  const plugin = pluginById(instance.plugin);
  if (!plugin) return `插件已删除（${instance.plugin}）`;
  const shown = plugin.manifest.fields.find((f) => f.kind === "text" || f.kind === "url");
  const value = shown ? instance.config[shown.name] : undefined;
  return value ? `${plugin.manifest.name} · ${value}` : plugin.manifest.name;
}
