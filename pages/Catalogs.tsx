// Home source picker: built-in and subscribed catalog plugins with setup guard.
import { ChoiceMark } from "../components/ChoiceMark";
import { t } from "../lib/i18n";
import { nav } from "../nav";
import { isPrimary, setPrimaryCatalog } from "../store/catalog";
import { originText, pluginsProviding } from "../store/plugins";
import { isConfigured } from "../store/settings";
import { DividedList, IconTile, ListItem, ListSection, Page, PageBody } from "../ui";

export function Catalogs() {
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
      </PageBody>
    </Page>
  );
}
