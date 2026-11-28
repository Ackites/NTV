// The value rules of settings (the manifest's @setting / @field), the same as ext/ntv-native/src/domain/config.rs:
// a device always stores strings, a switch is "true" / "false" (off by default) and an option holds its value (the first by default);
// the text kinds (text / secret / url) are required by default and may be left empty when declared optional (`url?`). It holds no state.
import type { ConfigField } from "ntv-native";

/** Whether it is a text setting (an input). */
export const isTextual = (field: ConfigField) => field.kind === "text" || field.kind === "secret" || field.kind === "url";

/** Whether the user has to fill it in, since the plugin (or instance) cannot be used without it. Switches and options always have a default. */
export const isRequired = (field: ConfigField) => isTextual(field) && !field.optional;

/** The value when unfilled: off for a switch, the first option for an option and empty for text. */
export function defaultValue(field: ConfigField): string {
  if (field.kind === "bool") return "false";
  if (field.kind === "select") return field.options[0]?.value ?? "";
  return "";
}

/** The current value: text with the surrounding whitespace trimmed, a switch only accepting "true" and an option outside the list falling back to the first. */
export function valueOf(field: ConfigField, values: Record<string, string>): string {
  const raw = values[field.name]?.trim() ?? "";
  if (field.kind === "bool") return raw === "true" ? "true" : "false";
  if (field.kind === "select") return field.options.some((o) => o.value === raw) ? raw : defaultValue(field);
  return raw;
}

/** The settings to store: every switch and option has a value and only non-empty text is kept. One configuration writes the same result whether or not the user touched the switches, which deduplication relies on. */
export function completeValues(fields: readonly ConfigField[], values: Record<string, string>): Record<string, string> {
  const result: Record<string, string> = {};
  for (const field of fields) {
    const value = valueOf(field, values);
    if (value) result[field.name] = value;
  }
  return result;
}

/**
 * A playback source's default name:
 * - a plugin without instance settings (one plugin, one source, such as Quark) uses the plugin name `pluginName`, the same as the one created on install;
 * - when the first instance setting is an option its chosen item's display name is used (a plugin serving several cloud drives called "阿里云盘" when that one is chosen);
 * - otherwise it is empty (the user names it).
 */
export function defaultInstanceName(fields: readonly ConfigField[], values: Record<string, string>, pluginName: string): string {
  if (fields.length === 0) return pluginName;
  const first = fields[0];
  if (first?.kind !== "select") return "";
  const value = valueOf(first, values);
  return first.options.find((o) => o.value === value)?.label ?? "";
}

/** The required settings not filled in yet. */
export const missingFields = (fields: readonly ConfigField[], values: Record<string, string>): ConfigField[] =>
  fields.filter((f) => isRequired(f) && !valueOf(f, values));
