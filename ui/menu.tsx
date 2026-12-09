// The long press menu: holding a row pops the actions up from the bottom (sorting and the like) and a tap on the background or the back key closes it.
// nsh/base's ContextMenu handles the long press, the screen reader ("显示菜单") and the keyboard while the look lives here: a dark grey bottom panel with one action per row.
import { type JSX, Text } from "nsh";
import { ContextMenu, MenuItem } from "nsh/base";
import { BOTTOM_LIST, SHEET_BACKDROP } from "./sheet";

/** One action. */
export interface MenuAction {
  /** The identity handed back to `onSelect` when chosen. */
  id: string;
  label: string;
  destructive?: boolean;
  disabled?: boolean;
}

export function HoldMenu(props: {
  actions: readonly MenuAction[];
  onSelect: (id: string) => void;
  /** What is held: usually a ListItem row. */
  children: JSX.Element;
  /** Nothing pops up without actions. */
  disabled?: boolean;
}) {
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
