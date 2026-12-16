// A plugin page: description and reachable hosts, plugin-level settings (@setting, saved and validated via top-level validate),
// QR code sign-in for plugin-level credentials (@login qrcode), a "功能" group linking each capability to its page in "我的",
// plus subscription URL / update check (confirming new hosts) / paste-update / deletion for third-party plugins.
import { Clipboard, cleanup, signal, Text, View } from "nsh";
import { type Capability, Plugins as PluginApi } from "ntv-native";
import { CAPABILITY_LOOKS } from "../components/capabilities";
import { ConfigForm } from "../components/ConfigForm";
import { QrLoginPanel } from "../components/QrLogin";
import { completeValues } from "../lib/config-fields";
import { errorMessage } from "../lib/error";
import { t } from "../lib/i18n";
import { installScript } from "../lib/plugin-install";
import { addedHosts, capabilityLabel, checkScript, describeAccess, describeHosts, type Downloaded, isScript } from "../lib/plugin-source";
import { nav, type Route } from "../nav";
import { isPrimary } from "../store/catalog";
import { activeInstances, allInstances } from "../store/instances";
import { originLabel, type Plugin, pluginById } from "../store/plugins";
import { isResolverEnabled } from "../store/resolvers";
import { isConfigured, loginAt, needsLogin, refOf, setSetting, settingsOf } from "../store/settings";
import { checkUpdate, replaceSource, subscriptionById } from "../store/subscriptions";
import { isActiveTheme } from "../store/theme";
import { uninstall } from "../store/uninstall";
import { Button, ButtonRow, Card, Centered, confirm, createFeedback, DividedList, Empty, Feedback, FORM, IconTile, ListItem, ListSection, Page, PageBody, pageSignal, touchFill } from "../ui";

/** How long (ms) the button reads "已保存" after a successful save. */
const SAVED_MS = 2000;

export function PluginDetail(props: { id: string }) {
  const plugin = () => pluginById(props.id);
  const feedback = createFeedback();
  return (
    <Page title={plugin()?.manifest.name ?? t("mine.plugins")} onBack={() => nav.pop()}>
      <If when={plugin()} else={<Centered><Empty icon="alert" title={t("plugins.missing")} /></Centered>}>
        {(p) => <PluginBody plugin={p()} feedback={feedback} />}
      </If>
      <Feedback state={feedback} />
    </Page>
  );
}

function PluginBody(props: { plugin: Plugin; feedback: ReturnType<typeof createFeedback> }) {
  /** The current version, whose manifest and source change on an update and stay stable through deletion. */
  const plugin = () => pluginById(props.plugin.manifest.id) ?? props.plugin;
  const manifest = () => plugin().manifest;
  return (
    <PageBody keyboardDismiss>
      <Card padded class="gap-2">
        <Text class="text-[22px] font-bold text-foreground">{manifest().name}</Text>
        <Text class="text-[13px] text-muted-foreground">{t("plugins.version_origin", { version: manifest().version, origin: originLabel(plugin().origin) })}</Text>
        <If when={manifest().description}>
          {(description) => <Text class="text-[15px] leading-[22px] text-foreground">{description()}</Text>}
        </If>
        <Text class="text-[13px] text-muted-foreground">{t("plugins.hosts_line", { hosts: describeHosts(manifest().hosts) })}</Text>
      </Card>

      <If when={manifest().settings.length > 0}>
        <SettingsSection plugin={plugin()} />
      </If>
      <FeatureSection plugin={plugin()} />
      <If when={plugin().origin !== "builtin"}>
        <InstalledSection plugin={plugin()} feedback={props.feedback} />
      </If>
    </PageBody>
  );
}

/**
 * Plugin-level settings: persisted first, then tested via top-level validate (storing any normalized values returned).
 * Instance settings (@field) live on SourceAdd / SourceEdit and are tested by source.validate instead.
 */
