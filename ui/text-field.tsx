// Text input: the field (single line, possibly with a leading icon and a clear button, or multi-line with a fixed height scrolling inside) and the form item of "label + control + caption or error".
import { type JSX, Text, View } from "nsh";
import { Input, type InputProps } from "nsh/base";
import { IconButton } from "./button";
import { Icon, type IconName } from "./icon";
import { pressTransition } from "./interaction";
import { FORM, isTv } from "./layout";
import { LAYOUT_SPACE, PAD_X } from "./spacing";
import { t } from "../lib/i18n";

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
  /** Temporarily unchangeable (its form is saving): the look stays, nothing dims and the clear button stays too (doing nothing when pressed). */
  readonly?: boolean;
  /** Hides the content (tokens, keys). */
  masked?: boolean;
  /** Multi-line: 160 points tall, Enter starting a new line and longer content scrolling inside (for pasting a script). */
  multiline?: boolean;
  autoFocus?: boolean;
  keyboardType?: InputProps["keyboardType"];
  returnKeyType?: InputProps["returnKeyType"];
  autoCapitalize?: InputProps["autoCapitalize"];
  autoCorrect?: boolean;
  accessibilityLabel?: string;
  /** Only for the layout. */
  class?: string;
}

/**
 * A single-line text field (44pt on touch, 36pt on desktop matching `Button md`): a dark grey rounded background with no border and a red outline on an error.
 * Touch layouts outline the focused field; desktop shows focus as a smooth fill tone shift instead (rest `input`, focus `accent`).
 */
export function TextField(props: TextFieldProps) {
  const desktop = FORM === "desktop";
  const tv = isTv();
  return (
    <View class={`relative justify-center ${props.class ?? ""}`}>
      <Input
        value={props.value}
        onChange={({ value }) => props.onChange(value)}
        onSubmit={() => props.onSubmit?.()}
        placeholder={props.placeholder}
        readonly={props.disabled || props.readonly}
        masked={props.masked}
        multiline={props.multiline}
        scrollbar={props.multiline ? desktop : undefined}
        autoFocus={props.autoFocus}
        keyboardType={props.keyboardType}
        returnKeyType={props.returnKeyType}
        autoCapitalize={props.autoCapitalize}
        autoCorrect={props.autoCorrect}
        accessibilityLabel={props.accessibilityLabel ?? props.placeholder}
        class={`border bg-input ${PAD_X.element} ${desktop ? "text-[14px]" : "text-[17px]"} text-foreground caret-highlight placeholder:text-muted-foreground ${desktop ? "focus:bg-accent" : tv ? "focus:ring-[3px] focus:ring-foreground" : "focus:border-ring"}`}
        classList={{
          "rounded-full": props.icon === "search",
          "rounded-(--radius)": props.icon !== "search",
          "h-9": desktop && !props.multiline,
          "h-11": !desktop && !props.multiline,
          "h-40 py-3 text-[13px]": !!props.multiline,
          "border-destructive": !!props.invalid,
          "border-transparent": !props.invalid,
          // Leading/trailing icon & clear-button clearance (exact 4pt multiples: 40/40/40/44pt).
          "pl-10": !!props.icon,
          "pr-10": desktop && !!props.clearable,
          "pr-11": !desktop && !!props.clearable,
          "opacity-60": !!props.disabled,
        }}
        style={desktop ? pressTransition() : undefined}
      />
      <If when={props.icon}>
        {(name) => (
          <View class="absolute inset-y-0 left-3 justify-center" style={{ pointerEvents: "none" }}>
            <Icon name={name()} tone="muted" />
          </View>
        )}
      </If>
      <If when={props.clearable && !props.disabled && props.value}>
        <View class={`absolute inset-y-0 ${desktop ? "right-0.5" : "right-1"} justify-center`}>
          <IconButton icon="close" label={t("common.clear")} size="sm" onPress={() => !props.readonly && props.onChange("")} />
        </View>
      </If>
    </View>
  );
}

/** A form item: the label, the control and the error below it (when there is one). No explanatory text. */
export function Field(props: {
  label: string;
  error?: string | null;
  children: JSX.Element;
  class?: string;
}) {
  return (
    <View class={`${LAYOUT_SPACE.labelToBody} ${props.class ?? ""}`}>
      <Text class="px-1 text-[13px] text-muted-foreground">{props.label}</Text>
      {props.children}
      <If when={props.error}>{(error) => <Text class="px-1 text-[13px] text-destructive">{error()}</Text>}</If>
    </View>
  );
}
