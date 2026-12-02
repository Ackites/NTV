// The language the app shows: the system's (the default), or one the user picks under "Mine → Language", kept in ntv.language.v1.
// followLanguage() applies the choice with nsh's setLocale, which t(), Intl and locale() follow at once, and hands the language shown to
// the Rust crates and the player's Java side (Texts.setLanguage) for the texts they make; the home page waits for the choice to be read (Main), so the first
// screen already shows in it and the launch cover hides the read.
import { effect } from "nsh";
import { setLocale } from "nsh/i18n";
import { Texts } from "ntv-player";
import { uiLanguage } from "../lib/i18n";
import { persisted } from "./persist";

/** Following the system, or one of the app's languages. */
export type LanguageChoice = "system" | "en" | "zh";

export const LANGUAGE_CHOICES: readonly LanguageChoice[] = ["system", "zh", "en"];

/** The locale each language shows the app in: with a region, so numbers and dates are written as there. */
const LOCALES: Record<Exclude<LanguageChoice, "system">, string> = { en: "en-US", zh: "zh-CN" };

const stored = persisted<LanguageChoice>("ntv.language.v1", "system", (raw) =>
  LANGUAGE_CHOICES.includes(raw as LanguageChoice) ? (raw as LanguageChoice) : null,
);

/** The choice (subscribed where read). */
export const languageChoice = stored.get;
/** The choice has been read (or found absent). */
export const languageLoaded = stored.loaded;

export function setLanguageChoice(choice: LanguageChoice) {
  stored.set(choice);
}

/** Shows the app in the chosen language from now on: called once in the app's root component, whose effect follows the choice. */
export function followLanguage() {
  effect(() => {
    if (!stored.loaded()) return;
    const choice = stored.get();
    setLocale(choice === "system" ? null : LOCALES[choice]);
  });
  // The Rust crates make their texts (errors, labels) in the language shown too: set before the home page loads anything
  effect(() => Texts.setLanguage(uiLanguage()));
}
