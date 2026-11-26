import { cleanup, Scroll, signal, Text, View } from "nsh";
import { errorMessage } from "../lib/error";
import { parseIndex } from "../lib/plugin-index";
import { installPlugin } from "../lib/plugin-install";
import { checkPlugin, downloadText, normalizePluginUrl } from "../lib/plugin-source";
import { nav } from "../nav";
import { saveIndex } from "../store/indexes";
import { subscriptionByUrl } from "../store/subscriptions";
import { Button, Field, Page, TextField } from "../ui";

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
      const text = await downloadText(normalized);
      if (!alive) return;
      const index = parseIndex(text, normalized);
      if (index) {
        saveIndex(normalized, index.name);
        nav.replace({ name: "plugin-index", url: normalized });
        return;
      }
      const downloaded = checkPlugin(normalized, text);
      busy.set(false);
      if (!(await installPlugin(downloaded)) || !alive) return;
      nav.replace({ name: "plugin", id: downloaded.manifest.id });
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
          <Field label="插件地址" hint="插件（.js 文件）或插件仓库（.json 索引）的地址；GitHub 文件页面的链接会自动换成原始文件地址" error={error()}>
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
            插件可以提供媒体库（首页榜单、影视资料与搜索）、播放源、地址解析与主题。订阅后每天自动检查一次更新，需要访问新域名的更新要你确认。插件仓库添加后可以随时打开，挑着装。
          </Text>
        </View>
      </Scroll>
    </Page>
  );
}
