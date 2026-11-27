import { Plugins as PluginApi } from "ntv-native";
import { cleanup, Scroll, signal, Text, View } from "nsh";
import { ConfigForm } from "../components/ConfigForm";
import { errorMessage } from "../lib/error";
import { addedHosts, CAPABILITY_LABELS, describeAccess, describeHosts, type Downloaded } from "../lib/plugin-source";
import { nav } from "../nav";
import { isPrimary, setPrimaryCatalog } from "../store/catalog";
import { allInstances } from "../store/instances";
import { applyTheme } from "../lib/theme";
import { type Plugin, pluginById, provides } from "../store/plugins";
import { isConfigured, refOf, setSetting, settingsOf } from "../store/settings";
import { completeValues } from "../lib/config-fields";
import { checkUpdate, replaceSource, subscriptionByUrl } from "../store/subscriptions";
import { isActiveTheme, setActiveTheme } from "../store/theme";
import { uninstall } from "../store/uninstall";
import { Button, Card, confirm, Empty, Page } from "../ui";

export function PluginDetail(props: { id: string }) {
  const plugin = () => pluginById(props.id);
  return (
    <Page title={plugin()?.manifest.name ?? "插件"} onBack={() => nav.pop()}>
      <If when={plugin()} else={<Empty icon="alert" title="插件不存在" class="flex-1" />}>
        {(p) => <PluginBody plugin={p()} />}
      </If>
    </Page>
  );
}

/** The note on the result of an action. */
type Status = { ok: boolean; text: string };

function PluginBody(props: { plugin: Plugin }) {
  /** The current version, whose manifest and source change on an update and which stays the last one through the instant of a deletion. */
  const plugin = () => pluginById(props.plugin.manifest.id) ?? props.plugin;
  const manifest = () => plugin().manifest;
  return (
    <Scroll class="flex-1" scrollbar={false} keyboardDismissMode="on-drag">
      <View class="gap-6 p-4 pb-[env(safe-area-inset-bottom)]">
        <Card padded class="gap-2">
          <Text class="text-[22px] font-bold text-foreground">{manifest().name}</Text>
          <Text class="text-[13px] text-muted-foreground">{`版本 ${manifest().version} · ${plugin().url ? "订阅" : "内置"}`}</Text>
          <If when={manifest().description}>
            {(description) => <Text class="text-[15px] leading-[22px] text-foreground">{description()}</Text>}
          </If>
          <Text class="text-[13px] text-muted-foreground">{`提供：${manifest().provides.map((c) => CAPABILITY_LABELS[c]).join("、")}`}</Text>
          <Text class="text-[13px] text-muted-foreground">{`可访问：${describeHosts(manifest().hosts)}`}</Text>
        </Card>

        <If when={manifest().settings.length > 0}>
          <SettingsSection plugin={plugin()} />
        </If>
        <If when={provides(plugin(), "catalog")}>
          <CatalogSection plugin={plugin()} />
        </If>
        <If when={provides(plugin(), "source")}>
          <SourceSection plugin={plugin()} />
        </If>
        <If when={provides(plugin(), "resolver")}>
          <Text class="px-1 text-[13px] text-muted-foreground">{`能解析的地址：${describeHosts(manifest().matches)}`}</Text>
        </If>
        <If when={provides(plugin(), "theme")}>
          <ThemeSection plugin={plugin()} />
        </If>
        <If when={plugin().url}>{(url) => <SubscriptionSection plugin={plugin()} url={url()} />}</If>
      </View>
    </Scroll>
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
  const status = signal<Status | null>(null);
  let alive = true;
  cleanup(() => {
    alive = false;
  });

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
    try {
      const normalized = await PluginApi.validate(refOf(p));
      if (normalized) {
        const next = { ...settingsOf(p), ...normalized };
        write(p, next);
        if (alive) drafts.set(next);
      }
      if (alive) status.set({ ok: true, text: "已保存" });
    } catch (err) {
      if (alive) status.set({ ok: false, text: `连接失败：${errorMessage(err)}` });
    } finally {
      if (alive) busy.set(false);
    }
  };

  return (
    <View class="gap-4">
      <ConfigForm
        fields={props.plugin.manifest.settings}
        values={drafts()}
        disabled={busy()}
        onChange={(name, value) => {
          drafts.update((d) => ({ ...d, [name]: value }));
          status.set(null);
        }}
      />
      <Button
        label={busy() ? "正在保存" : "保存"}
        accessibilityLabel="保存"
        icon="check"
        size="lg"
        variant="secondary"
        busy={busy()}
        class="self-stretch"
        onPress={save}
      />
      <If when={status()}>{(s) => <StatusText status={s()} />}</If>
    </View>
  );
}

