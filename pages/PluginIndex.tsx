// A plugin repository: opening it downloads the index again and lists its plugins (name, capabilities, description) with a capability filter at the top;
// a subscribed one reads "已安装" while the others can be added one by one (with the same confirmation as the "添加插件" page, the manifest being the last word). The repository itself can be deleted (without affecting installed plugins).
import type { Capability } from "ntv-native";
import { cleanup, resource, signal, Text, View } from "nsh";
import { CapabilityFilter, CapabilityTile, capabilityNames } from "../components/capabilities";
import { errorMessage } from "../lib/error";
import { type IndexEntry, parseIndex } from "../lib/plugin-index";
import { installPlugin } from "../lib/plugin-install";
import { downloadPlugin, downloadText } from "../lib/plugin-source";
import { nav } from "../nav";
import { indexByUrl, removeIndex, saveIndex } from "../store/indexes";
import { subscriptionByUrl } from "../store/subscriptions";
import { Badge, Button, Card, confirm, Empty, ListItem, ListSection, ListSkeleton, Page, PageBody, Separator } from "../ui";
import { t, tn } from "../lib/i18n";

export function PluginIndexPage(props: { url: string }) {
  const index = resource(
    () => props.url,
    async (url) => {
      const parsed = parseIndex(await downloadText(url), url);
      if (!parsed) throw new Error(t("plugins.index.not_index"));
      saveIndex(url, parsed.name);
      return parsed;
    },
  );
  const title = () => index()?.name ?? indexByUrl(props.url)?.name ?? t("plugins.index.title");
  /** The capability filtered by; null for all. */
  const filter = signal<Capability | null>(null);
  const shown = (entries: readonly IndexEntry[]) => {
    const f = filter();
    return f ? entries.filter((e) => e.provides.includes(f)) : [...entries];
  };
  const remove = async () => {
    const ok = await confirm({
      title: t("plugins.index.delete_confirm", { name: title() }),
      description: t("plugins.index.delete_description"),
      confirmLabel: t("common.delete"),
      destructive: true,
    });
    if (!ok) return;
    removeIndex(props.url);
    nav.pop();
  };

  return (
    <Page title={title()} onBack={() => nav.pop()}>
      <PageBody>
        <If
          when={!index.error()}
          else={
            <Empty icon="alert" title={t("plugins.index.load_failed")} description={errorMessage(index.error())}>
              <Button label={t("common.retry")} icon="refresh" variant="secondary" onPress={() => index.refetch()} />
            </Empty>
          }
        >
          {/* The repository's plugin list is a grouped list, so its first load shows that list's own shape (rows with a logo and two lines) rather than a spinner */}
          <If when={index()} else={<ListSkeleton rows={4} leading title />}>
            {(i) => (
              <View class="gap-6">
                <If when={i().description}>
                  {(d) => <Text class="px-1 text-[15px] leading-[22px] text-foreground">{d()}</Text>}
                </If>
                <If when={i().entries.length > 0} else={<Empty icon="grid" title={t("plugins.index.empty")} />}>
                  <CapabilityFilter present={i().entries.flatMap((e) => e.provides)} value={filter()} onChange={(c) => filter.set(c)} />
                  <ListSection title={tn("plugins.count", shown(i().entries).length)}>
                    <Each of={shown(i().entries)} key={(e) => e.url}>
                      {(entry, n) => (
                        <View>
                          <If when={n() > 0}>
                            <Separator inset />
                          </If>
                          <EntryRow entry={entry()} />
                        </View>
                      )}
                    </Each>
                  </ListSection>
                </If>
              </View>
            )}
          </If>
        </If>
        <Card padded class="gap-1">
          <Text class="text-[13px] text-muted-foreground">{t("plugins.index.url")}</Text>
          <Text class="text-[15px] text-foreground line-clamp-3">{props.url}</Text>
        </Card>
        <Button label={t("plugins.index.delete")} icon="trash" variant="danger" size="lg" class="self-stretch" onPress={remove} />
      </PageBody>
    </Page>
  );
}

/** One plugin: a subscribed one reads "已安装" (a tap opening its page) and the others carry "添加" at the right. */
function EntryRow(props: { entry: IndexEntry }) {
  const busy = signal(false);
  const error = signal<string | null>(null);
  let alive = true;
  cleanup(() => {
    alive = false;
  });
  const installed = () => !!subscriptionByUrl(props.entry.url);
  const add = async () => {
    if (busy()) return;
    busy.set(true);
    error.set(null);
    try {
      const downloaded = await downloadPlugin(props.entry.url);
      if (!alive) return;
      busy.set(false);
      await installPlugin(downloaded);
    } catch (e) {
      if (alive) error.set(errorMessage(e));
    } finally {
      if (alive) busy.set(false);
    }
  };
  return (
    <View>
      <ListItem
        title={props.entry.name}
        subtitle={error() ?? [capabilityNames(props.entry.provides), props.entry.description].filter(Boolean).join(" · ")}
        leading={<CapabilityTile provides={props.entry.provides} active={installed()} />}
        trailing={
          <If
            when={installed()}
            else={
              <Button
                label={t("common.add")}
                busyLabel={t("plugins.downloading")}
                accessibilityLabel={t("common.add_label", { name: props.entry.name })}
                size="sm"
                variant="secondary"
                busy={busy()}
                onPress={add}
              />
            }
          >
            <Badge label={t("plugins.installed")} />
          </If>
        }
      />
    </View>
  );
}
