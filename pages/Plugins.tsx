// Plugins: built-in and subscribed plugins filtered by capability, followed by subscribed plugin repositories.
import { computed, signal } from "nsh";
import type { Capability } from "ntv-native";
import { CapabilityFilter, CapabilityTile, capabilityNames } from "../components/capabilities";
import { t, tn } from "../lib/i18n";
import { nav } from "../nav";
import { isPrimary } from "../store/catalog";
import { allIndexes } from "../store/indexes";
import { activeInstances } from "../store/instances";
import { allPlugins, originText, type Plugin, provides } from "../store/plugins";
import { isResolverEnabled } from "../store/resolvers";
import { isConfigured } from "../store/settings";
import { stremioAddons } from "../store/stremio";
import { subscriptionById } from "../store/subscriptions";
import { isActiveTheme } from "../store/theme";
import { Badge, DividedList, IconButton, IconTile, ListItem, ListSection, Page, PageBody } from "../ui";

export function Plugins() {
  const filter = signal<Capability | null>(null);
  const present = computed(() => allPlugins().flatMap((p) => p.manifest.provides));
  const shown = computed(() => {
    const f = filter();
    return f ? allPlugins().filter((p) => provides(p, f)) : allPlugins();
  });
  /** Pre-indexed active instance counts per plugin id for O(1) per-row lookups. */
  const instanceCounts = computed(() => {
    const counts = new Map<string, number>();
    for (const i of activeInstances()) {
      const id = i.plugin.manifest.id;
      counts.set(id, (counts.get(id) ?? 0) + 1);
    }
    return counts;
  });
  const countOf = (id: string) => instanceCounts().get(id) ?? 0;
  const stremioSubtitle = computed(() => {
    const count = stremioAddons().length;
    return count > 0 ? tn("stremio.addonCount", count) : t("common.none");
  });

  return (
    <Page
      title={t("mine.plugins")}
      onBack={() => nav.pop()}
      actions={<IconButton icon="plus" variant="toolbar" label={t("plugins.add")} onPress={() => nav.push({ name: "plugin-add" })} />}
    >
      <PageBody>
        <CapabilityFilter present={present()} value={filter()} onChange={(c) => filter.set(c)} />
        <ListSection title={tn("plugins.count", shown().length)}>
          <DividedList each={shown()} key={(p) => p.manifest.id} inset>
            {(plugin) => (
              <ListItem
                title={plugin().manifest.name}
                subtitle={describe(plugin(), countOf(plugin().manifest.id))}
                leading={<CapabilityTile provides={plugin().manifest.provides} active={inUse(plugin(), countOf(plugin().manifest.id))} />}
                trailing={<PluginBadge plugin={plugin()} activeCount={countOf(plugin().manifest.id)} />}
                onPress={() => nav.push({ name: "plugin", id: plugin().manifest.id })}
              />
            )}
          </DividedList>
        </ListSection>
        <If when={allIndexes().length > 0}>
          <ListSection title={t("plugins.indexes")}>
            <DividedList each={allIndexes()} key={(i) => i.url} inset>
              {(index) => (
                <ListItem
                  title={index().name}
                  subtitle={index().url}
                  leading={<IconTile icon="grid" color="indigo" />}
                  onPress={() => nav.push({ name: "plugin-index", url: index().url })}
                />
              )}
            </DividedList>
          </ListSection>
        </If>
        <ListSection>
          <ListItem
            title={t("stremio.addons")}
            subtitle={stremioSubtitle()}
            leading={<IconTile icon="tv" color="pink" />}
            onPress={() => nav.push({ name: "stremio-addons" })}
          />
        </ListSection>
      </PageBody>
    </Page>
  );
}

function describe(plugin: Plugin, sourceCount: number): string {
  const parts = [capabilityNames(plugin.manifest.provides), originText(plugin)];
  if (provides(plugin, "source") && sourceCount > 0) parts.push(tn("plugins.source_count", sourceCount));
  return parts.join(" · ");
}

const inUse = (plugin: Plugin, sourceCount: number) =>
  (provides(plugin, "catalog") && isPrimary(plugin)) ||
  isActiveTheme(plugin) ||
  (provides(plugin, "source") && sourceCount > 0) ||
  (provides(plugin, "resolver") && isResolverEnabled(plugin) && isConfigured(plugin));

function PluginBadge(props: { plugin: Plugin; activeCount: number }) {
  const pending = () => (props.plugin.url ? (subscriptionById(props.plugin.manifest.id)?.pendingVersion ?? null) : null);
  return (
    <If
      when={inUse(props.plugin, props.activeCount)}
      else={
        <If when={!isConfigured(props.plugin)} else={<If when={pending() !== null}><Badge label={t("plugins.update_available")} /></If>}>
          <Badge label={t("plugins.needs_setup")} variant="warning" />
        </If>
      }
    >
      <Badge label={t("plugins.in_use")} variant="highlight" />
    </If>
  );
}
