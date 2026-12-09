// Plugins: the built-in and subscribed ones with one row per plugin (a plugin offering several capabilities still appears once, its subtitle listing them);
// a capability filter at the top (all, media library, playback source, web resolving, theme) shows a multi-capability plugin under each of its capabilities.
// The icon tile takes the icon of a single capability and the generic one for several, colored while in use and grey otherwise.
// Badges at the right mark what is in use, what needs configuring and what has an update waiting. The added plugin repositories follow below (a tap browses and installs) and the "＋" at the right of the title adds a plugin (a URL, a repository or a pasted script).
// Which home source and theme are chosen and the enablement and order of the playback sources and web resolvers live on their own pages in "我的".
import type { Capability } from "ntv-native";
import { computed, signal, View } from "nsh";
import { CapabilityFilter, CapabilityTile, capabilityNames } from "../components/capabilities";
import { nav } from "../nav";
import { isPrimary } from "../store/catalog";
import { allIndexes } from "../store/indexes";
import { activeInstances } from "../store/instances";
import { allPlugins, originText, type Plugin, provides } from "../store/plugins";
import { isResolverEnabled } from "../store/resolvers";
import { isConfigured } from "../store/settings";
import { subscriptionById } from "../store/subscriptions";
import { isActiveTheme } from "../store/theme";
import { Badge, IconButton, IconTile, ListItem, ListSection, Page, PageBody, Separator } from "../ui";
import { t, tn } from "../lib/i18n";

export function Plugins() {
  /** The capability filtered by; null for all. */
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
  return (
    <Page
      title={t("mine.plugins")}
      onBack={() => nav.pop()}
      actions={<IconButton icon="plus" variant="glass" label={t("plugins.add")} onPress={() => nav.push({ name: "plugin-add" })} />}
    >
      <PageBody>
        <CapabilityFilter
          present={present()}
          value={filter()}
          onChange={(c) => filter.set(c)}
        />
        <ListSection title={tn("plugins.count", shown().length)}>
          <Each of={shown()} key={(p) => p.manifest.id}>
            {(plugin, index) => (
              <View>
                <If when={index() > 0}>
                  <Separator inset />
                </If>
                <ListItem
                  title={plugin().manifest.name}
                  subtitle={describe(plugin(), countOf(plugin().manifest.id))}
                  leading={<CapabilityTile provides={plugin().manifest.provides} active={inUse(plugin(), countOf(plugin().manifest.id))} />}
                  trailing={<PluginBadge plugin={plugin()} activeCount={countOf(plugin().manifest.id)} />}
                  onPress={() => nav.push({ name: "plugin", id: plugin().manifest.id })}
                />
              </View>
            )}
          </Each>
        </ListSection>
        <If when={allIndexes().length > 0}>
          <ListSection title={t("plugins.indexes")}>
            <Each of={allIndexes()} key={(i) => i.url}>
              {(index, n) => (
                <View>
                  <If when={n() > 0}>
                    <Separator inset />
                  </If>
                  <ListItem
                    title={index().name}
                    subtitle={index().url}
                    leading={<IconTile icon="grid" color="indigo" />}
                    onPress={() => nav.push({ name: "plugin-index", url: index().url })}
                  />
                </View>
              )}
            </Each>
          </ListSection>
        </If>
      </PageBody>
    </Page>
  );
}

/** The subtitle: the capabilities · the origin ("内置" or a subscribed version) · the number of playback sources. */
function describe(plugin: Plugin, sourceCount: number): string {
  const parts = [capabilityNames(plugin.manifest.provides), originText(plugin)];
  if (provides(plugin, "source") && sourceCount > 0) parts.push(tn("plugins.source_count", sourceCount));
  return parts.join(" · ");
}

/** In use: the home source, the current theme, a plugin with enabled playback sources or an enabled web resolver. */
const inUse = (plugin: Plugin, sourceCount: number) =>
  (provides(plugin, "catalog") && isPrimary(plugin)) ||
  isActiveTheme(plugin) ||
  (provides(plugin, "source") && sourceCount > 0) ||
  (provides(plugin, "resolver") && isResolverEnabled(plugin) && isConfigured(plugin));

/** The state badge: in use > needs configuring > has an update waiting. */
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
