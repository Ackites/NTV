// The home source: the plugins providing a media library (built-in and subscribed) with the current one ticked and a tap switching to it, which rebuilds the home page and search.
// A plugin with incomplete required settings cannot be chosen: it reads "需要配置" and a tap opens its page to fill them in.
import { View } from "nsh";
import { nav } from "../nav";
import { isPrimary, setPrimaryCatalog } from "../store/catalog";
import { originText, type Plugin, pluginsProviding } from "../store/plugins";
import { isConfigured } from "../store/settings";
import { ChoiceMark } from "../components/ChoiceMark";
import { IconTile, ListItem, ListSection, Page, PageBody, Separator } from "../ui";
import { t } from "../lib/i18n";

export function Catalogs() {
  const choose = (plugin: Plugin) => {
    if (!isConfigured(plugin)) nav.push({ name: "plugin", id: plugin.manifest.id });
    else setPrimaryCatalog(plugin);
  };
  return (
    <Page title={t("mine.catalogs")} onBack={() => nav.pop()}>
      <PageBody>
        <ListSection>
          <Each of={pluginsProviding("catalog")} key={(p) => p.manifest.id}>
            {(plugin, index) => (
              <View>
                <If when={index() > 0}>
                  <Separator inset />
                </If>
                <ListItem
                  title={plugin().manifest.name}
                  subtitle={originText(plugin())}
                  leading={<IconTile icon="film" color={isPrimary(plugin()) ? "blue" : "gray"} />}
                  trailing={<ChoiceMark plugin={plugin()} chosen={isPrimary(plugin())} />}
                  onPress={() => choose(plugin())}
                  chevron={false}
                />
              </View>
            )}
          </Each>
        </ListSection>
      </PageBody>
    </Page>
  );
}
