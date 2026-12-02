// Adding a playback source: pick a plugin providing source (the only addable one is used directly and a single source plugin already holding one reads "已添加" and is untappable) → fill in the instance settings the plugin declares plus a name (shown as the source on the detail page)
// → call the plugin's source.validate to test the connection and tidy the settings (normalizing an API address, say) → save it as an instance.
// An empty name falls back to the default (shown as the input's placeholder): the plugin's name for a plugin without instance settings and the chosen item's display name when the first setting is an option.
// A QR code sign-in for credentials in the instance settings (a @login qrcode setting) offers "扫码登录", signing in with the settings filled in so far (which cloud drive is chosen, say),
// and the credentials it yields fill the form, which is then tested and saved.
import { Sources as SourceApi } from "ntv-native";
import { cleanup, signal, Text, View } from "nsh";
import { ConfigForm } from "../components/ConfigForm";
import { QrLoginPanel } from "../components/QrLogin";
import { completeValues, defaultInstanceName, missingFields } from "../lib/config-fields";
import { errorMessage } from "../lib/error";
import { nav } from "../nav";
import { addInstance, canAddInstance, hasInstance } from "../store/instances";
import { type Plugin, pluginById, pluginsProviding } from "../store/plugins";
import { isConfigured, loginAt, refOf } from "../store/settings";
import { Badge, Button, Centered, Empty, Field, IconTile, ListItem, ListSection, Page, PageBody, Separator, TextField } from "../ui";

export function SourceAdd(props: { plugin?: string }) {
  /** The plugin picked: the given one is used and a lone playback source plugin that can still take one is used directly. */
  const chosen = signal<string | null>(props.plugin ?? null);
  const plugin = (): Plugin | undefined => {
    const id = chosen();
    if (id) return pluginById(id);
    const all = pluginsProviding("source");
    return all.length === 1 && canAddInstance(all[0]) ? all[0] : undefined;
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
    <If when={plugins().length > 0} else={<Centered><Empty icon="server" title="没有提供播放源的插件" /></Centered>}>
      <PageBody>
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
                  trailing={canAddInstance(p()) ? undefined : <Badge label="已添加" />}
                  disabled={!canAddInstance(p())}
                  onPress={() => props.onPick(p().manifest.id)}
                />
              </View>
            )}
          </Each>
        </ListSection>
      </PageBody>
    </If>
  );
}

function InstanceForm(props: { plugin: Plugin }) {
  const values = signal<Record<string, string>>({});
  const name = signal("");
  const error = signal<string | null>(null);
  const busy = signal(false);
  /** The QR code sign-in panel is open. */
  const scanning = signal(false);
  // After leaving the page a test in progress no longer counts
  let alive = true;
  cleanup(() => {
    alive = false;
  });
  const fields = () => props.plugin.manifest.fields;
  /** The name used when none is filled in. */
  const fallbackName = () => defaultInstanceName(fields(), values(), props.plugin.manifest.name);
  const finalName = () => name().trim() || fallbackName();
  const complete = () => !!finalName() && missingFields(fields(), values()).length === 0;
  const login = () => loginAt(props.plugin, "instance");

  /** A successful QR code sign-in: the credentials fill the form, which is then tested and saved when there is time (and stays on the page for the user to name when the name is still missing). */
  const loggedIn = (fresh: Record<string, string>) => {
    scanning.set(false);
    values.update((v) => ({ ...v, ...fresh }));
    error.set(null);
    void save();
  };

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
      addInstance(plugin.manifest.id, finalName(), config);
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
        <Centered>
          <Empty icon="gear" title={`先配置「${props.plugin.manifest.name}」`}>
            <Button label="去配置" onPress={() => nav.push({ name: "plugin", id: props.plugin.manifest.id })} />
          </Empty>
        </Centered>
      }
    >
      <PageBody class="gap-5" keyboardDismiss>
        <Text class="px-1 text-[13px] text-muted-foreground">{props.plugin.manifest.description ?? props.plugin.manifest.name}</Text>
        <ConfigForm
          fields={fields()}
          values={values()}
          readonly={busy()}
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
            placeholder={fallbackName() || "如：我的资源站"}
            accessibilityLabel="名称"
            returnKeyType="done"
            onSubmit={save}
            invalid={!!error()}
            readonly={busy()}
          />
        </Field>
        <View class="flex-row gap-3">
          <If when={login()}>
            {/* As on the plugin page: not dimmed while testing, and a tap is ignored then */}
            <Button label="扫码登录" icon="scan" size="lg" variant="secondary" class="flex-1" onPress={() => !busy() && scanning.set(true)} />
          </If>
          <Button
            label="测试并保存"
            busyLabel="正在测试连接"
            accessibilityLabel="测试并保存"
            icon="check"
            size="lg"
            busy={busy()}
            disabled={!complete()}
            class="flex-1"
            onPress={save}
          />
        </View>
        <If when={login()}>
          <QrLoginPanel plugin={props.plugin} config={completeValues(fields(), values())} open={scanning()} onClose={() => scanning.set(false)} onDone={loggedIn} />
        </If>
      </PageBody>
    </If>
  );
}
