// Language ("我的" → language): follow the system, or show the app in one of its languages. Each language is named in itself, the tick
// marks the current choice and a tap applies it at once (store/language keeps it for the next start).
import { View } from "nsh";
import { ChoiceMark } from "../components/ChoiceMark";
import { t } from "../lib/i18n";
import { nav } from "../nav";
import { LANGUAGE_CHOICES, type LanguageChoice, languageChoice, setLanguageChoice } from "../store/language";
import { ListItem, ListSection, Page, PageBody, Separator } from "../ui";

/** A choice's name: following the system in the language shown now, each language in itself. */
export function languageName(choice: LanguageChoice): string {
  switch (choice) {
    case "system":
      return t("language.system");
    case "zh":
      return t("language.name.zh");
    case "en":
      return t("language.name.en");
  }
}

export function Language() {
  return (
    <Page title={t("language.title")} onBack={() => nav.pop()}>
      <PageBody>
        <ListSection>
          <Each of={[...LANGUAGE_CHOICES]} key={(c) => c}>
            {(choice, index) => (
              <View>
                <If when={index() > 0}>
                  <Separator />
                </If>
                <ListItem
                  title={languageName(choice())}
                  trailing={<ChoiceMark plugin={null} chosen={languageChoice() === choice()} />}
                  onPress={() => setLanguageChoice(choice())}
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
