// Overlays and sheets: edge-sliding panels, long-press bottom menus and system confirmation dialogs sharing the same dark surface, radii and scrim.
import { type JSX, Scroll, Text, View } from "nsh";
import { AlertDialog, ContextMenu, MenuItem, Sheet } from "nsh/base";
import { Menu, type MenuItem as DesktopMenuItem } from "nsh/desktop";
import { t } from "../lib/i18n";
import { TAP_THROUGH } from "./interaction";
import { FORM } from "./layout";

/** The scrim behind the panel. */
export const SHEET_BACKDROP = "bg-scrim/60";

/**
 * A bottom panel (the option lists of choose one and the long press menu included) has 20 point radii on its top edge and 12 points beyond the safe area at the bottom, keeping clear of the gesture bar.
 * On a tablet it does not fill the screen's width but centers at 600 points at most (what Material's bottom panels do on large screens).
 */
const BOTTOM_SHEET = `rounded-t-[20px] bg-card pb-[calc(env(safe-area-inset-bottom)+12px)] ${FORM === "phone" ? "" : "w-full max-w-[600px] mx-auto"}`;

/**
 * The option lists popping up from the bottom (choose one, the long press menu) keep a top padding equal to their radius (20 points).
 * With less, the square background of a pressed or selected first row reaches into the radii and its corners poke out at both sides.
 */
export const BOTTOM_LIST = `pt-5 ${BOTTOM_SHEET}`;

export function Panel(props: {
  open: boolean;
  onClose: () => void;
  /** right is the right side (screen height) and bottom the bottom (as tall as the content, at most 80% of the screen). */
  side: "right" | "bottom";
  title: string;
  children: JSX.Element;
}) {
  const bottom = () => props.side === "bottom";
  return (
    <Sheet
      open={props.open}
      side={props.side}
      closeOnSwipe={bottom()}
      onOpenChange={(e) => {
        if (!e.open) props.onClose();
      }}
      accessibilityLabel={props.title}
      backdropClass={SHEET_BACKDROP}
      popupClass={
        bottom()
          ? `max-h-[80%] ${BOTTOM_SHEET}`
          : "h-full w-96 max-w-[85%] rounded-l-[20px] bg-card pt-[env(safe-area-inset-top)] pr-[env(safe-area-inset-right)]"
      }
    >
      {/* The drag handle only hints that a swipe down closes the sheet: it takes no taps */}
      <If when={bottom()}>
        <View class="mt-2 h-[5px] w-9 self-center rounded-full bg-muted-foreground/40" style={{ pointerEvents: "none" }} />
      </If>
      <Text role="header" class="px-4 pt-4 text-[17px] font-semibold text-foreground line-clamp-1">
        {props.title}
      </Text>
      <Scroll class="shrink" scrollbar={false} keyboardShouldPersistTaps={TAP_THROUGH}>
        <View class="gap-6 pt-3 pb-2">{props.children}</View>
      </Scroll>
    </Sheet>
  );
}

/**
 * One section of a panel: a 13 point grey subtitle (one level below the panel's title) with an optional action at its right (a spinner, a small button) and the content below.
 * The content leaves its own 16 point horizontal padding (a chip row uses px-4 and a full width list row has it built in).
 */
export function PanelSection(props: { title: string; trailing?: JSX.Element; children: JSX.Element }) {
  return (
    <View class="gap-2.5">
      <View class="min-h-7 flex-row items-center gap-3 px-4">
        <Text role="header" class="flex-1 text-[13px] font-semibold text-muted-foreground line-clamp-1">
          {props.title}
        </Text>
        {props.trailing}
      </View>
      {props.children}
    </View>
  );
}

/** Shows a system confirmation dialog, returning true when the user taps the confirm button. */
export async function confirm(options: {
  title: string;
  description?: string;
  confirmLabel: string;
  destructive?: boolean;
}): Promise<boolean> {
  const { action } = await AlertDialog.show({
    title: options.title,
    description: options.description,
    actions: [
      { id: "cancel", label: t("common.cancel"), role: "cancel" },
      { id: "confirm", label: options.confirmLabel, ...(options.destructive ? { role: "destructive" as const } : {}) },
    ],
  });
  return action === "confirm";
}

/** One long-press menu action. */
export interface MenuAction {
  id: string;
  label: string;
  destructive?: boolean;
  disabled?: boolean;
}

/** Context actions: native right-click `Menu.popup` on desktop; long-press bottom sheet on phone and tablet. */
export function HoldMenu(props: {
  actions: readonly MenuAction[];
  onSelect: (id: string) => void;
  children: JSX.Element;
  disabled?: boolean;
}) {
  if (FORM === "desktop") {
    return (
      <View
        onContextMenu={(e) => {
          if (props.disabled || props.actions.length === 0) return;
          const items: DesktopMenuItem[] = props.actions.map((action) => ({
            label: action.label,
            disabled: action.disabled,
            destructive: action.destructive,
            onSelect: () => props.onSelect(action.id),
          }));
          void Menu.popup(items, e.pagePosition);
        }}
      >
        {props.children}
      </View>
    );
  }
  return (
    <ContextMenu
      trigger={props.children}
      disabled={props.disabled || props.actions.length === 0}
      // Always a bottom sheet (matching SelectRow and BOTTOM_LIST): nsh 0.9+ otherwise presents ContextMenu as an anchored popup on regular-width Android tablets
      presentation="sheet"
      backdropClass={SHEET_BACKDROP}
      popupClass={BOTTOM_LIST}
    >
      <Each of={props.actions as MenuAction[]} key={(a) => a.id}>
        {(action) => (
          <MenuItem
            disabled={action().disabled}
            onSelect={() => props.onSelect(action().id)}
            class="min-h-[52px] justify-center px-4 active:bg-accent disabled:opacity-40"
          >
            <Text class="text-[17px]" classList={{ "text-destructive": !!action().destructive, "text-foreground": !action().destructive }}>
              {action().label}
            </Text>
          </MenuItem>
        )}
      </Each>
    </ContextMenu>
  );
}
