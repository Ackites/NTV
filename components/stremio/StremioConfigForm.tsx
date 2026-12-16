// Native Stremio Protocol v3 manifest.config[] form supporting text, number, password, checkbox, and select fields.
// Validates required and numeric inputs locally and encodes accepted values into a configured manifest URL via Stremio.buildConfiguredUrl.
import { computed, effect, type JSX, signal, Text, untracked, View } from "nsh";
import { Stremio, type StremioConfigField } from "ntv-native";
import { errorMessage } from "../../lib/error";
import { t } from "../../lib/i18n";
import { Button, ButtonRow, Card, DividedList, Field, FORM, ListItem, PAD_X, SelectRow, TextField, Toggle, touchFill } from "../../ui";

const NUMBER_PATTERN = /^[+-]?(?:\d+\.?\d*|\.\d+)$/;

/** Reports whether a Stremio config field renders as a text/numeric/password input rather than a choice control. */
const isTextualField = (field: StremioConfigField): boolean =>
  field.type === "text" || field.type === "number" || field.type === "password";

/** Resolves the user-facing label for a manifest.config field. */
export const stremioFieldLabel = (field: StremioConfigField): string => field.title?.trim() || field.key;

/** Interprets Stremio checkbox string values (`"true"`, `"on"`, `"checked"`, `"1"`). */
export function isStremioCheckboxChecked(value: string | null | undefined): boolean {
  if (!value) return false;
  const normalized = value.trim().toLowerCase();
  return normalized === "true" || normalized === "on" || normalized === "checked" || normalized === "1";
}

/**
 * Extracts key/value entries from a percent-encoded JSON config path segment immediately preceding
 * `/manifest.json` (when present), returning an empty object for unconfigured or non-JSON URLs.
 */
export function parseStremioConfigSegment(manifestUrl: string): Record<string, string> {
  const trimmed = manifestUrl.trim();
  if (!trimmed) return {};
  try {
    const normalized = trimmed.toLowerCase().startsWith("stremio://")
      ? `https://${trimmed.slice("stremio://".length)}`
      : trimmed;
    const parsed = new URL(normalized);
    const segments = parsed.pathname.split("/").filter(Boolean);
    if (segments.length < 2) return {};
    const last = segments[segments.length - 1]?.toLowerCase();
    if (last !== "manifest.json" && last !== "configure") return {};
    const candidate = decodeURIComponent(segments[segments.length - 2] ?? "").trim();
    if (!candidate.startsWith("{") || !candidate.endsWith("}")) return {};
    const obj = JSON.parse(candidate) as unknown;
    if (typeof obj !== "object" || obj === null || Array.isArray(obj)) return {};
    const out: Record<string, string> = {};
    for (const [key, value] of Object.entries(obj as Record<string, unknown>)) {
      if (typeof value === "string") out[key] = value;
      else if (typeof value === "number" && Number.isFinite(value)) out[key] = String(value);
      else if (typeof value === "boolean") out[key] = value ? "true" : "";
    }
    return out;
  } catch {
    return {};
  }
}

/** Builds initial field values from an optional configured manifest URL merged over `field.default` values. */
export function initialStremioConfigValues(
  fields: readonly StremioConfigField[],
  manifestUrl?: string,
): Record<string, string> {
  const fromUrl = manifestUrl ? parseStremioConfigSegment(manifestUrl) : {};
  const values: Record<string, string> = {};
  for (const field of fields) {
    const hasUrlVal = Object.prototype.hasOwnProperty.call(fromUrl, field.key);
    const raw = hasUrlVal ? fromUrl[field.key] : (field.default ?? "");
    if (field.type === "checkbox") {
      values[field.key] = isStremioCheckboxChecked(raw) ? "true" : "";
    } else if (field.type === "select") {
      const candidate = raw.trim();
      values[field.key] = field.options.includes(candidate) ? candidate : "";
    } else {
      values[field.key] = raw;
    }
  }
  return values;
}

