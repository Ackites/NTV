// A plugin page: the description and the reachable hosts, the plugin level settings to fill in (a TMDB token, say, kept on this device only) and save (testing the connection along the way when the plugin has a validate);
// a "功能" group listing each capability it provides and whether it is in use, where a tap opens the matching page in "我的" (home source, playback source, web resolving, theme);
// a QR code sign-in for credentials in the plugin settings (a @login qrcode setting) sits beside the settings (components/QrLogin) and the credentials it yields
// fill the form, which is then saved with the connection tested; credentials in instance settings are signed in on the add and edit playback source pages.
// The playback source row: without a source a tap adds this plugin's source (reading "需要配置" and untappable while the settings are incomplete) and with one a tap opens the source page to manage it;
// a plugin needing nothing filled in has its source created on install. A subscribed plugin also has its subscription URL, an update check (an update reaching new hosts needing confirmation) and deletion,
// while one added by pasting a script has no URL and offers "粘贴新版本" (reading the clipboard and updating only the same id) and deletion.
import { type Capability, Plugins as PluginApi } from "ntv-native";
import { Clipboard, cleanup, signal, Text, View } from "nsh";
import { CAPABILITY_LOOKS } from "../components/capabilities";
import { ConfigForm } from "../components/ConfigForm";
import { QrLoginPanel } from "../components/QrLogin";
import { errorMessage } from "../lib/error";
import { installScript } from "../lib/plugin-install";
import { addedHosts, CAPABILITY_LABELS, describeAccess, describeHosts, checkScript, type Downloaded, isScript } from "../lib/plugin-source";
import { nav, type Route } from "../nav";
import { isPrimary } from "../store/catalog";
import { activeInstances, allInstances } from "../store/instances";
import { ORIGIN_LABELS, type Plugin, pluginById } from "../store/plugins";
import { isResolverEnabled } from "../store/resolvers";
import { isConfigured, loginAt, needsLogin, refOf, setSetting, settingsOf } from "../store/settings";
import { completeValues } from "../lib/config-fields";
import { checkUpdate, replaceSource, subscriptionById } from "../store/subscriptions";
import { isActiveTheme } from "../store/theme";
import { uninstall } from "../store/uninstall";
import { Button, Card, Centered, confirm, Empty, IconTile, ListItem, ListSection, Page, PageBody, Separator } from "../ui";

export function PluginDetail(props: { id: string }) {
  const plugin = () => pluginById(props.id);
  return (
    <Page title={plugin()?.manifest.name ?? "插件"} onBack={() => nav.pop()}>
      <If when={plugin()} else={<Centered><Empty icon="alert" title="插件不存在" /></Centered>}>
        {(p) => <PluginBody plugin={p()} />}
      </If>
    </Page>
  );
}

/** How long (ms) the button reads "已保存" after a successful save. */
const SAVED_MS = 2000;

/** The note on the result of an action. */
type Status = { ok: boolean; text: string };

function PluginBody(props: { plugin: Plugin }) {
  /** The current version, whose manifest and source change on an update and which stays the last one through the instant of a deletion. */
  const plugin = () => pluginById(props.plugin.manifest.id) ?? props.plugin;
  const manifest = () => plugin().manifest;
  return (
    <PageBody keyboardDismiss>
      <Card padded class="gap-2">
        <Text class="text-[22px] font-bold text-foreground">{manifest().name}</Text>
        <Text class="text-[13px] text-muted-foreground">{`版本 ${manifest().version} · ${ORIGIN_LABELS[plugin().origin]}`}</Text>
        <If when={manifest().description}>
          {(description) => <Text class="text-[15px] leading-[22px] text-foreground">{description()}</Text>}
        </If>
        <Text class="text-[13px] text-muted-foreground">{`可访问：${describeHosts(manifest().hosts)}`}</Text>
      </Card>

      <If when={manifest().settings.length > 0}>
        <SettingsSection plugin={plugin()} />
      </If>
      <FeatureSection plugin={plugin()} />
      <If when={plugin().origin !== "builtin"}>
        <InstalledSection plugin={plugin()} />
      </If>
    </PageBody>
  );
}

/**
 * The plugin level settings: saved first and then tested by calling the plugin's top level validate (a plain save when it exports none), storing the tidied values validate hands back.
 * The instance settings (@field) are not here and are tested by source.validate when adding a playback source.
 */
