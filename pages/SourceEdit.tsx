// Editing a playback source: changing the name (shown as the source on the detail page) and the switch and option settings, or deleting it.
// A text setting (an API address and the like) is only shown rather than changed and a secret is not shown at all: a new address takes deleting and adding again (which tests the connection anew),
// while switches and options do not affect whether it connects, so changing them saves directly without a test.
import { Scroll, signal, View } from "nsh";
import { ConfigForm } from "../components/ConfigForm";
import { completeValues, isTextual } from "../lib/config-fields";
import { nav } from "../nav";
import { instanceById, removeInstance, updateInstance } from "../store/instances";
import { pluginById } from "../store/plugins";
import { Button, confirm, Empty, Field, Page, TextField } from "../ui";

export function SourceEdit(props: { id: string }) {
  const instance = instanceById(props.id);
  const all = () => (instance ? (pluginById(instance.plugin)?.manifest.fields ?? []) : []);
  const shown = () => all().filter((f) => isTextual(f) && f.kind !== "secret");
  const choices = () => all().filter((f) => !isTextual(f));
  const name = signal(instance?.name ?? "");
  const config = signal<Record<string, string>>({ ...(instance?.config ?? {}) });
  const save = () => {
    const value = name().trim();
    if (!instance || !value) return;
    updateInstance(instance.id, value, { ...config(), ...completeValues(choices(), config()) });
    nav.pop();
  };
  const remove = async () => {
    if (!instance) return;
    const ok = await confirm({
      title: `删除“${instance.name}”？`,
      description: "删除后需要重新添加。",
      confirmLabel: "删除",
      destructive: true,
    });
    if (!ok) return;
    removeInstance(instance.id);
    nav.pop();
  };

  return (
    <Page title="编辑播放源" onBack={() => nav.pop()}>
      <If when={instance} else={<Empty icon="server" title="这个播放源已删除" class="flex-1" />}>
        {(i) => (
          <Scroll class="flex-1" scrollbar={false}>
            <View class="gap-5 p-4 pb-[env(safe-area-inset-bottom)]">
              <Field label="名称">
                <TextField
                  value={name()}
                  onChange={(v) => name.set(v)}
                  placeholder="如：量子资源"
                  accessibilityLabel="名称"
                  returnKeyType="done"
                  onSubmit={save}
                  clearable
                />
              </Field>
              <Each of={shown()} key={(f) => f.name}>
                {(field) => (
                  <Field label={field().label}>
                    <TextField value={i().config[field().name] ?? ""} onChange={() => {}} accessibilityLabel={field().label} disabled />
                  </Field>
                )}
              </Each>
              <ConfigForm
                fields={choices()}
                values={config()}
                onChange={(field, value) => config.update((c) => ({ ...c, [field]: value }))}
              />
              <Button label="保存" icon="check" size="lg" disabled={!name().trim()} class="self-stretch" onPress={save} />
              <Button label="删除播放源" icon="trash" variant="danger" class="self-stretch" onPress={remove} />
            </View>
          </Scroll>
        )}
      </If>
    </Page>
  );
}
