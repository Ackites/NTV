// Home source picker: built-in and subscribed catalog plugins with setup guard,
// pinned secondary NTV JS catalog management with priority reordering and channel browsing,
// plus Stremio catalog Home pinning, priority reordering, and quick navigation to Discover and Addons.
import { computed, View, type ViewStyle } from "nsh";
import { ChoiceMark } from "../components/ChoiceMark";
import { t, tn } from "../lib/i18n";
import { type Move, moved, moveLabel, movesAt } from "../lib/order";
import { discoverableStremioCatalogs } from "../lib/stremio-catalog";
import { formatStremioCatalogTitle } from "../lib/stremio-labels";
import { nav } from "../nav";
import {
  isPinnedCatalog,
  isPrimary,
  pinnedCatalogIds,
  pinnedCatalogs,
  reorderPinnedCatalogs,
  secondaryCatalogs,
  setPrimaryCatalog,
  togglePinnedCatalog,
} from "../store/catalog";
import { originText, type Plugin, pluginsProviding } from "../store/plugins";
import { isConfigured } from "../store/settings";
import { stremioAddons } from "../store/stremio";
import {
  type AvailableStremioCatalog,
  availableStremioCatalogs,
  pinnedStremioCatalogs,
  reorderPinnedStremioCatalogs,
  togglePinnedStremioCatalog,
} from "../store/stremio-catalogs";
import { Button, DividedList, HoldMenu, IconButton, IconTile, ListItem, ListSection, Page, PageBody, Separator, Toggle } from "../ui";

const FLIP_UP: ViewStyle = { transform: [{ rotate: "180deg" }] };

