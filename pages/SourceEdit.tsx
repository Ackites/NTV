import { Scroll, signal, View } from "nsh";
import { nav } from "../nav";
import { removeSource, renameSource, sourceById } from "../store/sources";
import { Button, confirm, Empty, Field, Page, TextField } from "../ui";

export function SourceEdit(props: { id: string }) {
  const source = sourceById(props.id);
  const name = signal(source?.name ?? "");
  const save = () => {
    const value = name().trim();
    if (!source || !value) return;
    renameSource(source.id, value);
    nav.pop();
  };
  const remove = async () => {
    if (!source) return;
    const ok = await confirm({
      title: `删除“${source.name}”？`,
      description: "删除后需要重新添加。",
      confirmLabel: "删除",
      destructive: true,
    });
    if (!ok) return;
    removeSource(source.id);
    nav.pop();
  };

  return (
    <Page title="编辑资源站" onBack={() => nav.pop()}>
      <If when={source} else={<Empty icon="server" title="这个资源站已删除" class="flex-1" />}>
        {(s) => (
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
              <Field label="接口地址" hint="换地址请删除后重新添加">
                <TextField value={s().api} onChange={() => {}} accessibilityLabel="接口地址" disabled />
              </Field>
              <Button label="保存" icon="check" size="lg" disabled={!name().trim()} class="self-stretch" onPress={save} />
              <Button label="删除资源站" icon="trash" variant="danger" class="self-stretch" onPress={remove} />
            </View>
          </Scroll>
        )}
      </If>
    </Page>
  );
}
