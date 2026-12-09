// The app's texts in the language it shows: nsh's t() over locales/*.json, typed by the keys and %{name} arguments nsh generates from
// locales/ (.nsh/types/nsh/translations.d.ts), so a misspelled key or a missing argument fails `nsh check`. The language follows the system,
// or the user's choice under "Mine → Language" (store/language); a key a language lacks falls back to English, as nsh's lookup does.
// tools/locales.mjs checks what nsh does not: every key has both languages with the same arguments, and the native code's keys exist.
//
// t() reads the language, so call it where the text is shown (a component, a function called while rendering) rather than once into a
// module constant: what shows it then changes with the language.
import { computed } from "nsh";
import { t, type TranslationKey } from "nsh/i18n";

export { t };

/** A key of the app's texts. */
export type MessageKey = TranslationKey;

/** The keys with a singular and a plural form: `x.one` and `x.other` give the base `x`. */
type PluralBase = { [K in MessageKey]: K extends `${infer B}.other` ? (`${B}.one` extends MessageKey ? B : never) : never }[MessageKey];

/** A key of a plural pair, which takes %{count} alone (tools/locales.mjs checks it). */
type PluralKey = `${PluralBase}.one` | `${PluralBase}.other`;

/** The text for `count` of something: `base.one` for exactly one, `base.other` otherwise (Chinese has one form, so both read alike). */
export function tn<B extends PluralBase>(base: B, count: number): string {
  return t(`${base}.${count === 1 ? "one" : "other"}` as PluralKey, { count });
}

/** The languages of the app's texts. */
export type UiLanguage = "en" | "zh";

/** Memoized reactive language derived from nsh's locale signal so repeated reads skip native i18n lookup. */
const currentUiLanguage = computed<UiLanguage>(() => (t("language.code") === "zh" ? "zh" : "en"));

/** The language the texts show in now: what nsh picked from the user's choice or the system's languages (reading it follows changes). */
export function uiLanguage(): UiLanguage {
  return currentUiLanguage();
}
