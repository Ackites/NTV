import { cleanup, Scroll, signal, Text, View } from "nsh";
import { errorMessage } from "../lib/error";
import { addedHosts, describeAccess, type Downloaded } from "../lib/extension-source";
import { nav } from "../nav";
import {
  envOf,
  type Extension,
  extensionById,
  fetchList,
  fetchLists,
  isPrimary,
  missingEnv,
  removeExtension,
  setEnv,
  setPrimaryExtension,
} from "../store/library";
import { checkUpdate, replaceSource, subscriptionByUrl } from "../store/subscriptions";
import { Button, Card, confirm, Empty, Field, Page, TextField } from "../ui";

export function ExtensionDetail(props: { id: string }) {
  const ext = () => extensionById(props.id);
  return (
    <Page title={ext()?.manifest.name ?? "扩展"} onBack={() => nav.pop()}>
      <If when={ext()} else={<Empty icon="alert" title="扩展不存在" class="flex-1" />}>
        {(e) => <ExtensionBody ext={e()} />}
      </If>
    </Page>
  );
}

/** The note on the result of an action. */
type Status = { ok: boolean; text: string };

function ExtensionBody(props: { ext: Extension }) {
  /** The current version, whose manifest and source change on an update and which stays the last one through the instant of a deletion. */
  const ext = () => extensionById(props.ext.manifest.id) ?? props.ext;
  const specs = () => ext().manifest.env;
  /** The settings being typed, written only on save. */
  const drafts = signal<Record<string, string>>({ ...envOf(props.ext) });
  const busy = signal(false);
  const status = signal<Status | null>(null);
  let alive = true;
  cleanup(() => {
    alive = false;
  });

  const save = async () => {
    if (busy()) return;
    const e = ext();
    for (const spec of specs()) setEnv(e, spec.name, drafts()[spec.name] ?? "");
    if (missingEnv(e).length > 0) {
      status.set({ ok: false, text: "还有没填写的配置项" });
      return;
    }
    busy.set(true);
    status.set(null);
    try {
      const lists = await fetchLists(e);
      if (lists[0]) await fetchList(e, lists[0].id, 1);
      if (alive) status.set({ ok: true, text: "连接成功" });
    } catch (err) {
      if (alive) status.set({ ok: false, text: `连接失败：${errorMessage(err)}` });
    } finally {
      if (alive) busy.set(false);
    }
  };

  return (
    <Scroll class="flex-1" scrollbar={false} keyboardDismissMode="on-drag">
      <View class="gap-6 p-4 pb-[env(safe-area-inset-bottom)]">
        <Card padded class="gap-2">
          <Text class="text-[22px] font-bold text-foreground">{ext().manifest.name}</Text>
          <Text class="text-[13px] text-muted-foreground">{`版本 ${ext().manifest.version} · ${ext().url ? "订阅" : "内置"}`}</Text>
          <If when={ext().manifest.description}>
            {(description) => <Text class="text-[15px] leading-[22px] text-foreground">{description()}</Text>}
          </If>
          <Text class="text-[13px] text-muted-foreground">{`可访问：${ext().manifest.hosts.join("、") || "不联网"}`}</Text>
        </Card>

        <If when={specs().length > 0}>
          <View class="gap-4">
            <Each of={specs()} key={(s) => s.name}>
              {(spec) => (
                <Field label={spec().label} hint="只保存在这台设备上">
                  <TextField
                    value={drafts()[spec().name] ?? ""}
                    onChange={(v) => {
                      drafts.update((d) => ({ ...d, [spec().name]: v }));
                      status.set(null);
                    }}
                    placeholder={spec().name}
                    accessibilityLabel={spec().label}
                    masked
                    autoCapitalize="none"
                    autoCorrect={false}
                    clearable
                    disabled={busy()}
                  />
                </Field>
              )}
            </Each>
            <Button
              label={busy() ? "正在测试连接" : "保存并测试连接"}
              accessibilityLabel="保存并测试连接"
              icon="check"
              size="lg"
              variant="secondary"
              busy={busy()}
              class="self-stretch"
              onPress={save}
            />
            <If when={status()}>{(s) => <StatusText status={s()} />}</If>
          </View>
        </If>

        <If
          when={isPrimary(ext())}
          else={
            <View class="gap-2">
              <Button
                label="设为首页来源"
                size="lg"
                class="self-stretch"
                disabled={missingEnv(ext()).length > 0}
                onPress={() => setPrimaryExtension(ext())}
              />
              <If when={missingEnv(ext()).length > 0}>
                <Text class="px-1 text-[13px] text-muted-foreground">填写并保存配置项后才能使用</Text>
              </If>
            </View>
          }
        >
          <Text class="px-1 text-[15px] text-muted-foreground">首页正在使用这个来源</Text>
        </If>

        <If when={ext().url}>{(url) => <SubscriptionSection ext={ext()} url={url()} />}</If>
      </View>
    </Scroll>
  );
}

function StatusText(props: { status: Status }) {
  return (
    <Text class="px-1 text-[15px]" classList={{ "text-success": props.status.ok, "text-destructive": !props.status.ok }}>
      {props.status.text}
    </Text>
  );
}

function SubscriptionSection(props: { ext: Extension; url: string }) {
  const busy = signal(false);
  const status = signal<Status | null>(null);
  let alive = true;
  cleanup(() => {
    alive = false;
  });
  const pending = () => subscriptionByUrl(props.url)?.pendingVersion ?? null;

  /** A version reaching new hosts: the new hosts are listed and replaced once the user confirms. */
  const confirmUpdate = async (current: Extension, next: Downloaded) => {
    const added = addedHosts(current.manifest, next.manifest).join("、");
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
    const current = props.ext;
    busy.set(true);
    status.set(null);
    try {
      const { kind, downloaded } = await checkUpdate(sub);
      if (!alive) return;
      busy.set(false);
      const version = downloaded.manifest.version;
      if (kind === "latest") status.set({ ok: true, text: "已是最新版本" });
      else if (kind === "auto") status.set({ ok: true, text: `已更新到版本 ${version}` });
      else if (kind === "mismatch") status.set({ ok: false, text: `这个地址上现在是另一个扩展（${downloaded.manifest.id}），没有更新` });
      else await confirmUpdate(current, downloaded);
    } catch (e) {
      if (alive) status.set({ ok: false, text: errorMessage(e) });
    } finally {
      if (alive) busy.set(false);
    }
  };

  const remove = async () => {
    const ok = await confirm({
      title: `删除「${props.ext.manifest.name}」？`,
      description: "它的配置项会一并删除；正在用作首页来源时改回豆瓣。",
      confirmLabel: "删除",
      destructive: true,
    });
    if (!ok) return;
    removeExtension(props.ext);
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
        accessibilityLabel={pending() !== null ? "更新扩展" : "检查更新"}
        icon="refresh"
        variant="secondary"
        size="lg"
        busy={busy()}
        class="self-stretch"
        onPress={check}
      />
      <If when={status()}>{(s) => <StatusText status={s()} />}</If>
      <Button label="删除扩展" icon="trash" variant="danger" size="lg" class="self-stretch" onPress={remove} />
    </View>
  );
}