function SettingsSection(props: { plugin: Plugin }) {
  /** The settings being typed, written only on save. */
  const drafts = signal<Record<string, string>>({ ...settingsOf(props.plugin) });
  const busy = signal(false);
  /** The reason for a failure (shown under the button); a successful save writes nothing here and the button briefly reads "已保存" (saved). */
  const status = signal<Status | null>(null);
  const saved = signal(false);
  /** The QR code sign-in panel is open. */
  const scanning = signal(false);
  let savedTimer: ReturnType<typeof setTimeout> | undefined;
  let alive = true;
  cleanup(() => {
    alive = false;
    clearTimeout(savedTimer);
  });
  const showSaved = () => {
    saved.set(true);
    clearTimeout(savedTimer);
    savedTimer = setTimeout(() => saved.set(false), SAVED_MS);
  };

  /** Writes the plugin level settings: switches and options always write their current value and empty text counts as a deletion. */
  const write = (p: Plugin, values: Record<string, string>) => {
    const complete = completeValues(p.manifest.settings, values);
    for (const field of p.manifest.settings) setSetting(p, field.name, complete[field.name] ?? "");
  };

  const save = async () => {
    if (busy()) return;
    const p = props.plugin;
    write(p, drafts());
    if (!isConfigured(p)) {
      status.set({ ok: false, text: "还有没填写的配置项" });
      return;
    }
    busy.set(true);
    status.set(null);
    saved.set(false);
    try {
      const normalized = await PluginApi.validate(refOf(p));
      if (normalized) {
        write(p, { ...settingsOf(p), ...normalized });
        // Only the items the plugin tidied are replaced, so switches and options the user changed during the save are not overwritten
        if (alive) drafts.update((d) => ({ ...d, ...normalized }));
      }
      if (alive) showSaved();
    } catch (err) {
      if (alive) status.set({ ok: false, text: `连接失败：${errorMessage(err)}` });
    } finally {
      if (alive) busy.set(false);
    }
  };

  /** A successful QR code sign-in: the settings the plugin hands back fill the form, which is then saved with the connection tested (as with filling them in by hand and saving). */
  const loggedIn = (settings: Record<string, string>) => {
    scanning.set(false);
    drafts.update((d) => ({ ...d, ...settings }));
    void save();
  };

  return (
    <View class="gap-4">
      <ConfigForm
        fields={props.plugin.manifest.settings}
        values={drafts()}
        readonly={busy()}
        onChange={(name, value) => {
          drafts.update((d) => ({ ...d, [name]: value }));
          status.set(null);
          saved.set(false);
        }}
      />
      <View class="flex-row gap-3">
        <If when={loginAt(props.plugin, "plugin")}>
          {/* Not dimmed while saving (dimming and back looks like a flicker), and a tap is ignored then: a successful QR sign-in saves next and must not run into a save in progress */}
          <Button label="扫码登录" icon="scan" size="lg" variant="secondary" class="flex-1" onPress={() => !busy() && scanning.set(true)} />
        </If>
        <Button
          label={saved() ? "已保存" : "保存"}
          busyLabel="正在保存"
          accessibilityLabel="保存"
          icon="check"
          size="lg"
          variant="secondary"
          busy={busy()}
          class="flex-1"
          onPress={save}
        />
      </View>
      <If when={status()}>{(s) => <StatusText status={s()} />}</If>
      <If when={loginAt(props.plugin, "plugin")}>
        <QrLoginPanel plugin={props.plugin} open={scanning()} onClose={() => scanning.set(false)} onDone={loggedIn} />
      </If>
    </View>
  );
}

/** Capabilities: one row per capability the plugin provides, saying whether it is in use, where a tap opens the matching page. */
function FeatureSection(props: { plugin: Plugin }) {
  const id = () => props.plugin.manifest.id;
  const instances = () => allInstances().filter((i) => i.plugin === id()).length;
  const enabledInstances = () => activeInstances().filter((i) => i.plugin.manifest.id === id()).length;
  /** One row per capability: its state and where a tap goes (null for untappable). */
  const rows = (): { capability: Capability; state: string; to: Route | null }[] =>
    props.plugin.manifest.provides.map((capability) => {
      switch (capability) {
        case "catalog":
          return { capability, state: isPrimary(props.plugin) ? "首页来源" : "未选用", to: { name: "catalogs" } };
        case "source":
          if (instances() > 0) {
            return { capability, state: `${enabledInstances()} / ${instances()} 个播放源启用`, to: { name: "sources" } };
          }
          return isConfigured(props.plugin)
            ? { capability, state: "未添加播放源", to: { name: "source-add", plugin: id() } }
            : { capability, state: needsLogin(props.plugin) ? "需要登录" : "需要配置", to: null };
        case "resolver":
          return {
            capability,
            state: `${isResolverEnabled(props.plugin) ? "已启用" : "已停用"} · ${describeHosts(props.plugin.manifest.matches)}`,
            to: { name: "resolvers" },
          };
        case "theme":
          return { capability, state: isActiveTheme(props.plugin) ? "使用中" : "未选用", to: { name: "themes" } };
      }
    });
  return (
    <ListSection title="功能">
      <Each of={rows()} key={(r) => r.capability}>
        {(row, index) => (
          <View>
            <If when={index() > 0}>
              <Separator inset />
            </If>
            <ListItem
              title={CAPABILITY_LABELS[row().capability]}
              subtitle={row().state}
              leading={<IconTile icon={CAPABILITY_LOOKS[row().capability].icon} color={CAPABILITY_LOOKS[row().capability].color} />}
              chevron={row().to !== null}
              onPress={row().to ? () => nav.push(row().to as Route) : undefined}
            />
          </View>
        )}
      </Each>
    </ListSection>
  );
}

