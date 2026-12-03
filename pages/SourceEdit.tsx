// Editing a playback source: changing the name (shown as the source on the detail page) and the switch and option settings, or deleting it.
// A text setting (an API address and the like) is only shown rather than changed and a secret is not shown at all: a new address takes deleting and adding again (which tests the connection anew),
// while switches and options do not affect whether it connects, so changing them saves directly without a test.
// A QR code sign-in for credentials in the instance settings (a @login qrcode setting) offers "扫码登录": an expired credential is scanned again and the new one, once it tests fine, is saved together with the name
// and the options before going back, while a failed test states the reason and changes nothing.
import { Sources as SourceApi } from "ntv-native";
import { cleanup, signal, Text, View } from "nsh";
import { QrLoginPanel } from "../components/QrLogin";
import { ConfigForm } from "../components/ConfigForm";
import { cancellable } from "../lib/cancel";
import { completeValues, isTextual } from "../lib/config-fields";
import { errorMessage } from "../lib/error";
import { nav } from "../nav";
import { instanceById, removeInstance, updateInstance } from "../store/instances";
import { pluginById } from "../store/plugins";
import { loginAt, refOf } from "../store/settings";
import { Button, Centered, confirm, Empty, Field, Page, PageBody, TextField } from "../ui";
import { t } from "../lib/i18n";

export function SourceEdit(props: { id: string }) {
  const instance = instanceById(props.id);
  const all = () => (instance ? (pluginById(instance.plugin)?.manifest.fields ?? []) : []);
  const shown = () => all().filter((f) => isTextual(f) && f.kind !== "secret");
  const choices = () => all().filter((f) => !isTextual(f));
  const name = signal(instance?.name ?? "");
  const config = signal<Record<string, string>>({ ...(instance?.config ?? {}) });
  const plugin = () => (instance ? pluginById(instance.plugin) : undefined);
  const login = () => {
    const p = plugin();
    return p ? loginAt(p, "instance") : null;
  };
  const scanning = signal(false);
  /** Testing the new credentials after signing in again. */
  const busy = signal(false);
  const error = signal<string | null>(null);
  // Leaving the page cancels a test in progress, whose result no longer counts
  const page = new AbortController();
  cleanup(() => page.abort());
  const merged = () => ({ ...config(), ...completeValues(choices(), config()) });
  const save = () => {
    const value = name().trim();
    if (!instance || !value || busy()) return;
    updateInstance(instance.id, value, merged());
    nav.pop();
  };
  /** A successful new QR code sign-in: the new credentials are saved only once they test fine (with what the plugin tidied over them). */
  const loggedIn = async (fresh: Record<string, string>) => {
    scanning.set(false);
    const p = plugin();
    if (!instance || !p) return;
    const next = { ...merged(), ...fresh };
    busy.set(true);
    error.set(null);
    try {
      const normalized = await SourceApi.validate(cancellable(refOf(p, next), page.signal));
      if (page.signal.aborted) return;
      config.set({ ...next, ...(normalized ?? {}) });
      busy.set(false);
      save();
    } catch (e) {
      if (!page.signal.aborted) error.set(t("common.connection_failed", { reason: errorMessage(e) }));
    } finally {
      if (!page.signal.aborted) busy.set(false);
    }
  };
  const remove = async () => {
    if (!instance) return;
    const ok = await confirm({
      title: t("sources.delete_confirm", { name: instance.name }),
      description: t("sources.delete_description"),
      confirmLabel: t("common.delete"),
      destructive: true,
    });
    if (!ok) return;
    removeInstance(instance.id);
    nav.pop();
  };

  return (
    <Page title={t("sources.edit")} onBack={() => nav.pop()}>
      <If when={instance} else={<Centered><Empty icon="server" title={t("sources.deleted")} /></Centered>}>
        {(i) => (
          <PageBody class="gap-5">
            <Field label={t("sources.name")}>
              <TextField
                value={name()}
                onChange={(v) => name.set(v)}
                placeholder={t("sources.name_placeholder")}
                accessibilityLabel={t("sources.name")}
                returnKeyType="done"
                onSubmit={save}
                clearable
              />
            </Field>
            <Each of={shown()} key={(f) => f.name}>
              {(field) => (
                <Field label={field().label}>
                  <TextField value={i().config[field().name] ?? ""} onChange={() => {}} accessibilityLabel={field().label} disabled />
                </Field>
              )}
            </Each>
            <ConfigForm
              fields={choices()}
              values={config()}
              onChange={(field, value) => config.update((c) => ({ ...c, [field]: value }))}
            />
            <View class="flex-row gap-3">
              <If when={login()}>
                <Button
                  label={t("login.qr_title")}
                  busyLabel={t("sources.testing")}
                  accessibilityLabel={t("login.qr_title")}
                  icon="scan"
                  size="lg"
                  variant="secondary"
                  busy={busy()}
                  class="flex-1"
                  onPress={() => scanning.set(true)}
                />
              </If>
              <Button label={t("common.save")} icon="check" size="lg" disabled={!name().trim()} class="flex-1" onPress={save} />
            </View>
            <If when={error()}>{(e) => <Text class="px-1 text-[15px] text-destructive">{e()}</Text>}</If>
            <If when={login() ? plugin() : undefined}>
              {(p) => <QrLoginPanel plugin={p()} config={merged()} open={scanning()} onClose={() => scanning.set(false)} onDone={(v) => void loggedIn(v)} />}
            </If>
            <Button label={t("sources.delete")} icon="trash" variant="danger" class="self-stretch" onPress={remove} />
          </PageBody>
        )}
      </If>
    </Page>
  );
}
