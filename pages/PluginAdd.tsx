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
          <Field label="插件地址" error={error()}>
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
        </View>
      </Scroll>
    </Page>
  );
}
