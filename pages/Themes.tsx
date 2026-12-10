// Theme picker: default theme plus installed theme plugins, applying before persisting.
import { signal, Text } from "nsh";
import { ChoiceMark } from "../components/ChoiceMark";
import { errorMessage } from "../lib/error";
import { t } from "../lib/i18n";
import { applyTheme } from "../lib/theme";
import { nav } from "../nav";
import { originText, type Plugin, pluginsProviding } from "../store/plugins";
import { isConfigured } from "../store/settings";
import { activeTheme, setActiveTheme } from "../store/theme";
import { DividedList, IconTile, ListItem, ListSection, Page, PageBody, pageSignal, Spinner } from "../ui";

export function Themes() {
  const busy = signal<string | null>(null);
  const error = signal<string | null>(null);
  const sig = pageSignal();
  const current = () => activeTheme()?.manifest.id ?? null;

  const choose = async (plugin: Plugin | null) => {
    if (busy()) return;
    if (plugin && !isConfigured(plugin)) return nav.push({ name: "plugin", id: plugin.manifest.id });
    error.set(null);
    if (!plugin) return setActiveTheme(null);
    busy.set(plugin.manifest.id);
    try {
      await applyTheme(plugin);
      setActiveTheme(plugin);
    } catch (e) {
      if (!sig.aborted) error.set(t("themes.apply_failed", { reason: errorMessage(e) }));
    } finally {
      if (!sig.aborted) busy.set(null);
    }
  };

  const choices = (): (Plugin | null)[] => [null, ...pluginsProviding("theme")];

  return (
    <Page title={t("mine.themes")} onBack={() => nav.pop()}>
      <PageBody class="gap-3">
        <ListSection>
          <DividedList each={choices()} key={(p) => p?.manifest.id ?? ""} inset>
            {(plugin) => {
              const id = () => plugin()?.manifest.id ?? null;
              const selected = () => current() === id();
              return (
                <ListItem
                  title={plugin()?.manifest.name ?? t("mine.theme.default")}
                  subtitle={plugin() ? originText(plugin()!) : t("plugins.origin.builtin")}
                  leading={<IconTile icon="sparkles" color={selected() ? "purple" : "gray"} />}
                  trailing={
                    <If when={id() !== null && busy() === id()} else={<ChoiceMark plugin={plugin()} chosen={selected()} />}>
                      <Spinner size="sm" />
                    </If>
                  }
                  onPress={() => choose(plugin())}
                  chevron={false}
                />
              );
            }}
          </DividedList>
        </ListSection>
        <If when={error()}>{(text) => <Text class="px-1 text-[15px] text-destructive">{text()}</Text>}</If>
      </PageBody>
    </Page>
  );
}
