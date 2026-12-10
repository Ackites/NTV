// Editing a playback source: rename, adjust switch/option fields (text/URL fields are read-only and secrets are hidden since a new address needs re-adding + validation),
// re-authenticate via QR login (validated before saving; aborted on unmount via pageSignal), or delete.
import { signal, Text, View } from "nsh";
import { Sources as SourceApi } from "ntv-native";
import { ConfigForm } from "../components/ConfigForm";
import { QrLoginPanel } from "../components/QrLogin";
import { cancellable } from "../lib/cancel";
import { completeValues, isTextual } from "../lib/config-fields";
import { errorMessage } from "../lib/error";
import { t } from "../lib/i18n";
import { nav } from "../nav";
import { instanceById, removeInstance, updateInstance } from "../store/instances";
import { pluginById } from "../store/plugins";
import { loginAt, refOf } from "../store/settings";
import { Button, Centered, confirm, Empty, Field, Page, PageBody, pageSignal, TextField } from "../ui";

export function SourceEdit(props: { id: string }) {
  const instance = instanceById(props.id);
  const plugin = () => (instance ? pluginById(instance.plugin) : undefined);
  const all = () => plugin()?.manifest.fields ?? [];
  const shown = () => all().filter((f) => isTextual(f) && f.kind !== "secret");
  const choices = () => all().filter((f) => !isTextual(f));
  const name = signal(instance?.name ?? "");
  const config = signal<Record<string, string>>({ ...(instance?.config ?? {}) });
  const login = () => {
    const p = plugin();
    return p ? loginAt(p, "instance") : null;
  };
  const scanning = signal(false);
  const busy = signal(false);
  const error = signal<string | null>(null);
  const sig = pageSignal();
  const merged = () => ({ ...config(), ...completeValues(choices(), config()) });

  const save = () => {
    const value = name().trim();
    if (!instance || !value || busy()) return;
    updateInstance(instance.id, value, merged());
    nav.pop();
  };

  /** Re-authenticated via QR login: validate the fresh credentials before persisting name and options. */
  const loggedIn = async (fresh: Record<string, string>) => {
    scanning.set(false);
    const p = plugin();
    if (!instance || !p) return;
    const next = { ...merged(), ...fresh };
    busy.set(true);
    error.set(null);
    try {
      const normalized = await SourceApi.validate(cancellable(refOf(p, next), sig));
      if (sig.aborted) return;
      config.set({ ...next, ...(normalized ?? {}) });
      busy.set(false);
      save();
    } catch (e) {
      if (!sig.aborted) error.set(t("common.connection_failed", { reason: errorMessage(e) }));
    } finally {
      if (!sig.aborted) busy.set(false);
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