/** Validates required and numeric `manifest.config[]` fields, returning a map of `field.key -> error`. */
export function validateStremioConfig(
  fields: readonly StremioConfigField[],
  values: Record<string, string>,
): Record<string, string> {
  const errors: Record<string, string> = {};
  for (const field of fields) {
    const label = stremioFieldLabel(field);
    const raw = values[field.key] ?? "";
    const trimmed = raw.trim();

    if (field.type === "checkbox") {
      if (field.required && !isStremioCheckboxChecked(raw)) {
        errors[field.key] = t("stremio.fieldRequired", { field: label });
      }
      continue;
    }

    if (field.type === "select") {
      if (field.required && (!trimmed || (field.options.length > 0 && !field.options.includes(trimmed)))) {
        errors[field.key] = t("stremio.fieldRequired", { field: label });
      }
      continue;
    }

    if (field.type === "number") {
      if (!trimmed) {
        if (field.required) errors[field.key] = t("stremio.fieldRequired", { field: label });
      } else if (!NUMBER_PATTERN.test(trimmed) || !Number.isFinite(Number(trimmed))) {
        errors[field.key] = t("stremio.invalidNumber", { field: label });
      }
      continue;
    }

    if (field.required && !trimmed) {
      errors[field.key] = t("stremio.fieldRequired", { field: label });
    }
  }
  return errors;
}

/** Sanitizes field values and encodes them into a configured Stremio manifest URL via `Stremio.buildConfiguredUrl`. */
export function buildConfiguredManifestUrl(
  manifestUrl: string,
  fields: readonly StremioConfigField[],
  values: Record<string, string>,
): string {
  const cleaned: Record<string, string> = {};
  for (const field of fields) {
    const raw = values[field.key] ?? "";
    if (field.type === "checkbox") {
      if (isStremioCheckboxChecked(raw)) cleaned[field.key] = "true";
    } else {
      const trimmed = raw.trim();
      if (trimmed) cleaned[field.key] = trimmed;
    }
  }
  return Stremio.buildConfiguredUrl(manifestUrl, cleaned);
}

export interface StremioConfigFormProps {
  /** Base or already-configured manifest URL used by `Stremio.buildConfiguredUrl`. */
  manifestUrl: string;
  /** Declarative `manifest.config[]` descriptors. */
  fields: readonly StremioConfigField[];
  /** Invoked with the built configured manifest URL and current field values after validation passes. */
  onSubmit: (configuredUrl: string, values: Record<string, string>) => void | Promise<void>;
  /** Submit button label override (defaults to `stremio.save`). */
  submitLabel?: string;
  /** Submit button busy label override (defaults to `stremio.updating`). */
  busyLabel?: string;
  /** Marks the form as submitting, locking edits and showing a button spinner. */
  busy?: boolean;
  /** External submission failure message shown below the submit button. */
  error?: string | null;
  /** Optional secondary action rendered directly after the primary submit inside desktop's unified left-aligned `ButtonRow`. */
  trailingAction?: JSX.Element;
}

