// Themes: the app's default theme and the plugins providing one, with the current one ticked. A tap applies one first and records it only on success (a failure stating the reason below with the UI unchanged);
// a plugin with incomplete required settings cannot be chosen, reads "需要配置" and opens its page to fill them in. A theme plugin's options (the accent color and the like) are changed on its page.
import { cleanup, Scroll, signal, Text, View } from "nsh";
import { ChoiceMark } from "../components/ChoiceMark";
import { errorMessage } from "../lib/error";
import { applyTheme } from "../lib/theme";
import { nav } from "../nav";
import { type Plugin, pluginsProviding } from "../store/plugins";
import { isConfigured } from "../store/settings";
import { activeTheme, setActiveTheme } from "../store/theme";
import { IconTile, ListItem, ListSection, Page, Separator, Spinner } from "../ui";

export function Themes() {
  /** The id of the plugin being applied. */
  const busy = signal<string | null>(null);
  const error = signal<string | null>(null);
  let alive = true;
  cleanup(() => {
    alive = false;
  });
  const current = () => activeTheme()?.manifest.id ?? null;

  const choose = async (plugin: Plugin | null) => {
    if (busy()) return;
    if (plugin && !isConfigured(plugin)) {
      nav.push({ name: "plugin", id: plugin.manifest.id });
      return;
    }
    error.set(null);
    if (!plugin) {
      setActiveTheme(null);
      return;
    }
    busy.set(plugin.manifest.id);
    try {
      await applyTheme(plugin);
      setActiveTheme(plugin);
    } catch (e) {
      if (alive) error.set(`主题套用失败：${errorMessage(e)}`);
    } finally {
      if (alive) busy.set(null);
    }
  };

  return (
    <Page title="主题" onBack={() => nav.pop()}>
      <Scroll class="flex-1" scrollbar={false}>
        <View class="gap-3 p-4 pb-[env(safe-area-inset-bottom)]">
          <ListSection>
            <ListItem
              title="默认"
              subtitle="内置"
              leading={<IconTile icon="sparkles" color={current() === null ? "purple" : "gray"} />}
              trailing={<ChoiceMark plugin={null} chosen={current() === null} />}
              onPress={() => choose(null)}
              chevron={false}
            />
            <Each of={pluginsProviding("theme")} key={(p) => p.manifest.id}>
              {(plugin) => (
                <View>
                  <Separator inset />
                  <ListItem
                    title={plugin().manifest.name}
                    subtitle={plugin().url ? `订阅 · 版本 ${plugin().manifest.version}` : "内置"}
                    leading={<IconTile icon="sparkles" color={current() === plugin().manifest.id ? "purple" : "gray"} />}
                    trailing={
                      <If when={busy() === plugin().manifest.id} else={<ChoiceMark plugin={plugin()} chosen={current() === plugin().manifest.id} />}>
                        <Spinner size="sm" />
                      </If>
                    }
                    onPress={() => choose(plugin())}
                    chevron={false}
                  />
                </View>
              )}
            </Each>
          </ListSection>
          <If when={error()}>{(text) => <Text class="px-1 text-[15px] text-destructive">{text()}</Text>}</If>
        </View>
      </Scroll>
    </Page>
  );
}