function SettingsSection(props: { plugin: Plugin }) {
  /** Settings being typed, written only on save. */
  const drafts = signal<Record<string, string>>({ ...settingsOf(props.plugin) });
  const busy = signal(false);
  const error = signal<string | null>(null);
  const saved = signal(false);
  const scanning = signal(false);
  const sig = pageSignal();
  let savedTimer: ReturnType<typeof setTimeout> | undefined;
  cleanup(() => clearTimeout(savedTimer));

  /** Switches and options always persist their current value; empty text counts as a deletion. */
  const write = (p: Plugin, values: Record<string, string>) => {
    const complete = completeValues(p.manifest.settings, values);
    for (const field of p.manifest.settings) setSetting(p, field.name, complete[field.name] ?? "");
  };

  const save = async () => {
    if (busy()) return;
    const p = props.plugin;
    write(p, drafts());
    if (!isConfigured(p)) {
      error.set(t("plugins.settings_incomplete"));
      return;
    }
    busy.set(true);
    error.set(null);
    saved.set(false);
    try {
      // Not cancelled on unmount: settings are already persisted and normalized values should still be stored when returned
      const normalized = await PluginApi.validate(refOf(p));
      if (normalized) {
        write(p, { ...settingsOf(p), ...normalized });
        // Only overwrite fields the plugin normalized, preserving switches/options changed during the async save
        if (!sig.aborted) drafts.update((d) => ({ ...d, ...normalized }));
      }
      if (!sig.aborted) {
        saved.set(true);
        clearTimeout(savedTimer);
        savedTimer = setTimeout(() => saved.set(false), SAVED_MS);
      }
    } catch (err) {
      if (!sig.aborted) error.set(t("common.connection_failed", { reason: errorMessage(err) }));
    } finally {
      if (!sig.aborted) busy.set(false);
    }
  };

  return (
    <View class="gap-4">
      <ConfigForm
        fields={props.plugin.manifest.settings}
        values={drafts()}
        readonly={busy()}
        onChange={(name, value) => {
          drafts.update((d) => ({ ...d, [name]: value }));
          error.set(null);
          saved.set(false);
        }}
      />
      {(() => {
        const qrBtn = () => (
          <If when={loginAt(props.plugin, "plugin")}>
            {/* Not dimmed while saving (avoids flicker), and taps are ignored while busy so QR sign-in cannot race with a save */}
            <Button label={t("login.qr_title")} icon="scan" size="lg" variant="secondary" class={touchFill("flex-1")} onPress={() => !busy() && scanning.set(true)} />
          </If>
        );
        const saveBtn = () => (
          <Button
            label={saved() ? t("common.saved") : t("common.save")}
            busyLabel={t("common.saving")}
            accessibilityLabel={t("common.save")}
            icon="check"
            size="lg"
            variant="secondary"
            busy={busy()}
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
      <If when={error()}>{(message) => <Text class="px-1 text-[15px] text-destructive">{message()}</Text>}</If>
      <If when={loginAt(props.plugin, "plugin")}>
        <QrLoginPanel
          plugin={props.plugin}
          open={scanning()}
          onClose={() => scanning.set(false)}
          onDone={(settings) => {
            scanning.set(false);
            drafts.update((d) => ({ ...d, ...settings }));
            void save();
          }}
        />
      </If>
    </View>
  );
}

function FeatureSection(props: { plugin: Plugin }) {
  const id = () => props.plugin.manifest.id;
  const instances = () => allInstances().filter((i) => i.plugin === id()).length;
  const enabledInstances = () => activeInstances().filter((i) => i.plugin.manifest.id === id()).length;
  const rows = (): { capability: Capability; state: string; to: Route | null }[] =>
    props.plugin.manifest.provides.map((capability) => {
      switch (capability) {
        case "catalog":
          return { capability, state: isPrimary(props.plugin) ? t("mine.catalogs") : t("plugins.not_chosen"), to: { name: "catalogs" } };
        case "source":
          if (instances() > 0) {
            return { capability, state: t("plugins.sources_enabled", { enabled: enabledInstances(), total: instances() }), to: { name: "sources" } };
          }
          return isConfigured(props.plugin)
            ? { capability, state: t("plugins.no_source_added"), to: { name: "source-add", plugin: id() } }
            : { capability, state: needsLogin(props.plugin) ? t("plugins.needs_login") : t("plugins.needs_setup"), to: null };
        case "resolver":
          return {
            capability,
            state: `${isResolverEnabled(props.plugin) ? t("plugins.enabled") : t("plugins.disabled")} · ${describeHosts(props.plugin.manifest.matches)}`,
            to: { name: "resolvers" },
          };
        case "theme":
          return { capability, state: isActiveTheme(props.plugin) ? t("plugins.in_use") : t("plugins.not_chosen"), to: { name: "themes" } };
      }
    });
  return (
    <ListSection title={t("mine.group.features")}>
      <DividedList each={rows()} key={(r) => r.capability} inset>
        {(row) => (
          <ListItem
            title={capabilityLabel(row().capability)}
            subtitle={row().state}
            leading={<IconTile icon={CAPABILITY_LOOKS[row().capability].icon} color={CAPABILITY_LOOKS[row().capability].color} />}
            chevron={row().to !== null}
            onPress={row().to ? () => nav.push(row().to as Route) : undefined}
          />
        )}
      </DividedList>
    </ListSection>
  );
}

function InstalledSection(props: { plugin: Plugin; feedback: ReturnType<typeof createFeedback> }) {
  const busy = signal(false);
  const sig = pageSignal();
  const id = () => props.plugin.manifest.id;
  const pending = () => subscriptionById(id())?.pendingVersion ?? null;

  const confirmUpdate = async (current: Plugin, next: Downloaded) => {
    const added = describeHosts(addedHosts(current.manifest, next.manifest));
    const ok = await confirm({
      title: t("plugins.update_confirm", { name: next.manifest.name, version: next.manifest.version }),
      description: t("plugins.update_new_hosts", { hosts: added, access: describeAccess(next.manifest) }),
      confirmLabel: t("plugins.update"),
    });
    if (!ok || sig.aborted) return;
    replaceSource(id(), next.source);
    props.feedback.show(t("plugins.updated", { version: next.manifest.version }));
  };

  const check = async () => {
    const sub = subscriptionById(id());
    if (busy() || !sub?.url) return;
    const current = props.plugin;
    busy.set(true);
    props.feedback.clear();
    try {
      const { kind, downloaded } = await checkUpdate({ ...sub, url: sub.url });
      if (sig.aborted) return;
      busy.set(false);
      const version = downloaded.manifest.version;
      if (kind === "latest") props.feedback.show(t("plugins.latest"));
      else if (kind === "auto") props.feedback.show(t("plugins.updated", { version }));
      else if (kind === "mismatch") props.feedback.show(t("plugins.mismatch", { id: downloaded.manifest.id }), "error");
      else await confirmUpdate(current, downloaded);
    } catch (e) {
      if (!sig.aborted) props.feedback.show(errorMessage(e), "error");
    } finally {
      if (!sig.aborted) busy.set(false);
    }
  };

  /** A pasted plugin: a clipboard script with the same plugin id updates it (another plugin's script is refused). */
  const pasteUpdate = async () => {
    if (busy()) return;
    props.feedback.clear();
    try {
      const text = await Clipboard.readText();
      if (sig.aborted) return;
      if (!isScript(text)) {
        props.feedback.show(t("plugins.clipboard_not_script"), "error");
        return;
      }
      if (checkScript(text).manifest.id !== id()) {
        props.feedback.show(t("plugins.clipboard_other", { name: props.plugin.manifest.name }), "error");
        return;
      }
      const result = await installScript(text);
      if (result && !sig.aborted) {
        props.feedback.show(t("plugins.updated", { version: pluginById(id())?.manifest.version ?? "" }));
      }
    } catch (e) {
      if (!sig.aborted) props.feedback.show(errorMessage(e), "error");
    }
  };

  const remove = async () => {
    const ok = await confirm({
      title: t("plugins.delete_confirm", { name: props.plugin.manifest.name }),
      description: t("plugins.delete_description"),
      confirmLabel: t("common.delete"),
      destructive: true,
    });
    if (!ok) return;
    uninstall(props.plugin);
    nav.pop();
  };

  return (
    <View class="gap-3">
      <If when={props.plugin.url}>
        {(url) => (
          <>
            <Card padded class="gap-1">
              <Text class="text-[13px] text-muted-foreground">{t("plugins.subscription_url")}</Text>
              <Text class="text-[15px] text-foreground line-clamp-3">{url()}</Text>
            </Card>
            <If when={pending()}>
              {(v) => <Text class="px-1 text-[13px] text-muted-foreground">{t("plugins.pending", { version: v() })}</Text>}
            </If>
          </>
        )}
      </If>
      {/* Management commands: stacked full width on touch, one leading row on desktop */}
      <ButtonRow align="start">
        <If
          when={props.plugin.url}
          else={<Button label={t("plugins.paste_update")} icon="paste" variant="secondary" size="lg" class={touchFill("self-stretch")} onPress={pasteUpdate} />}
        >
          <Button
            label={pending() !== null ? t("plugins.update_to", { version: pending() ?? "" }) : t("plugins.check_update")}
            busyLabel={t("plugins.checking")}
            accessibilityLabel={pending() !== null ? t("plugins.update_plugin") : t("plugins.check_update")}
            icon="refresh"
            variant="secondary"
            size="lg"
            busy={busy()}
            class={touchFill("self-stretch")}
            onPress={check}
          />
        </If>
        <Button label={t("plugins.delete")} icon="trash" variant="danger" size="lg" class={touchFill("self-stretch")} onPress={remove} />
      </ButtonRow>
    </View>
  );
}
