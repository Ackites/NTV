// Dedicated channel browser page for any installed NTV JS catalog plugin:
// loads its `home()` sections, renders `SectionBlock`s (wide hero + media, tile, and info rows)
// with per-section paginated list navigation (`media-list`) and media detail routing carrying `catalog`.
import { computed, resource, Scroll, signal, View } from "nsh";
import { SectionBlock } from "../components/sections/SectionBlock";
import { SectionsSkeleton } from "../components/sections/SectionsSkeleton";
import { errorMessage } from "../lib/error";
import { t, uiLanguage } from "../lib/i18n";
import { nav } from "../nav";
import { fetchHome } from "../store/catalog";
import { type Plugin, pluginById, pluginIdentity, provides } from "../store/plugins";
import { isConfigured, pluginKey } from "../store/settings";
import { Button, Centered, Empty, IconButton, Page, PAGE_END } from "../ui";

export interface CatalogBrowseProps {
  /** Installed NTV JS catalog plugin ID. */
  catalog: string;
  /** Optional header title override (falls back to plugin manifest name). */
  title?: string;
}

export function CatalogBrowse(props: CatalogBrowseProps) {
  const refreshSeq = signal(0);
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
      const seq = refreshSeq();
      return {
        plugin: p,
        bypass: seq > 0,
        sig: `${pluginIdentity(p)}|${pluginKey(p)}|${uiLanguage()}|${seq}`,
      };
    },
    { equals: (a, b) => a?.sig === b?.sig },
  );

  const sections = resource(requestKey, (req, { signal: abort }) =>
    fetchHome(req.plugin, abort, req.bypass ? { bypass: true } : undefined),
  );

  const reload = () => refreshSeq.update((n) => n + 1);

  const hero = computed(() => (sections() ?? []).find((s) => s.layout === "hero"));
  const rest = computed(() => {
    const h = hero();
    return (sections() ?? []).filter((s) => s.id !== h?.id);
  });

  return (
    <Page
      title={title()}
      onBack={() => nav.pop()}
      actions={
        <If when={configured()}>
          <IconButton icon="refresh" label={t("common.refresh")} variant="glass" onPress={reload} />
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
              when={!sections.error()}
              else={
                <Centered>
                  <Empty icon="alert" title={t("common.load_failed")} description={errorMessage(sections.error())}>
                    <Button label={t("common.retry")} icon="refresh" variant="secondary" onPress={reload} />
                  </Empty>
                </Centered>
              }
            >
              <If
                when={sections()}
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
                    when={loaded().length > 0}
                    else={
                      <Centered>
                        <Empty icon="film" title={t("media.list_empty")} />
                      </Centered>
                    }
                  >
                    <Scroll class="flex-1" scrollbar={false}>
                      <View class={`gap-7 pt-3 ${PAGE_END}`}>
                        <If when={hero()}>
                          {(section) => <SectionBlock plugin={p()} section={section()} wide />}
                        </If>
                        <Each of={rest()} key={(s) => s.id}>
                          {(section) => <SectionBlock plugin={p()} section={section()} />}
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
    </Page>
  );
}

export default CatalogBrowse;
