// Language picker ("我的" -> language): follow system or pick an app language.
import { ChoiceMark } from "../components/ChoiceMark";
import { t } from "../lib/i18n";
import { nav } from "../nav";
import { LANGUAGE_CHOICES, type LanguageChoice, languageChoice, setLanguageChoice } from "../store/language";
import { DividedList, ListItem, ListSection, Page, PageBody } from "../ui";

const CHOICE_LABEL: Record<LanguageChoice, () => string> = {
  system: () => t("language.system"),
  zh: () => t("language.name.zh"),
  en: () => t("language.name.en"),
};

/** Display name for a language choice: "follow system" in active language, each language in its own name. */
export const languageName = (choice: LanguageChoice): string => CHOICE_LABEL[choice]();

export function Language() {
  return (
    <Page title={t("language.title")} onBack={() => nav.pop()}>
      <PageBody>
        <ListSection>
          <DividedList each={LANGUAGE_CHOICES} key={(c) => c}>
            {(choice) => (
              <ListItem
                title={languageName(choice())}
                trailing={<ChoiceMark plugin={null} chosen={languageChoice() === choice()} />}
                onPress={() => setLanguageChoice(choice())}
                chevron={false}
              />
            )}
          </DividedList>
        </ListSection>
      </PageBody>
    </Page>
  );
}
