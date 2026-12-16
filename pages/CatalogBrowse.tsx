// Dedicated channel browser page for any installed NTV JS catalog plugin:
// loads its `home()` sections, renders `SectionBlock`s (wide hero + media, tile, and info rows)
// with per-section paginated list navigation (`media-list`) and media detail routing carrying `catalog`.
import { computed, effect, resource, Scroll, View } from "nsh";
import { SectionBlock } from "../components/sections/SectionBlock";
import { SectionsSkeleton } from "../components/sections/SectionsSkeleton";
import { errorMessage } from "../lib/error";
import { t, uiLanguage } from "../lib/i18n";
import { nav } from "../nav";
import { fetchHome } from "../store/catalog";
import { type Plugin, pluginById, pluginIdentity, provides } from "../store/plugins";
import { isConfigured, pluginKey } from "../store/settings";
import { Button, canPullToRefresh, Centered, createFeedback, Empty, Feedback, GAP, IconButton, Page, PAGE_END } from "../ui";

export interface CatalogBrowseProps {
  /** Installed NTV JS catalog plugin ID. */
  catalog: string;
  /** Optional header title override (falls back to plugin manifest name). */
  title?: string;
}

export function CatalogBrowse(props: CatalogBrowseProps) {
  const plugin = computed<Plugin | undefined>(() => {
    const found = pluginById(props.catalog);
    return found && provides(found, "catalog") ? found : undefined;
  });
  const configured = computed(() => {
    const p = plugin();
    return p ? isConfigured(p) : false;
  });
  const title = computed(() => props.title?.trim() || plugin()?.manifest.name || props.catalog);

  const requestKey = computed(
    () => {
      const p = plugin();
      if (!p || !isConfigured(p)) return null;
      return {
        plugin: p,
        sig: `${pluginIdentity(p)}|${pluginKey(p)}|${uiLanguage()}`,
      };
    },
    { equals: (a, b) => a?.sig === b?.sig },
  );

  const feedback = createFeedback();
  const reportFailure = (error: unknown) => feedback.show(t("common.load_failed"), "error", errorMessage(error));
  const sections = resource(requestKey, async (req, { signal, refetching }) => {
    const rows = await fetchHome(req.plugin, signal, { bypass: refetching });
    const hero = rows.find((row) => row.layout === "hero");
    const ordered = hero ? [hero, ...rows.filter((row) => row !== hero)] : rows;
    return {
      source: req.sig,
      rows: ordered.map((section) => ({
        section,
        wide: section === hero,
        // Keep the horizontal Scroll across responses, not across layout or list changes.
        key: JSON.stringify([section.id, section.layout, section.list, section === hero]),
      })),
      refreshed: refetching,
    };
  });
  // A resource retains its last result across errors. Only reuse it for the same source and language.
  const content = computed(() => sections()?.source === requestKey()?.sig ? sections() : undefined);
  const populated = () => !!content()?.rows.length;
  effect(() => {
    if (sections.state() === "errored" && populated()) reportFailure(sections.error());
  });
  const reload = () => {
    if (sections.loading()) return;
    feedback.clear();
    sections.refetch();
  };

  return (
    <Page
      title={title()}
      onBack={() => nav.pop()}
      actions={
        <If when={!canPullToRefresh() && populated()}>
          <IconButton icon="refresh" label={t("common.refresh")} variant="ghost" busy={sections.loading()} onPress={reload} />
        </If>
      }
    >
      <If
        when={plugin()}
        else={
          <Centered>
            <Empty icon="alert" title={t("plugins.missing")} />
          </Centered>
        }
      >
        {(p) => (
          <If
            when={configured()}
            else={
              <Centered>
                <Empty icon="gear" title={t("plugins.needs_setup")}>
                  <Button
                    label={t("mine.plugins")}
                    variant="secondary"
                    onPress={() => nav.push({ name: "plugin", id: p().manifest.id })}
                  />
                </Empty>
              </Centered>
            }
          >
            <If
              when={!sections.error() || populated()}
              else={
                <Centered>
                  <Empty icon="alert" title={t("common.load_failed")} description={errorMessage(sections.error())}>
                    <Button label={t("common.retry")} variant="secondary" busy={sections.loading()} onPress={reload} />
                  </Empty>
                </Centered>
              }
            >
              <If
                when={content()}
                else={
                  <Scroll class="flex-1" scrollbar={false}>
                    <View class={`pt-3 ${PAGE_END}`}>
                      <SectionsSkeleton hero />
                    </View>
                  </Scroll>
                }
              >
                {(loaded) => (
                  <If
                    when={loaded().rows.length > 0}
                    else={
                      <Centered>
                        <Empty icon="film" title={t("media.list_empty")}>
                          <Button label={t("common.retry")} variant="secondary" busy={sections.loading()} onPress={reload} />
                        </Empty>
                      </Centered>
                    }
                  >
                    <Scroll class="flex-1" scrollbar={false} onRefresh={canPullToRefresh() ? reload : undefined} refreshing={sections.loading()}>
                      <View class={`${GAP.section} pt-3 ${PAGE_END}`}>
                        <Each of={loaded().rows} key={(row) => row.key}>
                          {(row) => (
                            <SectionBlock
                              plugin={p()}
                              section={row().section}
                              wide={row().wide}
                              refreshList={loaded().refreshed}
                              onRefreshError={reportFailure}
                            />
                          )}
                        </Each>
                      </View>
                    </Scroll>
                  </If>
                )}
              </If>
            </If>
          </If>
        )}
      </If>
      <Feedback state={feedback} />
    </Page>
  );
}

export default CatalogBrowse;
