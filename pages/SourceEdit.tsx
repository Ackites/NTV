import { Scroll, signal, View } from "nsh";
import { nav } from "../nav";
import { instanceById, removeInstance, renameInstance } from "../store/instances";
import { pluginById } from "../store/plugins";
import { Button, confirm, Empty, Field, Page, TextField } from "../ui";

export function SourceEdit(props: { id: string }) {
  const instance = instanceById(props.id);
  const fields = () => (instance ? (pluginById(instance.plugin)?.manifest.fields ?? []) : []).filter((f) => f.kind !== "secret");
  const name = signal(instance?.name ?? "");
  const save = () => {
    const value = name().trim();
    if (!instance || !value) return;
    renameInstance(instance.id, value);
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
              <Field label="名称" hint="详情页的播放源显示这个名字">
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
              <Each of={fields()} key={(f) => f.name}>
                {(field) => (
                  <Field label={field().label} hint="要修改请删除后重新添加">
                    <TextField value={i().config[field().name] ?? ""} onChange={() => {}} accessibilityLabel={field().label} disabled />
                  </Field>
                )}
              </Each>
              <Button label="保存" icon="check" size="lg" disabled={!name().trim()} class="self-stretch" onPress={save} />
              <Button label="删除播放源" icon="trash" variant="danger" class="self-stretch" onPress={remove} />
            </View>
          </Scroll>
        )}
      </If>
    </Page>
  );
}