export function StremioConfigForm(props: StremioConfigFormProps) {
  const values = signal<Record<string, string>>(
    untracked(() => initialStremioConfigValues(props.fields, props.manifestUrl)),
  );
  const tried = signal(false);
  const submitError = signal<string | null>(null);

  let hydratedKey = untracked(() => `${props.manifestUrl}|${props.fields.map((f) => f.key).join(",")}`);
  effect(() => {
    const nextKey = `${props.manifestUrl}|${props.fields.map((f) => f.key).join(",")}`;
    if (nextKey === hydratedKey) return;
    hydratedKey = nextKey;
    values.set(initialStremioConfigValues(props.fields, props.manifestUrl));
    tried.set(false);
    submitError.set(null);
  });

  const texts = computed(() => props.fields.filter(isTextualField));
  const choices = computed(() => props.fields.filter((f) => !isTextualField(f)));
  const fieldErrors = computed<Record<string, string>>(() =>
    tried() ? validateStremioConfig(props.fields, values()) : {},
  );
  const activeError = () => submitError() ?? props.error ?? null;

  const setField = (key: string, nextValue: string) => {
    values.update((prev) => (prev[key] === nextValue ? prev : { ...prev, [key]: nextValue }));
    submitError.set(null);
  };

  const handleSubmit = async () => {
    if (props.busy) return;
    tried.set(true);
    submitError.set(null);
    const current = untracked(values);
    const errors = validateStremioConfig(props.fields, current);
    if (Object.keys(errors).length > 0) return;

    let configuredUrl: string;
    try {
      configuredUrl = buildConfiguredManifestUrl(props.manifestUrl, props.fields, current);
    } catch (err) {
      submitError.set(errorMessage(err));
      return;
    }

    try {
      await props.onSubmit(configuredUrl, current);
    } catch (err) {
      submitError.set(errorMessage(err));
    }
  };

  return (
    <View class="gap-4">
      <Each of={texts()} key={(f) => f.key}>
        {(field) => {
          const label = () => stremioFieldLabel(field());
          const err = () => fieldErrors()[field().key] ?? null;
          return (
            <Field label={label()} error={err()}>
              <TextField
                value={values()[field().key] ?? ""}
                onChange={(next) => setField(field().key, next)}
                placeholder={field().required ? t("stremio.required") : undefined}
                accessibilityLabel={label()}
                masked={field().type === "password"}
                keyboardType={field().type === "number" ? "decimal-pad" : undefined}
                autoCapitalize="none"
                autoCorrect={false}
                clearable
                invalid={!!err()}
                readonly={props.busy}
                onSubmit={() => void handleSubmit()}
              />
            </Field>
          );
        }}
      </Each>

      <If when={choices().length > 0}>
        <Card>
          <DividedList each={choices()} key={(f) => f.key}>
            {(field) => (
              <ChoiceFieldRow
                field={field()}
                value={values()[field().key] ?? ""}
                error={fieldErrors()[field().key] ?? null}
                disabled={props.busy}
                onChange={(next) => setField(field().key, next)}
              />
            )}
          </DividedList>
        </Card>
      </If>

      <ButtonRow align="start">
        <Button
          label={props.submitLabel ?? t("stremio.save")}
          busyLabel={props.busyLabel ?? t("stremio.updating")}
          accessibilityLabel={props.submitLabel ?? t("stremio.save")}
          icon="check"
          size="lg"
          variant="primary"
          busy={props.busy}
          class={touchFill("self-stretch")}
          onPress={() => void handleSubmit()}
        />
        {FORM === "desktop" ? props.trailingAction : undefined}
      </ButtonRow>

      <If when={activeError()}>
        {(err) => <Text class="px-1 text-[13px] text-destructive">{err()}</Text>}
      </If>
    </View>
  );
}

function ChoiceFieldRow(props: {
  field: StremioConfigField;
  value: string;
  error: string | null;
  disabled?: boolean;
  onChange: (value: string) => void;
}) {
  const label = () => stremioFieldLabel(props.field);
  const selectOptions = () => props.field.options.map((option) => ({ value: option, label: option }));

  return (
    <View>
      <If
        when={props.field.type === "checkbox"}
        else={
          <SelectRow
            label={label()}
            value={props.value}
            options={selectOptions()}
            onChange={(next) => props.onChange(next)}
            disabled={props.disabled}
          />
        }
      >
        <ListItem
          title={label()}
          trailing={
            <Toggle
              checked={isStremioCheckboxChecked(props.value)}
              onChange={(checked) => props.onChange(checked ? "true" : "")}
              label={label()}
              disabled={props.disabled}
            />
          }
        />
      </If>
      <If when={props.error}>
        {(err) => <Text class={`${FORM === "desktop" ? PAD_X.element : PAD_X.container} pb-2 text-[13px] text-destructive`}>{err()}</Text>}
      </If>
    </View>
  );
}
