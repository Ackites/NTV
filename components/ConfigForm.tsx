import type { ConfigField } from "ntv-native";
import { View } from "nsh";
import { Field, TextField } from "../ui";

export function ConfigForm(props: {
  fields: readonly ConfigField[];
  values: Record<string, string>;
  onChange: (name: string, value: string) => void;
  hint?: (field: ConfigField) => string | undefined;
  disabled?: boolean;
}) {
  return (
    <View class="gap-5">
      <Each of={props.fields as ConfigField[]} key={(f) => f.name}>
        {(field) => (
          <Field label={field().label} hint={props.hint?.(field())}>
            <TextField
              value={props.values[field().name] ?? ""}
              onChange={(v) => props.onChange(field().name, v)}
              placeholder={field().kind === "url" ? "https://…" : field().name}
              accessibilityLabel={field().label}
              masked={field().kind === "secret"}
              keyboardType={field().kind === "url" ? "url" : undefined}
              autoCapitalize="none"
              autoCorrect={false}
              clearable
              disabled={props.disabled}
            />
          </Field>
        )}
      </Each>
    </View>
  );
}
