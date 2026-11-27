// A plugin page: the description and the reachable hosts, the plugin level settings to fill in (a TMDB token, say, kept on this device only) and save (testing the connection along the way when the plugin has a validate);
import { Plugins as PluginApi } from "ntv-native";
import { cleanup, Scroll, signal, Text, View } from "nsh";
import { ConfigForm } from "../components/ConfigForm";
import { errorMessage } from "../lib/error";
import { addedHosts, CAPABILITY_LABELS, describeAccess, describeHosts, type Downloaded } from "../lib/plugin-source";
import { nav } from "../nav";
import { isPrimary } from "../store/catalog";
import { activeInstances, allInstances } from "../store/instances";
import { type Plugin, pluginById, provides } from "../store/plugins";
import { isResolverEnabled } from "../store/resolvers";
import { isConfigured, refOf, setSetting, settingsOf } from "../store/settings";
import { completeValues } from "../lib/config-fields";
import { checkUpdate, replaceSource, subscriptionByUrl } from "../store/subscriptions";
import { isActiveTheme } from "../store/theme";
import { uninstall } from "../store/uninstall";
import { Button, Card, confirm, Empty, IconTile, ListItem, ListSection, Page, Separator } from "../ui";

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
          <Text class="text-[13px] text-muted-foreground">{`可访问：${describeHosts(manifest().hosts)}`}</Text>
        </Card>

        <If when={manifest().settings.length > 0}>
          <SettingsSection plugin={plugin()} />
        </If>
        <FeatureSection plugin={plugin()} />
        <If when={provides(plugin(), "source")}>
          <Button
            label="添加播放源"
            icon="plus"
            size="lg"
            variant="secondary"
            class="self-stretch"
            disabled={!isConfigured(plugin())}
            onPress={() => nav.push({ name: "source-add", plugin: manifest().id })}
          />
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

/** Capabilities: one row per capability the plugin provides, saying whether it is in use, where a tap opens the matching page. */
function FeatureSection(props: { plugin: Plugin }) {
  const id = () => props.plugin.manifest.id;
  const instances = () => allInstances().filter((i) => i.plugin === id()).length;
  const enabledInstances = () => activeInstances().filter((i) => i.plugin.manifest.id === id()).length;
  const rows = () =>
    props.plugin.manifest.provides.map((capability) => {
      switch (capability) {
        case "catalog":
          return { capability, icon: "film", color: "blue", state: isPrimary(props.plugin) ? "首页来源" : "未选用", route: "catalogs" } as const;
        case "source":
          return {
            capability,
            icon: "server",
            color: "green",
            state: instances() === 0 ? "未添加播放源" : `${enabledInstances()} / ${instances()} 个播放源启用`,
            route: "sources",
          } as const;
        case "resolver":
          return {
            capability,
            icon: "bolt",
            color: "orange",
            state: `${isResolverEnabled(props.plugin) ? "已启用" : "已停用"} · ${describeHosts(props.plugin.manifest.matches)}`,
            route: "resolvers",
          } as const;
        case "theme":
          return { capability, icon: "sparkles", color: "purple", state: isActiveTheme(props.plugin) ? "使用中" : "未选用", route: "themes" } as const;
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
              leading={<IconTile icon={row().icon} color={row().color} />}
              onPress={() => nav.push({ name: row().route })}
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
