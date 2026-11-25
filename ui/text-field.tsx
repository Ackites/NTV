import { type JSX, Text, View } from "nsh";
import { Input, type InputProps } from "nsh/base";
import { IconButton } from "./button";
import { Icon, type IconName } from "./icon";

export interface TextFieldProps {
  value: string;
  onChange: (value: string) => void;
  /** Submits on Enter. */
  onSubmit?: () => void;
  placeholder?: string;
  /** The icon on the left inside the field. */
  icon?: IconName;
  /** Shows a clear button at the right when there is content. */
  clearable?: boolean;
  /** Invalid content: a red border (with `Field` showing the error text). */
  invalid?: boolean;
  disabled?: boolean;
  /** Hides the content (tokens, keys). */
  masked?: boolean;
  autoFocus?: boolean;
  keyboardType?: InputProps["keyboardType"];
  returnKeyType?: InputProps["returnKeyType"];
  autoCapitalize?: InputProps["autoCapitalize"];
  autoCorrect?: boolean;
  accessibilityLabel?: string;
  /** Only for the layout. */
  class?: string;
}

export function TextField(props: TextFieldProps) {
  return (
    <View class={`relative justify-center ${props.class ?? ""}`}>
      <Input
        value={props.value}
        onChange={({ value }) => props.onChange(value)}
        onSubmit={() => props.onSubmit?.()}
        placeholder={props.placeholder}
        readonly={props.disabled}
        masked={props.masked}
        autoFocus={props.autoFocus}
        keyboardType={props.keyboardType}
        returnKeyType={props.returnKeyType}
        autoCapitalize={props.autoCapitalize}
        autoCorrect={props.autoCorrect}
        accessibilityLabel={props.accessibilityLabel ?? props.placeholder}
        class="h-11 rounded-(--radius) border bg-input px-3 text-[17px] text-foreground caret-highlight placeholder:text-muted-foreground"
        classList={{
          "border-destructive": !!props.invalid,
          "border-transparent": !props.invalid,
          "pl-10": !!props.icon,
          "pr-11": !!props.clearable,
          "opacity-60": !!props.disabled,
        }}
      />
      <If when={props.icon}>
        {(name) => (
          <View class="absolute inset-y-0 left-3 justify-center" style={{ pointerEvents: "none" }}>
            <Icon name={name()} tone="muted" />
          </View>
        )}
      </If>
      <If when={props.clearable && !props.disabled && props.value}>
        <View class="absolute inset-y-0 right-1 justify-center">
          <IconButton icon="close" label="清除" size="sm" onPress={() => props.onChange("")} />
        </View>
      </If>
    </View>
  );
}

export function Field(props: {
  label: string;
  hint?: string;
  error?: string | null;
  children: JSX.Element;
  class?: string;
}) {
  return (
    <View class={`gap-1.5 ${props.class ?? ""}`}>
      <Text class="px-1 text-[13px] text-muted-foreground">{props.label}</Text>
      {props.children}
      <If when={props.error} else={<If when={props.hint}>{(hint) => <Text class="px-1 text-[13px] text-muted-foreground">{hint()}</Text>}</If>}>
        {(error) => <Text class="px-1 text-[13px] text-destructive">{error()}</Text>}
      </If>
    </View>
  );
}