export function Catalogs() {
  /** Configured secondary NTV JS catalogs with pinned entries first in persisted priority order. */
  const orderedSecondary = computed<Plugin[]>(() => {
    const orderById = new Map(pinnedCatalogIds().map((id, idx) => [id, idx]));
    const available = secondaryCatalogs();
    const pinned: Plugin[] = [];
    const unpinned: Plugin[] = [];
    for (const plugin of available) {
      if (orderById.has(plugin.manifest.id)) pinned.push(plugin);
      else unpinned.push(plugin);
    }
    pinned.sort((a, b) => (orderById.get(a.manifest.id) ?? 0) - (orderById.get(b.manifest.id) ?? 0));
    return [...pinned, ...unpinned];
  });

  const activePinnedCatalogIds = computed(() => pinnedCatalogs().map((p) => p.manifest.id));

  const movePinnedCatalog = (id: string, dir: Move) => {
    const ids = activePinnedCatalogIds();
    const index = ids.indexOf(id);
    if (index < 0) return;
    reorderPinnedCatalogs(moved(ids, index, dir));
  };

  /** Available browsable Stremio catalogs with pinned entries first in persisted priority order. */
  const orderedStremio = computed<AvailableStremioCatalog[]>(() => {
    const orderByKey = new Map(pinnedStremioCatalogs().map((entry, idx) => [entry.key, idx]));
    const available = availableStremioCatalogs();
    const pinned: AvailableStremioCatalog[] = [];
    const unpinned: AvailableStremioCatalog[] = [];
    for (const item of available) {
      if (orderByKey.has(item.key)) pinned.push(item);
      else unpinned.push(item);
    }
    pinned.sort((a, b) => (orderByKey.get(a.key) ?? 0) - (orderByKey.get(b.key) ?? 0));
    return [...pinned, ...unpinned];
  });

  const pinnedKeys = computed(() => orderedStremio().filter((c) => c.pinned).map((c) => c.key));
  const hasDiscoverable = computed(() => discoverableStremioCatalogs().length > 0);
  const addonSubtitle = computed(() => {
    const count = stremioAddons().length;
    return count > 0 ? tn("stremio.addonCount", count) : undefined;
  });

  const movePinned = (key: string, dir: Move) => {
    const keys = pinnedKeys();
    const index = keys.indexOf(key);
    if (index < 0) return;
    reorderPinnedStremioCatalogs(moved(keys, index, dir));
  };

  return (
    <Page title={t("mine.catalogs")} onBack={() => nav.pop()}>
      <PageBody>
        <ListSection>
          <DividedList each={pluginsProviding("catalog")} key={(p) => p.manifest.id} inset>
            {(plugin) => (
              <ListItem
                title={plugin().manifest.name}
                subtitle={originText(plugin())}
                leading={<IconTile icon="film" color={isPrimary(plugin()) ? "blue" : "gray"} />}
                trailing={<ChoiceMark plugin={plugin()} chosen={isPrimary(plugin())} />}
                onPress={() =>
                  isConfigured(plugin()) ? setPrimaryCatalog(plugin()) : nav.push({ name: "plugin", id: plugin().manifest.id })
                }
                chevron={false}
              />
            )}
          </DividedList>
        </ListSection>
        <If when={orderedSecondary().length > 0}>
          <ListSection title={t("media.catalogs_pinned")}>
            <DividedList each={orderedSecondary()} key={(p) => p.manifest.id} inset>
              {(plugin) => {
                const pinned = () => isPinnedCatalog(plugin().manifest.id);
                const pinnedIdx = () => activePinnedCatalogIds().indexOf(plugin().manifest.id);
                const pinnedCount = () => activePinnedCatalogIds().length;
                const canMove = () => pinned() && pinnedCount() > 1;
                const canUp = () => pinnedIdx() > 0;
                const canDown = () => pinnedIdx() >= 0 && pinnedIdx() < pinnedCount() - 1;
                const openBrowse = () =>
                  nav.push({
                    name: "catalog-browse",
                    catalog: plugin().manifest.id,
                    title: plugin().manifest.name,
                  });
                return (
                  <HoldMenu
                    actions={
                      canMove()
                        ? movesAt(pinnedIdx(), pinnedCount()).map((m) => ({ id: m, label: moveLabel(m) }))
                        : []
                    }
                    onSelect={(m) => movePinnedCatalog(plugin().manifest.id, m as Move)}
                  >
                    <ListItem
                      title={plugin().manifest.name}
                      subtitle={originText(plugin())}
                      leading={<IconTile icon="film" color={pinned() ? "teal" : "gray"} />}
                      trailing={
                        <View class="flex-row items-center gap-1">
                          <If when={canMove()}>
                            <View style={FLIP_UP}>
                              <IconButton
                                icon="chevron-down"
                                size="sm"
                                variant="ghost"
                                tone={canUp() ? "foreground" : "muted"}
                                disabled={!canUp()}
                                label={t("common.label_value", { label: t("common.move.up"), value: plugin().manifest.name })}
                                onPress={() => movePinnedCatalog(plugin().manifest.id, "up")}
                              />
                            </View>
                            <IconButton
                              icon="chevron-down"
                              size="sm"
                              variant="ghost"
                              tone={canDown() ? "foreground" : "muted"}
                              disabled={!canDown()}
                              label={t("common.label_value", { label: t("common.move.down"), value: plugin().manifest.name })}
                              onPress={() => movePinnedCatalog(plugin().manifest.id, "down")}
                            />
                          </If>
                          <Button
                            label={t("media.browse_catalog")}
                            size="sm"
                            variant="ghost"
                            accessibilityLabel={t("common.label_value", {
                              label: t("media.browse_catalog"),
                              value: plugin().manifest.name,
                            })}
                            onPress={openBrowse}
                          />
                          <Toggle
                            checked={pinned()}
                            onChange={(checked) => togglePinnedCatalog(plugin().manifest.id, checked)}
                            label={t("common.enable_label", { name: plugin().manifest.name })}
                          />
                        </View>
                      }
                      chevron={false}
                    />
                  </HoldMenu>
                );
              }}
            </DividedList>
          </ListSection>
        </If>
        <If when={orderedStremio().length > 0}>
          <ListSection title={t("stremio.catalogsPinned")}>
            <DividedList each={orderedStremio()} key={(c) => c.key} inset>
              {(catalog) => {
                const pinnedIdx = () => pinnedKeys().indexOf(catalog().key);
                const pinnedCount = () => pinnedKeys().length;
                const canMove = () => catalog().pinned && pinnedCount() > 1;
                const canUp = () => pinnedIdx() > 0;
                const canDown = () => pinnedIdx() >= 0 && pinnedIdx() < pinnedCount() - 1;
                const displayTitle = () =>
                  formatStremioCatalogTitle(catalog(), orderedStremio(), { includeType: true });
                const subtitle = () => {
                  const addonName = catalog().addonName.trim();
                  if (!addonName) return undefined;
                  const lowerTitle = displayTitle().toLowerCase();
                  const lowerAddon = addonName.toLowerCase();
                  if (lowerTitle === lowerAddon || lowerTitle.endsWith(` · ${lowerAddon}`)) return undefined;
                  return addonName;
                };
                return (
                  <HoldMenu
                    actions={
                      canMove()
                        ? movesAt(pinnedIdx(), pinnedCount()).map((m) => ({ id: m, label: moveLabel(m) }))
                        : []
                    }
                    onSelect={(m) => movePinned(catalog().key, m as Move)}
                  >
                    <ListItem
                      title={displayTitle()}
                      subtitle={subtitle()}
                      leading={<IconTile icon="globe" color={catalog().enabled ? "purple" : "gray"} />}
                      trailing={
                        <View class="flex-row items-center gap-1">
                          <If when={canMove()}>
                            <View style={FLIP_UP}>
                              <IconButton
                                icon="chevron-down"
                                size="sm"
                                variant="ghost"
                                tone={canUp() ? "foreground" : "muted"}
                                disabled={!canUp()}
                                label={t("common.label_value", { label: t("stremio.moveUp"), value: displayTitle() })}
                                onPress={() => movePinned(catalog().key, "up")}
                              />
                            </View>
                            <IconButton
                              icon="chevron-down"
                              size="sm"
                              variant="ghost"
                              tone={canDown() ? "foreground" : "muted"}
                              disabled={!canDown()}
                              label={t("common.label_value", { label: t("stremio.moveDown"), value: displayTitle() })}
                              onPress={() => movePinned(catalog().key, "down")}
                            />
                          </If>
                          <Toggle
                            checked={catalog().enabled}
                            onChange={(checked) => togglePinnedStremioCatalog(catalog().key, checked)}
                            label={t("common.enable_label", { name: displayTitle() })}
                          />
                        </View>
                      }
                      onPress={() =>
                        nav.push({
                          name: "stremio-discover",
                          instanceId: catalog().instanceId,
                          type: catalog().type,
                          catalogId: catalog().catalogId,
                          title: displayTitle(),
                        })
                      }
                      chevron={false}
                    />
                  </HoldMenu>
                );
              }}
            </DividedList>
          </ListSection>
        </If>
        <ListSection title={t("stremio.catalogs")}>
          <If when={hasDiscoverable()}>
            <ListItem
              title={t("stremio.discover")}
              leading={<IconTile icon="grid" color="teal" />}
              onPress={() => nav.push({ name: "stremio-discover" })}
            />
            <Separator inset />
          </If>
          <ListItem
            title={t("stremio.addons")}
            subtitle={addonSubtitle()}
            leading={<IconTile icon="sparkles" color="indigo" />}
            onPress={() => nav.push({ name: "stremio-addons" })}
          />
        </ListSection>
      </PageBody>
    </Page>
  );
}
