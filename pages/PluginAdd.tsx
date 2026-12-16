// Adding a plugin: one input taking a URL (single plugin or plugin repository index) or a pasted ==NTVPlugin== script, plus a Paste button.
// Leaving the page aborts pending downloads/confirmations via pageSignal so stale navigations never fire.
import { Clipboard, signal, View } from "nsh";
import { errorMessage } from "../lib/error";
import { t } from "../lib/i18n";
import { parseIndex } from "../lib/plugin-index";
import { installPlugin, installScript } from "../lib/plugin-install";
import { checkPlugin, downloadText, isScript, normalizePluginUrl } from "../lib/plugin-source";
import { isStremioAddonUrl } from "../lib/stremio-match";
import { nav } from "../nav";
import { saveIndex } from "../store/indexes";
import { subscriptionByUrl } from "../store/subscriptions";
import { Button, ButtonRow, Field, FORM, Page, PageBody, pageSignal, TextField, touchFill } from "../ui";

export function PluginAdd() {
  const input = signal("");
  const error = signal<string | null>(null);
  const busy = signal(false);
  const script = () => isScript(input());
  const sig = pageSignal();

  const addUrl = async () => {
    const raw = input().trim();
    if (isStremioAddonUrl(raw)) {
      nav.replace({ name: "stremio-install", url: raw });
      return;
    }
    let normalized: string;
    try {
      normalized = normalizePluginUrl(raw);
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
      if (sig.aborted) return;
      const index = parseIndex(text, normalized);
      if (index) {
        saveIndex(normalized, index.name);
        nav.replace({ name: "plugin-index", url: normalized });
        return;
      }
      const downloaded = checkPlugin(normalized, text);
      busy.set(false);
      if (!(await installPlugin(downloaded)) || sig.aborted) return;
      nav.replace({ name: "plugin", id: downloaded.manifest.id });
    } catch (e) {
      if (!sig.aborted) error.set(errorMessage(e));
    } finally {
      if (!sig.aborted) busy.set(false);
    }
  };

  const add = async () => {
    if (busy() || !input().trim()) return;
    error.set(null);
    if (!script()) return addUrl();
    try {
      const result = await installScript(input());
      if (result && !sig.aborted) nav.replace({ name: "plugin", id: result.id });
    } catch (e) {
      if (!sig.aborted) error.set(errorMessage(e));
    }
  };

  const paste = async () => {
    if (busy()) return;
    try {
      const text = await Clipboard.readText();
      if (sig.aborted) return;
      if (!text.trim()) {
        error.set(t("common.clipboard_empty"));
        return;
      }
      input.set(text);
      error.set(null);
    } catch (e) {
      if (!sig.aborted) error.set(errorMessage(e));
    }
  };

  return (
    <Page title={t("plugins.add")} onBack={() => nav.pop()}>
      <PageBody keyboardDismiss>
        <Field label={t("plugins.url_or_script")} error={error()}>
          <TextField
            value={input()}
            onChange={(v) => {
              input.set(v);
              error.set(null);
            }}
            placeholder="https://…/plugin.js · stremio://…/manifest.json"
            accessibilityLabel={t("plugins.url_or_script")}
            multiline
            autoCapitalize="none"
            autoCorrect={false}
            invalid={!!error()}
            readonly={busy()}
          />
        </Field>
        {(() => {
          const pasteBtn = () => (
            <Button label={t("common.paste")} icon="paste" variant="secondary" size="lg" class={touchFill("flex-1")} onPress={paste} />
          );
          const addBtn = () => (
            <Button
              label={script() ? t("plugins.add_script") : t("plugins.download_add")}
              busyLabel={t("plugins.downloading")}
              accessibilityLabel={script() ? t("plugins.add_script") : t("plugins.download_add")}
              icon="plus"
              size="lg"
              busy={busy()}
              disabled={!input().trim()}
              class={touchFill("flex-[2]")}
              onPress={add}
            />
          );
          return (
            <ButtonRow align="start" touchClass="flex-row gap-3">
              {FORM === "desktop" ? (
                <>
                  {addBtn()}
                  {pasteBtn()}
                </>
              ) : (
                <>
                  {pasteBtn()}
                  {addBtn()}
                </>
              )}
            </ButtonRow>
          );
        })()}
      </PageBody>
    </Page>
  );
}
