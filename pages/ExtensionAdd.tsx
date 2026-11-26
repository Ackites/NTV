import { cleanup, Scroll, signal, Text, View } from "nsh";
import { errorMessage } from "../lib/error";
import { describeAccess, downloadExtension, normalizeExtensionUrl } from "../lib/extension-source";
import { nav } from "../nav";
import { extensionById, isBuiltinId } from "../store/library";
import { addSubscription, subscriptionByUrl } from "../store/subscriptions";
import { Button, confirm, Field, Page, TextField } from "../ui";

export function ExtensionAdd() {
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
      normalized = normalizeExtensionUrl(url());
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
      const downloaded = await downloadExtension(normalized);
      if (!alive) return;
      const { id, name } = downloaded.manifest;
      if (isBuiltinId(id)) throw new Error(`扩展 id「${id}」与内置扩展重名`);
      if (extensionById(id)) throw new Error(`已经订阅过 id 为「${id}」的扩展`);
      busy.set(false);
      const ok = await confirm({ title: `添加「${name}」？`, description: describeAccess(downloaded.manifest), confirmLabel: "添加" });
      if (!ok || !alive) return;
      addSubscription(downloaded);
      nav.replace({ name: "extension", id });
    } catch (e) {
      if (alive) error.set(errorMessage(e));
    } finally {
      if (alive) busy.set(false);
    }
  };

  return (
    <Page title="添加扩展" onBack={() => nav.pop()}>
      <Scroll class="flex-1" scrollbar={false} keyboardDismissMode="on-drag">
        <View class="gap-5 p-4 pb-[env(safe-area-inset-bottom)]">
          <Field label="扩展地址" hint="扩展是一个 .js 文件；GitHub 文件页面的链接会自动换成原始文件地址" error={error()}>
            <TextField
              value={url()}
              onChange={(v) => {
                url.set(v);
                error.set(null);
              }}
              placeholder="https://…/extension.js"
              accessibilityLabel="扩展地址"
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
            扩展提供首页榜单、影视资料与搜索，可以替代豆瓣作为首页来源；播放仍使用资源站。订阅后每天自动检查一次更新，需要访问新域名的更新要你确认。
          </Text>
        </View>
      </Scroll>
    </Page>
  );
}
