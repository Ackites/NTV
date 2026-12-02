// Adding a plugin: one input taking a URL or a pasted script (a plugin being one file) and a "粘贴" button reading the clipboard.
// - A URL is downloaded: a plugin repository (index) is recorded and opened to install from, while a plugin has its manifest validated → its version, capabilities and reachable hosts listed
//   for the user to confirm → and is subscribed with its page opened.
// - A script (holding an ==NTVPlugin== declaration block) has its manifest validated and is added after the same confirmation with its page opened; it has no URL and never updates itself. A pasted plugin's id
//   matching an existing one makes it an update (installScript in lib/plugin-install).
import { Clipboard, cleanup, signal, View } from "nsh";
import { errorMessage } from "../lib/error";
import { parseIndex } from "../lib/plugin-index";
import { installPlugin, installScript } from "../lib/plugin-install";
import { checkPlugin, downloadText, isScript, normalizePluginUrl } from "../lib/plugin-source";
import { nav } from "../nav";
import { saveIndex } from "../store/indexes";
import { subscriptionByUrl } from "../store/subscriptions";
import { Button, Field, Page, PageBody, TextField } from "../ui";
import { t } from "../lib/i18n";

export function PluginAdd() {
  const input = signal("");
  const error = signal<string | null>(null);
  const busy = signal(false);
  /** What was filled in is a script. */
  const script = () => isScript(input());
  // After leaving the page a download in progress no longer counts
  let alive = true;
  cleanup(() => {
    alive = false;
  });

  const addUrl = async () => {
    let normalized: string;
    try {
      normalized = normalizePluginUrl(input());
    } catch (e) {
      error.set(errorMessage(e));
      return;
    }
    if (subscriptionByUrl(normalized)) {
      error.set(t("plugins.url_subscribed"));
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

  const addScript = async () => {
    try {
      const result = await installScript(input());
      if (result && alive) nav.replace({ name: "plugin", id: result.id });
    } catch (e) {
      if (alive) error.set(errorMessage(e));
    }
  };

  const add = async () => {
    if (busy() || !input().trim()) return;
    error.set(null);
    await (script() ? addScript() : addUrl());
  };

  /** Reads the clipboard, taking a URL or a script. */
  const paste = async () => {
    if (busy()) return;
    try {
      const text = await Clipboard.readText();
      if (!alive) return;
      if (!text.trim()) {
        error.set(t("common.clipboard_empty"));
        return;
      }
      input.set(text);
      error.set(null);
    } catch (e) {
      if (alive) error.set(errorMessage(e));
    }
  };

  return (
    <Page title={t("plugins.add")} onBack={() => nav.pop()}>
      <PageBody class="gap-5" keyboardDismiss>
        <Field label={t("plugins.url_or_script")} error={error()}>
          <TextField
            value={input()}
            onChange={(v) => {
              input.set(v);
              error.set(null);
            }}
            placeholder="https://…/plugin.js"
            accessibilityLabel={t("plugins.url_or_script")}
            multiline
            autoCapitalize="none"
            autoCorrect={false}
            invalid={!!error()}
            readonly={busy()}
          />
        </Field>
        <View class="flex-row gap-3">
          <Button label={t("common.paste")} icon="paste" variant="secondary" size="lg" class="flex-1" onPress={paste} />
          <Button
            label={script() ? t("plugins.add_script") : t("plugins.download_add")}
            busyLabel={t("plugins.downloading")}
            accessibilityLabel={script() ? t("plugins.add_script") : t("plugins.download_add")}
            icon="plus"
            size="lg"
            busy={busy()}
            disabled={!input().trim()}
            class="flex-[2]"
            onPress={add}
          />
        </View>
      </PageBody>
    </Page>
  );
}