function CatalogSection(props: { plugin: Plugin }) {
  return (
    <If
      when={isPrimary(props.plugin)}
      else={
        <Button
          label="设为首页来源"
          size="lg"
          class="self-stretch"
          disabled={!isConfigured(props.plugin)}
          onPress={() => setPrimaryCatalog(props.plugin)}
        />
      }
    >
      <Text class="px-1 text-[15px] text-muted-foreground">首页正在使用这个来源</Text>
    </If>
  );
}

function SourceSection(props: { plugin: Plugin }) {
  const count = () => allInstances().filter((i) => i.plugin === props.plugin.manifest.id).length;
  return (
    <View class="gap-2">
      <Button
        label="添加播放源"
        icon="plus"
        size="lg"
        variant="secondary"
        class="self-stretch"
        disabled={!isConfigured(props.plugin)}
        onPress={() => nav.push({ name: "source-add", plugin: props.plugin.manifest.id })}
      />
      <Text class="px-1 text-[13px] text-muted-foreground">
        {count() > 0 ? `已添加 ${count()} 个播放源，在“我的 → 播放源”中管理` : "还没有用它添加播放源"}
      </Text>
    </View>
  );
}

function ThemeSection(props: { plugin: Plugin }) {
  const busy = signal(false);
  const status = signal<Status | null>(null);
  let alive = true;
  cleanup(() => {
    alive = false;
  });
  const use = async () => {
    if (busy()) return;
    busy.set(true);
    status.set(null);
    try {
      await applyTheme(props.plugin);
      setActiveTheme(props.plugin);
    } catch (e) {
      if (alive) status.set({ ok: false, text: `主题套用失败：${errorMessage(e)}` });
    } finally {
      if (alive) busy.set(false);
    }
  };
  return (
    <View class="gap-2">
      <If
        when={isActiveTheme(props.plugin)}
        else={
          <Button
            label={busy() ? "正在套用" : "使用这个主题"}
            accessibilityLabel="使用这个主题"
            icon="sparkles"
            size="lg"
            busy={busy()}
            class="self-stretch"
            disabled={!isConfigured(props.plugin)}
            onPress={use}
          />
        }
      >
        <Text class="px-1 text-[15px] text-muted-foreground">正在使用这个主题</Text>
        <Button label="恢复默认主题" variant="secondary" size="lg" class="self-stretch" onPress={() => setActiveTheme(null)} />
      </If>
      <If when={status()}>{(s) => <StatusText status={s()} />}</If>
    </View>
  );
}

function StatusText(props: { status: Status }) {
  return (
    <Text class="px-1 text-[15px]" classList={{ "text-success": props.status.ok, "text-destructive": !props.status.ok }}>
      {props.status.text}
    </Text>
  );
}

function SubscriptionSection(props: { plugin: Plugin; url: string }) {
  const busy = signal(false);
  const status = signal<Status | null>(null);
  let alive = true;
  cleanup(() => {
    alive = false;
  });
  const pending = () => subscriptionByUrl(props.url)?.pendingVersion ?? null;

  /** A version reaching new hosts: the new hosts are listed and replaced once the user confirms. */
  const confirmUpdate = async (current: Plugin, next: Downloaded) => {
    const added = describeHosts(addedHosts(current.manifest, next.manifest));
    const ok = await confirm({
      title: `更新「${next.manifest.name}」到版本 ${next.manifest.version}？`,
      description: `新版本需要访问新的域名：${added}\n\n${describeAccess(next.manifest)}`,
      confirmLabel: "更新",
    });
    if (!ok || !alive) return;
    replaceSource(props.url, next.source);
    status.set({ ok: true, text: `已更新到版本 ${next.manifest.version}` });
  };

  const check = async () => {
    const sub = subscriptionByUrl(props.url);
    if (busy() || !sub) return;
    const current = props.plugin;
    busy.set(true);
    status.set(null);
    try {
      const { kind, downloaded } = await checkUpdate(sub);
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
      <Card padded class="gap-1">
        <Text class="text-[13px] text-muted-foreground">订阅地址</Text>
        <Text class="text-[15px] text-foreground line-clamp-3">{props.url}</Text>
      </Card>
      <If when={pending()}>
        {(v) => <Text class="px-1 text-[13px] text-muted-foreground">{`有新版本 ${v()}：需要访问新的域名，确认后才会更新`}</Text>}
      </If>
      <Button
        label={busy() ? "正在检查" : pending() !== null ? `更新到版本 ${pending()}` : "检查更新"}
        accessibilityLabel={pending() !== null ? "更新插件" : "检查更新"}
        icon="refresh"
        variant="secondary"
        size="lg"
        busy={busy()}
        class="self-stretch"
        onPress={check}
      />
      <If when={status()}>{(s) => <StatusText status={s()} />}</If>
      <Button label="删除插件" icon="trash" variant="danger" size="lg" class="self-stretch" onPress={remove} />
    </View>
  );
}
