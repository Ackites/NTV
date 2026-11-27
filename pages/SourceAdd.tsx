// → call the plugin's source.validate to test the connection and tidy the settings (normalizing an API address, say) → save it as an instance.
import { Sources as SourceApi } from "ntv-native";
import { cleanup, Scroll, signal, Text, View } from "nsh";
import { ConfigForm } from "../components/ConfigForm";
import { completeValues, missingFields } from "../lib/config-fields";
import { errorMessage } from "../lib/error";
import { nav } from "../nav";
import { addInstance, hasInstance } from "../store/instances";
import { type Plugin, pluginById, pluginsProviding } from "../store/plugins";
import { isConfigured, refOf } from "../store/settings";
import { Button, Empty, Field, IconTile, ListItem, ListSection, Page, Separator, TextField } from "../ui";

export function SourceAdd(props: { plugin?: string }) {
  const chosen = signal<string | null>(props.plugin ?? null);
  const plugin = (): Plugin | undefined => {
    const id = chosen();
    if (id) return pluginById(id);
    const all = pluginsProviding("source");
    return all.length === 1 ? all[0] : undefined;
  };
  return (
    <Page title="添加播放源" onBack={() => nav.pop()}>
      <If when={plugin()} else={<PluginPicker onPick={(id) => chosen.set(id)} />}>
        {(p) => <InstanceForm plugin={p()} />}
      </If>
    </Page>
  );
}

/** With several playback source plugins one is picked first. */
function PluginPicker(props: { onPick: (id: string) => void }) {
  const plugins = () => pluginsProviding("source");
  return (
    <If when={plugins().length > 0} else={<Empty icon="server" title="没有提供播放源的插件" class="flex-1" />}>
      <Scroll class="flex-1" scrollbar={false}>
        <View class="p-4 pb-[env(safe-area-inset-bottom)]">
          <ListSection title="选择插件">
            <Each of={plugins()} key={(p) => p.manifest.id}>
              {(p, index) => (
                <View>
                  <If when={index() > 0}>
                    <Separator inset />
                  </If>
                  <ListItem
                    title={p().manifest.name}
                    subtitle={p().manifest.description ?? undefined}
                    leading={<IconTile icon="server" color="green" />}
                    onPress={() => props.onPick(p().manifest.id)}
                  />
                </View>
              )}
            </Each>
          </ListSection>
        </View>
      </Scroll>
    </If>
  );
}

function InstanceForm(props: { plugin: Plugin }) {
  const values = signal<Record<string, string>>({});
  const name = signal("");
  const error = signal<string | null>(null);
  const busy = signal(false);
  // After leaving the page a test in progress no longer counts
  let alive = true;
  cleanup(() => {
    alive = false;
  });
  const fields = () => props.plugin.manifest.fields;
  const complete = () => !!name().trim() && missingFields(fields(), values()).length === 0;

  const save = async () => {
    if (busy() || !complete()) return;
    const plugin = props.plugin;
    const draft = completeValues(fields(), values());
    error.set(null);
    busy.set(true);
    try {
      // What the plugin tidied goes over the filled values while the items it did not return (switches, say) stay as they are
      const config = { ...draft, ...((await SourceApi.validate(refOf(plugin, draft))) ?? {}) };
      if (!alive) return;
      if (hasInstance(plugin.manifest.id, config)) {
        error.set("这个播放源已经添加过了");
        return;
      }
      addInstance(plugin.manifest.id, name().trim(), config);
      nav.pop();
    } catch (e) {
      if (alive) error.set(`连接失败：${errorMessage(e)}`);
    } finally {
      if (alive) busy.set(false);
    }
  };

  return (
    <If
      when={isConfigured(props.plugin)}
      else={
        <Empty icon="gear" title={`先配置「${props.plugin.manifest.name}」`} class="flex-1">
          <Button label="去配置" onPress={() => nav.push({ name: "plugin", id: props.plugin.manifest.id })} />
        </Empty>
      }
    >
      <Scroll class="flex-1" scrollbar={false} keyboardDismissMode="on-drag">
        <View class="gap-5 p-4 pb-[env(safe-area-inset-bottom)]">
          <Text class="px-1 text-[13px] text-muted-foreground">{props.plugin.manifest.description ?? props.plugin.manifest.name}</Text>
          <ConfigForm
            fields={fields()}
            values={values()}
            disabled={busy()}
            onChange={(field, value) => {
              values.update((v) => ({ ...v, [field]: value }));
              error.set(null);
            }}
          />
          <Field label="名称" error={error()}>
            <TextField
              value={name()}
              onChange={(v) => {
                name.set(v);
                error.set(null);
              }}
              placeholder="如：量子资源"
              accessibilityLabel="名称"
              returnKeyType="done"
              onSubmit={save}
              invalid={!!error()}
              disabled={busy()}
            />
          </Field>
          <Button
            label={busy() ? "正在测试连接" : "测试并保存"}
            accessibilityLabel="测试并保存"
            icon="check"
            size="lg"
            busy={busy()}
            disabled={!complete()}
            class="self-stretch"
            onPress={save}
          />
        </View>
      </Scroll>
    </If>
  );
}
