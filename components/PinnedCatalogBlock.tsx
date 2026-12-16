// Home block for a pinned secondary NTV JS catalog plugin: lazily fetches its `home()` sections,
// renders a catalog header with direct Browse navigation to `catalog-browse`, and delegates each
// section to `SectionBlock` with inline loading, error/retry, and empty states.
import { computed, effect, resource, untracked, View } from "nsh";
import { t, uiLanguage } from "../lib/i18n";
import { nav } from "../nav";
import { fetchHome } from "../store/catalog";
import { type Plugin, pluginById, pluginIdentity, provides } from "../store/plugins";
import { isConfigured, pluginKey } from "../store/settings";
import { Button, Empty, FORM, gutterMx, gutterX, isTv, PosterSkeleton, SectionHeader } from "../ui";
import { posterTileClass } from "./MediaRow";
import { SectionBlock } from "./sections/SectionBlock";

const POSTER_SKELETONS = [0, 1, 2, 3] as const;

export interface PinnedCatalogBlockProps {
  /** Pinned NTV JS catalog plugin descriptor or plugin ID. */
  catalog: Plugin | string;
  /** Optional callback fired once the initial `home()` fetch settles (success or error). */
  onSettled?: () => void;
}

export function PinnedCatalogBlock(props: PinnedCatalogBlockProps) {
  const plugin = computed<Plugin | undefined>(() => {
    const raw = props.catalog;
    const resolved = typeof raw === "string" ? pluginById(raw) : raw;
    return resolved && provides(resolved, "catalog") && isConfigured(resolved) ? resolved : undefined;
  });

  const requestKey = computed(
    () => {
      const p = plugin();
      if (!p) return null;
      return {
        plugin: p,
        sig: `${pluginIdentity(p)}|${pluginKey(p)}|${uiLanguage()}`,
      };
    },
    { equals: (a, b) => a?.sig === b?.sig },
  );

  const sections = resource(requestKey, (req, { signal }) => fetchHome(req.plugin, signal));

  effect(() => {
    if (sections() || sections.error()) untracked(() => props.onSettled?.());
  });

  const openBrowse = (p: Plugin) => {
    nav.push({ name: "catalog-browse", catalog: p.manifest.id, title: p.manifest.name });
  };

  const tileClass = posterTileClass();
  return (
    <If when={plugin()}>
      {(p) => (
        <View class="gap-4">
          <If when={FORM !== "desktop" && !isTv()}>
            <View class={`h-px bg-border ${gutterMx()}`} />
          </If>
          <SectionHeader
            title={p().manifest.name}
            action={t("media.browse_catalog")}
            onAction={() => openBrowse(p())}
          />
          <If
            when={!sections.error()}
            else={
              <View class={gutterX()}>
                <Empty mini icon="alert" title={t("common.load_failed")}>
                  <Button label={t("common.retry")} size="sm" variant="secondary" onPress={() => sections.refetch()} />
                </Empty>
              </View>
            }
          >
            <If
              when={sections()}
              else={
                <View
                  class={`flex-row gap-3 overflow-hidden ${gutterX()}`}
                  accessibilityElementsHidden
                  style={{ pointerEvents: "none" }}
                >
                  <Each of={POSTER_SKELETONS}>{() => <PosterSkeleton class={tileClass} />}</Each>
                </View>
              }
            >
              {(loaded) => (
                <If
                  when={loaded().length > 0}
                  else={
                    <View class={gutterX()}>
                      <Empty mini icon="film" title={t("stremio.noItems")} />
                    </View>
                  }
                >
                  <View class="gap-6">
                    <Each of={loaded()} key={(s) => s.id}>
                      {(section) => <SectionBlock plugin={p()} section={section()} />}
                    </Each>
                  </View>
                </If>
              )}
            </If>
          </If>
        </View>
      )}
    </If>
  );
}
