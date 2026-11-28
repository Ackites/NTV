// The form generated from the settings a plugin manifest declares (@setting / @field): one input per text item (secret as hidden input, url with the URL keyboard),
// while switches and options follow in declaration order inside one grouped card below (switch rows and "choose one" rows).
// The caller holds the values (strings, with the rules in lib/config-fields) and this only displays them and reports changes.
import type { ConfigField } from "ntv-native";
import { View } from "nsh";
import { isTextual, valueOf } from "../lib/config-fields";
import { Card, Field, ListItem, SelectRow, Separator, TextField, Toggle } from "../ui";

export function ConfigForm(props: {
  fields: readonly ConfigField[];
  values: Record<string, string>;
  onChange: (name: string, value: string) => void;
  /** Saving: the text items cannot be changed for now (looking the same, without flicker) while switches and options stay tappable, with the user's last choice winning once saved. */
  readonly?: boolean;
}) {
  const texts = () => props.fields.filter(isTextual);
  const choices = () => props.fields.filter((f) => !isTextual(f));
  return (
    <View class="gap-5">
      <Each of={texts()} key={(f) => f.name}>
        {(field) => (
          <Field label={field().label}>
            <TextField
              value={props.values[field().name] ?? ""}
              onChange={(v) => props.onChange(field().name, v)}
              placeholder={field().kind === "url" ? "https://…" : undefined}
              accessibilityLabel={field().label}
              masked={field().kind === "secret"}
              keyboardType={field().kind === "url" ? "url" : undefined}
              autoCapitalize="none"
              autoCorrect={false}
              clearable
              readonly={props.readonly}
            />
          </Field>
        )}
      </Each>
      <If when={choices().length > 0}>
        <Card>
          <Each of={choices()} key={(f) => f.name}>
            {(field, index) => (
              <View>
                <If when={index() > 0}>
                  <Separator />
                </If>
                <ChoiceField field={field()} values={props.values} onChange={props.onChange} />
              </View>
            )}
          </Each>
        </Card>
      </If>
    </View>
  );
}

/** A switch row or a "choose one" row. */
function ChoiceField(props: {
  field: ConfigField;
  values: Record<string, string>;
  onChange: (name: string, value: string) => void;
}) {
  const value = () => valueOf(props.field, props.values);
  return (
    <If
      when={props.field.kind === "bool"}
      else={
        <SelectRow
          label={props.field.label}
          value={value()}
          options={props.field.options}
          onChange={(v) => props.onChange(props.field.name, v)}
        />
      }
    >
      <ListItem
        title={props.field.label}
        trailing={
          <Toggle
            checked={value() === "true"}
            onChange={(on) => props.onChange(props.field.name, on ? "true" : "false")}
            label={props.field.label}
          />
        }
      />
    </If>
  );
}