function StatusText(props: { status: Status }) {
  return (
    <Text class="px-1 text-[15px]" classList={{ "text-success": props.status.ok, "text-destructive": !props.status.ok }}>
      {props.status.text}
    </Text>
  );
}

/** A third-party plugin: a subscribed one has its URL and an update check (reading "更新到版本 N" with an update waiting) and a pasted one "粘贴新版本", and both can be deleted. */
function InstalledSection(props: { plugin: Plugin }) {
  const busy = signal(false);
  const status = signal<Status | null>(null);
  let alive = true;
  cleanup(() => {
    alive = false;
  });
  const id = () => props.plugin.manifest.id;
  const pending = () => subscriptionById(id())?.pendingVersion ?? null;

  /** A version reaching new hosts: the new hosts are listed and replaced once the user confirms. */
  const confirmUpdate = async (current: Plugin, next: Downloaded) => {
    const added = describeHosts(addedHosts(current.manifest, next.manifest));
    const ok = await confirm({
      title: `更新「${next.manifest.name}」到版本 ${next.manifest.version}？`,
      description: `新版本需要访问新的域名：${added}\n\n${describeAccess(next.manifest)}`,
      confirmLabel: "更新",
    });
    if (!ok || !alive) return;
    replaceSource(id(), next.source);
    status.set({ ok: true, text: `已更新到版本 ${next.manifest.version}` });
  };

  const check = async () => {
    const sub = subscriptionById(id());
    const url = sub?.url;
    if (busy() || !sub || !url) return;
    const current = props.plugin;
    busy.set(true);
    status.set(null);
    try {
      const { kind, downloaded } = await checkUpdate({ ...sub, url });
      if (!alive) return;
      busy.set(false);
      const version = downloaded.manifest.version;
      if (kind === "latest") status.set({ ok: true, text: "已是最新版本" });
      else if (kind === "auto") status.set({ ok: true, text: `已更新到版本 ${version}` });
      else if (kind === "mismatch") status.set({ ok: false, text: `这个地址上现在是另一个插件（${downloaded.manifest.id}），没有更新` });
      else await confirmUpdate(current, downloaded);
    } catch (e) {
      if (alive) status.set({ ok: false, text: errorMessage(e) });
    } finally {
      if (alive) busy.set(false);
    }
  };

  /** A pasted plugin: a script of the same plugin (the same id) on the clipboard updates it. */
  const pasteUpdate = async () => {
    if (busy()) return;
    status.set(null);
    try {
      const text = await Clipboard.readText();
      if (!alive) return;
      if (!isScript(text)) {
        status.set({ ok: false, text: "剪贴板里不是插件脚本" });
        return;
      }
      // The plugin is identified first, since another plugin's script may not take this one's place (pasting here only updates)
      if (checkScript(text).manifest.id !== id()) {
        status.set({ ok: false, text: `剪贴板里不是「${props.plugin.manifest.name}」的脚本` });
        return;
      }
      const result = await installScript(text);
      if (result && alive) status.set({ ok: true, text: `已更新到版本 ${pluginById(id())?.manifest.version ?? ""}` });
    } catch (e) {
      if (alive) status.set({ ok: false, text: errorMessage(e) });
    }
  };

  const remove = async () => {
    const ok = await confirm({
      title: `删除「${props.plugin.manifest.name}」？`,
      description: "它的配置项、存储与用它添加的播放源会一并删除；正在用作首页来源或主题时改回默认。",
      confirmLabel: "删除",
      destructive: true,
    });
    if (!ok) return;
    uninstall(props.plugin);
    nav.pop();
  };

  return (
    <View class="gap-3">
      <If
        when={props.plugin.url}
        else={<Button label="粘贴新版本" icon="paste" variant="secondary" size="lg" class="self-stretch" onPress={pasteUpdate} />}
      >
        {(url) => (
          <>
            <Card padded class="gap-1">
              <Text class="text-[13px] text-muted-foreground">订阅地址</Text>
              <Text class="text-[15px] text-foreground line-clamp-3">{url()}</Text>
            </Card>
            <If when={pending()}>
              {(v) => <Text class="px-1 text-[13px] text-muted-foreground">{`有新版本 ${v()}：需要访问新的域名，确认后才会更新`}</Text>}
            </If>
            <Button
              label={pending() !== null ? `更新到版本 ${pending()}` : "检查更新"}
              busyLabel="正在检查"
              accessibilityLabel={pending() !== null ? "更新插件" : "检查更新"}
              icon="refresh"
              variant="secondary"
              size="lg"
              busy={busy()}
              class="self-stretch"
              onPress={check}
            />
          </>
        )}
      </If>
      <If when={status()}>{(s) => <StatusText status={s()} />}</If>
      <Button label="删除插件" icon="trash" variant="danger" size="lg" class="self-stretch" onPress={remove} />
    </View>
  );
}
