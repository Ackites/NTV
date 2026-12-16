// Adding a playback source: pick a source plugin (auto-picked if only one addable plugin exists; single-instance plugins already added show "已添加"),
// fill instance fields + name (or scan QR for instance-level @login qrcode), validate and normalize via source.validate, then save.
// Leaving the page aborts any in-flight validation via pageSignal.
import { signal, Text, View } from "nsh";
import { Sources as SourceApi } from "ntv-native";
import { ConfigForm } from "../components/ConfigForm";
import { QrLoginPanel } from "../components/QrLogin";
import { cancellable } from "../lib/cancel";
import { completeValues, defaultInstanceName, missingFields } from "../lib/config-fields";
import { errorMessage } from "../lib/error";
import { t } from "../lib/i18n";
import { nav } from "../nav";
import { addInstance, canAddInstance, hasInstance } from "../store/instances";
import { type Plugin, pluginById, pluginsProviding } from "../store/plugins";
import { isConfigured, loginAt, refOf } from "../store/settings";
import { Badge, Button, ButtonRow, Centered, DividedList, Empty, Field, FORM, IconTile, ListItem, ListSection, Page, PageBody, pageSignal, TextField, touchFill } from "../ui";

export function SourceAdd(props: { plugin?: string }) {
  const chosen = signal<string | null>(props.plugin ?? null);
  const plugin = (): Plugin | undefined => {
    const id = chosen();
    if (id) return pluginById(id);
    const all = pluginsProviding("source");
    return all.length === 1 && canAddInstance(all[0]) ? all[0] : undefined;
  };
  return (
    <Page title={t("playback.add_source")} onBack={() => nav.pop()}>
      <If when={plugin()} else={<PluginPicker onPick={(id) => chosen.set(id)} />}>
        {(p) => <InstanceForm plugin={p()} />}
      </If>
    </Page>
  );
}

function PluginPicker(props: { onPick: (id: string) => void }) {
  const plugins = () => pluginsProviding("source");
  return (
    <If when={plugins().length > 0} else={<Centered><Empty icon="server" title={t("sources.no_plugins")} /></Centered>}>
      <PageBody>
        <ListSection title={t("sources.choose_plugin")}>
          <DividedList each={plugins()} key={(p) => p.manifest.id} inset>
            {(p) => (
              <ListItem
                title={p().manifest.name}
                subtitle={p().manifest.description ?? undefined}
                leading={<IconTile icon="server" color="green" />}
                trailing={canAddInstance(p()) ? undefined : <Badge label={t("common.added")} />}
                disabled={!canAddInstance(p())}
                onPress={() => props.onPick(p().manifest.id)}
              />
            )}
          </DividedList>
        </ListSection>
      </PageBody>
    </If>
  );
}

function InstanceForm(props: { plugin: Plugin }) {
  const values = signal<Record<string, string>>({});
  const name = signal("");
  const error = signal<string | null>(null);
  const busy = signal(false);
  const scanning = signal(false);
  const sig = pageSignal();
  const fields = () => props.plugin.manifest.fields;
  const fallbackName = () => defaultInstanceName(fields(), values(), props.plugin.manifest.name);
  const finalName = () => name().trim() || fallbackName();
  const complete = () => !!finalName() && missingFields(fields(), values()).length === 0;
  const login = () => loginAt(props.plugin, "instance");

  const save = async () => {
    if (busy() || !complete()) return;
    const plugin = props.plugin;
    const draft = completeValues(fields(), values());
    error.set(null);
    busy.set(true);
    try {
      // Normalized fields from source.validate override filled values while unreturned fields (switches, options) stay as-is
      const config = { ...draft, ...((await SourceApi.validate(cancellable(refOf(plugin, draft), sig))) ?? {}) };
      if (sig.aborted) return;
      if (hasInstance(plugin.manifest.id, config)) {
        error.set(t("sources.duplicate"));
        return;
      }
      addInstance(plugin.manifest.id, finalName(), config);
      nav.pop();
    } catch (e) {
      if (!sig.aborted) error.set(t("common.connection_failed", { reason: errorMessage(e) }));
    } finally {
      if (!sig.aborted) busy.set(false);
    }
  };

  return (
    <If
      when={isConfigured(props.plugin)}
      else={
        <Centered>
          <Empty icon="gear" title={t("sources.configure_first", { name: props.plugin.manifest.name })}>
            <Button label={t("sources.configure")} onPress={() => nav.push({ name: "plugin", id: props.plugin.manifest.id })} />
          </Empty>
        </Centered>
      }
    >
      <PageBody keyboardDismiss>
        <Text class="px-1 text-[13px] text-muted-foreground">{props.plugin.manifest.description ?? props.plugin.manifest.name}</Text>
        <ConfigForm
          fields={fields()}
          values={values()}
          readonly={busy()}
          onChange={(field, value) => {
            values.update((v) => ({ ...v, [field]: value }));
            error.set(null);
          }}
        />
        <Field label={t("sources.name")} error={error()}>
          <TextField
            value={name()}
            onChange={(v) => {
              name.set(v);
              error.set(null);
            }}
            placeholder={fallbackName() || t("sources.name_placeholder")}
            accessibilityLabel={t("sources.name")}
            returnKeyType="done"
            onSubmit={save}
            invalid={!!error()}
            readonly={busy()}
          />
        </Field>
        {(() => {
          const qrBtn = () => (
            <If when={login()}>
              <Button label={t("login.qr_title")} icon="scan" size="lg" variant="secondary" class={touchFill("flex-1")} onPress={() => !busy() && scanning.set(true)} />
            </If>
          );
          const saveBtn = () => (
            <Button
              label={t("sources.test_save")}
              busyLabel={t("sources.testing")}
              accessibilityLabel={t("sources.test_save")}
              icon="check"
              size="lg"
              busy={busy()}
              disabled={!complete()}
              class={touchFill("flex-1")}
              onPress={save}
            />
          );
          return (
            <ButtonRow align="start" touchClass="flex-row gap-3">
              {FORM === "desktop" ? (
                <>
                  {saveBtn()}
                  {qrBtn()}
                </>
              ) : (
                <>
                  {qrBtn()}
                  {saveBtn()}
                </>
              )}
            </ButtonRow>
          );
        })()}
        <If when={login()}>
          <QrLoginPanel
            plugin={props.plugin}
            config={completeValues(fields(), values())}
            open={scanning()}
            onClose={() => scanning.set(false)}
            onDone={(fresh) => {
              scanning.set(false);
              values.update((v) => ({ ...v, ...fresh }));
              error.set(null);
              void save();
            }}
          />
        </If>
      </PageBody>
    </If>
  );
}
