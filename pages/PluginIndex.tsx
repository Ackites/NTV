// Plugin repository: fetches an index URL, filters entries by capability, installs plugins or removes the repository.
import { resource, signal, Text, View } from "nsh";
import type { Capability } from "ntv-native";
import { CapabilityFilter, CapabilityTile, capabilityNames } from "../components/capabilities";
import { errorMessage } from "../lib/error";
import { t, tn } from "../lib/i18n";
import { type IndexEntry, parseIndex } from "../lib/plugin-index";
import { installPlugin } from "../lib/plugin-install";
import { downloadPlugin, downloadText } from "../lib/plugin-source";
import { nav } from "../nav";
import { indexByUrl, removeIndex, saveIndex } from "../store/indexes";
import { subscriptionByUrl } from "../store/subscriptions";
import { Badge, Button, ButtonRow, Card, confirm, DividedList, Empty, ListItem, ListSection, ListSkeleton, Page, PageBody, pageSignal, touchFill } from "../ui";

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
  const filter = signal<Capability | null>(null);
  const shown = (entries: readonly IndexEntry[]) => {
    const f = filter();
    return f ? entries.filter((e) => e.provides.includes(f)) : entries;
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
          <If when={index()} else={<ListSkeleton rows={4} leading title />}>
            {(i) => (
              <View class="gap-6">
                <If when={i().description}>
                  {(d) => <Text class="px-1 text-[15px] leading-[22px] text-foreground">{d()}</Text>}
                </If>
                <If when={i().entries.length > 0} else={<Empty icon="grid" title={t("plugins.index.empty")} />}>
                  <CapabilityFilter present={i().entries.flatMap((e) => e.provides)} value={filter()} onChange={(c) => filter.set(c)} />
                  <ListSection title={tn("plugins.count", shown(i().entries).length)}>
                    <DividedList each={shown(i().entries)} key={(e) => e.url} inset>
                      {(entry) => <EntryRow entry={entry()} />}
                    </DividedList>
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
        <ButtonRow align="start">
          <Button label={t("plugins.index.delete")} icon="trash" variant="danger" size="lg" class={touchFill("self-stretch")} onPress={remove} />
        </ButtonRow>
      </PageBody>
    </Page>
  );
}

function EntryRow(props: { entry: IndexEntry }) {
  const busy = signal(false);
  const error = signal<string | null>(null);
  const sig = pageSignal();
  const installed = () => !!subscriptionByUrl(props.entry.url);
  const add = async () => {
    if (busy()) return;
    busy.set(true);
    error.set(null);
    try {
      const downloaded = await downloadPlugin(props.entry.url);
      if (sig.aborted) return;
      busy.set(false);
      await installPlugin(downloaded);
    } catch (e) {
      if (!sig.aborted) error.set(errorMessage(e));
    } finally {
      if (!sig.aborted) busy.set(false);
    }
  };
  return (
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
  );
}
