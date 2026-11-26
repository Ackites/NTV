import { cleanup, Scroll, signal, View } from "nsh";
import { Catalog } from "ntv-native";
import { errorMessage } from "../lib/error";
import { nav } from "../nav";
import { addSource, hasSourceApi } from "../store/sources";
import { Button, Field, Page, TextField } from "../ui";

export function SourceAdd() {
  const api = signal("");
  const name = signal("");
  const error = signal<string | null>(null);
  const busy = signal(false);
  // After leaving the page a test in progress no longer counts
  let alive = true;
  cleanup(() => {
    alive = false;
  });

  const save = async () => {
    if (busy() || !api().trim() || !name().trim()) return;
    error.set(null);
    let normalized: string;
    try {
      normalized = Catalog.normalizeApi(api());
    } catch (e) {
      error.set(errorMessage(e));
      return;
    }
    if (hasSourceApi(normalized)) {
      error.set("这个资源站已经添加过了");
      return;
    }
    busy.set(true);
    try {
      await Catalog.categories(normalized);
      if (!alive) return;
      addSource(name().trim(), normalized);
      nav.pop();
    } catch (e) {
      if (alive) error.set(`连接失败：${errorMessage(e)}`);
    } finally {
      if (alive) busy.set(false);
    }
  };

  return (
    <Page title="添加资源站" onBack={() => nav.pop()}>
      <Scroll class="flex-1" scrollbar={false}>
        <View class="gap-5 p-4 pb-[env(safe-area-inset-bottom)]">
          <Field label="接口地址" hint="苹果 CMS V10 采集接口，JSON 或 XML 均可" error={error()}>
            <TextField
              value={api()}
              onChange={(v) => {
                api.set(v);
                error.set(null);
              }}
              placeholder="https://…/api.php/provide/vod/"
              accessibilityLabel="接口地址"
              keyboardType="url"
              autoCapitalize="none"
              autoCorrect={false}
              returnKeyType="next"
              invalid={!!error()}
              clearable
              disabled={busy()}
            />
          </Field>
          <Field label="名称" hint="详情页的播放源显示这个名字">
            <TextField
              value={name()}
              onChange={(v) => name.set(v)}
              placeholder="如：量子资源"
              accessibilityLabel="名称"
              returnKeyType="done"
              onSubmit={save}
              disabled={busy()}
            />
          </Field>
          <Button
            label={busy() ? "正在测试连接" : "测试并保存"}
            accessibilityLabel="测试并保存"
            icon="check"
            size="lg"
            busy={busy()}
            disabled={!api().trim() || !name().trim()}
            class="self-stretch"
            onPress={save}
          />
        </View>
      </Scroll>
    </Page>
  );
}
