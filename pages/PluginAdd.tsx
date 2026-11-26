import { cleanup, Scroll, signal, Text, View } from "nsh";
import { errorMessage } from "../lib/error";
import { describeAccess, downloadPlugin, normalizePluginUrl } from "../lib/plugin-source";
import { nav } from "../nav";
import { isBuiltinId, pluginById } from "../store/plugins";
import { addSubscription, subscriptionByUrl } from "../store/subscriptions";
import { Button, confirm, Field, Page, TextField } from "../ui";

export function PluginAdd() {
  const url = signal("");
  const error = signal<string | null>(null);
  const busy = signal(false);
  // After leaving the page a download in progress no longer counts
  let alive = true;
  cleanup(() => {
    alive = false;
  });

  const add = async () => {
    if (busy() || !url().trim()) return;
    error.set(null);
    let normalized: string;
    try {
      normalized = normalizePluginUrl(url());
    } catch (e) {
      error.set(errorMessage(e));
      return;
    }
    if (subscriptionByUrl(normalized)) {
      error.set("这个地址已经订阅过了");
      return;
    }
    busy.set(true);
    try {
      const downloaded = await downloadPlugin(normalized);
      if (!alive) return;
      const { id, name } = downloaded.manifest;
      if (isBuiltinId(id)) throw new Error(`插件 id「${id}」与内置插件重名`);
      if (pluginById(id)) throw new Error(`已经订阅过 id 为「${id}」的插件`);
      busy.set(false);
      const ok = await confirm({ title: `添加「${name}」？`, description: describeAccess(downloaded.manifest), confirmLabel: "添加" });
      if (!ok || !alive) return;
      addSubscription(downloaded);
      nav.replace({ name: "plugin", id });
    } catch (e) {
      if (alive) error.set(errorMessage(e));
    } finally {
      if (alive) busy.set(false);
    }
  };

  return (
    <Page title="添加插件" onBack={() => nav.pop()}>
      <Scroll class="flex-1" scrollbar={false} keyboardDismissMode="on-drag">
        <View class="gap-5 p-4 pb-[env(safe-area-inset-bottom)]">
          <Field label="插件地址" hint="插件是一个 .js 文件；GitHub 文件页面的链接会自动换成原始文件地址" error={error()}>
            <TextField
              value={url()}
              onChange={(v) => {
                url.set(v);
                error.set(null);
              }}
              placeholder="https://…/plugin.js"
              accessibilityLabel="插件地址"
              keyboardType="url"
              autoCapitalize="none"
              autoCorrect={false}
              returnKeyType="done"
              onSubmit={add}
              invalid={!!error()}
              clearable
              disabled={busy()}
            />
          </Field>
          <Button
            label={busy() ? "正在下载" : "下载并添加"}
            accessibilityLabel="下载并添加"
            icon="plus"
            size="lg"
            busy={busy()}
            disabled={!url().trim()}
            class="self-stretch"
            onPress={add}
          />
          <Text class="px-1 text-[13px] leading-[18px] text-muted-foreground">
            插件可以提供媒体库（首页榜单、影视资料与搜索）、播放源等功能。订阅后每天自动检查一次更新，需要访问新域名的更新要你确认。
          </Text>
        </View>
      </Scroll>
    </Page>
  );
}
