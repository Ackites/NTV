// The app's texts in the language it shows: nsh's t() over locales/*.json, typed by the keys tools/locales.mjs generates (lib/i18n-keys.ts),
// so a misspelled key or a missing %{name} argument fails the type check. The language follows the system, or the user's choice under
// "Mine → Language" (store/language); a key a language lacks falls back to English, as nsh's lookup does.
//
// t() reads the language, so call it where the text is shown (a component, a function called while rendering) rather than once into a
// module constant: what shows it then changes with the language.
import { t as nshT } from "nsh/i18n";
import type { Messages } from "./i18n-keys";

/** nsh's t() without its key types: t() and tn() below check the keys and arguments against lib/i18n-keys.ts. */
const translate = nshT as unknown as (key: string, args?: Record<string, unknown>) => string;

export type MessageKey = keyof Messages;

/** No argument for a text without %{name}s, else exactly its arguments. */
type Args<K extends MessageKey> = keyof Messages[K] extends never ? [] : [args: Messages[K]];

/** The text of `key` with its %{name} arguments filled in. */
export function t<K extends MessageKey>(key: K, ...args: Args<K>): string {
  return translate(key, args[0]);
}

/** The keys with a singular and a plural form: `x.one` and `x.other` give the base `x`. */
type PluralBase = { [K in MessageKey]: K extends `${infer B}.other` ? (`${B}.one` extends MessageKey ? B : never) : never }[MessageKey];

/** The text for `count` of something: `base.one` for exactly one, `base.other` otherwise (Chinese has one form, so both read alike). */
export function tn<B extends PluralBase>(base: B, count: number): string {
  return translate(`${base}.${count === 1 ? "one" : "other"}`, { count });
}

/** The languages of the app's texts. */
export type UiLanguage = "en" | "zh";

/** The language the texts show in now: what nsh picked from the user's choice or the system's languages (reading it follows changes). */
export function uiLanguage(): UiLanguage {
  return t("language.code") === "zh" ? "zh" : "en";
}
