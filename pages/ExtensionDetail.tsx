import { cleanup, Scroll, signal, Text, View } from "nsh";
import { errorMessage } from "../lib/error";
import { nav } from "../nav";
import {
  envOf,
  type Extension,
  extensionById,
  fetchList,
  fetchLists,
  isPrimary,
  missingEnv,
  setEnv,
  setPrimaryExtension,
} from "../store/library";
import { Button, Card, Empty, Field, Page, TextField } from "../ui";

export function ExtensionDetail(props: { id: string }) {
  const ext = extensionById(props.id);
  return (
    <Page title={ext?.manifest.name ?? "扩展"} onBack={() => nav.pop()}>
      <If when={ext} else={<Empty icon="alert" title="扩展不存在" class="flex-1" />}>
        {(e) => <ExtensionBody ext={e()} />}
      </If>
    </Page>
  );
}

type Status = { ok: boolean; text: string };

function ExtensionBody(props: { ext: Extension }) {
  const ext = props.ext;
  const specs = ext.manifest.env;
  /** The settings being typed, written only on save. */
  const drafts = signal<Record<string, string>>({ ...envOf(ext) });
  const busy = signal(false);
  const status = signal<Status | null>(null);
  let alive = true;
  cleanup(() => {
    alive = false;
  });

  const save = async () => {
    if (busy()) return;
    for (const spec of specs) setEnv(ext, spec.name, drafts()[spec.name] ?? "");
    if (missingEnv(ext).length > 0) {
      status.set({ ok: false, text: "还有没填写的配置项" });
      return;
    }
    busy.set(true);
    status.set(null);
    try {
      const lists = await fetchLists(ext);
      if (lists[0]) await fetchList(ext, lists[0].id, 1);
      if (alive) status.set({ ok: true, text: "连接成功" });
    } catch (e) {
      if (alive) status.set({ ok: false, text: `连接失败：${errorMessage(e)}` });
    } finally {
      if (alive) busy.set(false);
    }
  };

  return (
    <Scroll class="flex-1" keyboardDismissMode="on-drag">
      <View class="gap-6 p-4 pb-[env(safe-area-inset-bottom)]">
        <Card padded class="gap-2">
          <Text class="text-[22px] font-bold text-foreground">{ext.manifest.name}</Text>
          <Text class="text-[13px] text-muted-foreground">{`版本 ${ext.manifest.version} · 内置`}</Text>
          <If when={ext.manifest.description}>
            {(description) => <Text class="text-[15px] leading-[22px] text-foreground">{description()}</Text>}
          </If>
          <Text class="text-[13px] text-muted-foreground">{`可访问：${ext.manifest.hosts.join("、") || "无"}`}</Text>
        </Card>

        <If when={specs.length > 0}>
          <View class="gap-4">
            <Each of={specs} key={(s) => s.name}>
              {(spec) => (
                <Field label={spec().label} hint="只保存在这台设备上">
                  <TextField
                    value={drafts()[spec().name] ?? ""}
                    onChange={(v) => {
                      drafts.update((d) => ({ ...d, [spec().name]: v }));
                      status.set(null);
                    }}
                    placeholder={spec().name}
                    accessibilityLabel={spec().label}
                    masked
                    autoCapitalize="none"
                    autoCorrect={false}
                    clearable
                    disabled={busy()}
                  />
                </Field>
              )}
            </Each>
            <Button
              label={busy() ? "正在测试连接" : "保存并测试连接"}
              accessibilityLabel="保存并测试连接"
              icon="check"
              size="lg"
              variant="secondary"
              busy={busy()}
              class="self-stretch"
              onPress={save}
            />
            <If when={status()}>
              {(s) => (
                <Text class="px-1 text-[15px]" classList={{ "text-success": s().ok, "text-destructive": !s().ok }}>
                  {s().text}
                </Text>
              )}
            </If>
          </View>
        </If>

        <If
          when={isPrimary(ext)}
          else={
            <View class="gap-2">
              <Button
                label="设为首页来源"
                size="lg"
                class="self-stretch"
                disabled={missingEnv(ext).length > 0}
                onPress={() => setPrimaryExtension(ext)}
              />
              <If when={missingEnv(ext).length > 0}>
                <Text class="px-1 text-[13px] text-muted-foreground">填写并保存配置项后才能使用</Text>
              </If>
            </View>
          }
        >
          <Text class="px-1 text-[15px] text-muted-foreground">首页正在使用这个来源</Text>
        </If>
      </View>
    </Scroll>
  );
}
