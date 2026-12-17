// Overlays, sheets, and dialogs:
// - Phone & tablet: edge-sliding panels, long-press bottom menus, and native OS confirmation `AlertDialog.show`.
// - Desktop: handcrafted app-owned `<Dialog role="alertdialog">` for `confirm()` (mounted once via `ConfirmDialogHost` in `App.tsx`)
//   and centered `<Dialog>` modals for `Panel side="bottom"` (matching `bg-popover` surface, zero swipe drag pill),
//   while `Panel side="right"` (player right drawer) keeps the right-edge `<Sheet>` clearing `captionArea().height`
//   and `HoldMenu` opens native right-click `Menu.popup`.
import { cleanup, createMotion, effect, type JSX, keyboardFrame, reduceMotion, safeArea, Scroll, signal, Text, untracked, View, windowSize } from "nsh";
import { AlertDialog, ContextMenu, Dialog, MenuItem, Sheet } from "nsh/base";
import { Menu, type MenuItem as DesktopMenuItem } from "nsh/desktop";
import { t } from "../lib/i18n";
import { Button, IconButton } from "./button";
import { ButtonRow } from "./button-row";
import { focusRingClass, TAP_THROUGH } from "./interaction";
import { captionArea, FORM, isTv } from "./layout";
import { ENTER, EXIT } from "./motion";
import { GAP, LAYOUT_SPACE, PAD_X, SPACE } from "./spacing";

/** The scrim behind a mobile sheet or panel. */
export const SHEET_BACKDROP = "bg-scrim/60";

/** Gentle scrim behind centered desktop dialogs (`ConfirmDialogHost` and `Panel side="bottom"`). */
const DESKTOP_DIALOG_BACKDROP = "bg-scrim/45";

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

export interface BottomPanelLayout {
  /** Bottom padding (points) inside `<Sheet side="bottom">` so content clears both safe area and IME without double-lifting. */
  paddingBottom: number;
  /** Optional max-height cap (points) while the software keyboard is up so the lifted sheet stays clear below the top safe area. */
  maxHeight?: number;
}

/**
 * Computes mobile bottom `Panel` popup padding and max-height cap.
 *
 * `nsh/base`'s `<Sheet side="bottom">` already lifts the popup by `lift = max(0, keyboardHeight - safeBottom)`
 * (docking its bottom `safeBottom` behind the keyboard's top edge). Pairing `paddingBottom = safeBottom + 12`
 * cancels `safeBottom` identically whenever the keyboard is visible, giving exact `max(safeBottom, keyboardHeight) + 12`
 * screen-bottom clearance with zero double-padding even if an OEM dialog window reports `env(safe-area-inset-bottom) = 0`.
 */
export function bottomPanelLayout(
  windowHeight: number,
  safeTop: number,
  safeBottom: number,
  keyboardHeight: number,
): BottomPanelLayout {
  const safeTopClamped = Math.max(0, safeTop);
  const safeBottomClamped = Math.max(0, safeBottom);
  const kb = Math.max(0, keyboardHeight);
  const paddingBottom = safeBottomClamped + SPACE.element;
  if (kb <= 0) {
    return { paddingBottom };
  }
  const lift = Math.max(0, kb - safeBottomClamped);
  const room = Math.max(0, windowHeight - safeTopClamped - lift);
  const capped = room > SPACE.element ? room - SPACE.element : room;
  const maxHeight = windowHeight > 0 ? Math.min(windowHeight * 0.8, capped) : capped;
  return { paddingBottom, maxHeight };
}

/** Centered desktop modal for `Panel side="bottom"` (BackupSync import, Library choose source, Stremio streams, QrLogin). */
function DesktopPanelModal(props: {
  open: boolean;
  onClose: () => void;
  title: string;
  testID?: string;
  children: JSX.Element;
}) {
  const cardMotion = createMotion({ initial: { opacity: 1, scale: 1 } });
  let wasOpen = false;

  effect(() => {
    const open = props.open;
    untracked(() => {
      if (open === wasOpen) return;
      wasOpen = open;
      if (reduceMotion()) {
        cardMotion.opacity.set(1);
        cardMotion.scale.set(1);
        return;
      }
      if (open) {
        void cardMotion.play({ keyframes: { opacity: [0, 1], scale: [0.97, 1] }, ...ENTER });
      } else {
        void cardMotion.play({ keyframes: { opacity: [1, 0], scale: [1, 0.97] }, ...EXIT });
      }
    });
  });

  return (
    <Dialog
      testID={props.testID ?? "desktop-panel-dialog"}
      open={props.open}
      animation={reduceMotion() ? "none" : "fade"}
      closeOnEscape
      closeOnBackdropPress
      accessibilityLabel={props.title}
      backdropClass={DESKTOP_DIALOG_BACKDROP}
      class="m-auto w-[480px] max-w-[90%] max-h-[80%]"
      onOpenChange={(e) => {
        if (!e.open) props.onClose();
      }}
    >
      <View
        testID="desktop-panel-dialog-card"
        class="max-h-full overflow-hidden rounded-[16px] border border-border bg-card shadow-lg"
        style={cardMotion.style}
      >
        <View class={`flex-row items-center justify-between ${GAP.element} px-4 pt-5 pb-3`}>
          <Text role="header" class="min-w-0 flex-1 text-[17px] font-semibold text-foreground line-clamp-1">
            {props.title}
          </Text>
          <IconButton icon="close" label={t("common.close")} variant="ghost" size="sm" onPress={() => props.onClose()} />
        </View>
        <Scroll class="shrink" scrollbar={FORM === "desktop"} keyboardShouldPersistTaps={TAP_THROUGH}>
          <View class={`${LAYOUT_SPACE.pageSections} pt-1 pb-4`}>{props.children}</View>
        </Scroll>
      </View>
    </Dialog>
  );
}

/** Desktop right-edge inspector: floating card clear of Windows caption buttons when windowed, full-height rounded-left drawer in fullscreen. */
function DesktopRightSheet(props: {
  open: boolean;
  onClose: () => void;
  title: string;
  testID?: string;
  children: JSX.Element;
}) {
  const windowed = () => captionArea().right > 0;
  return (
    <Sheet
      testID={props.testID ? undefined : "desktop-right-panel"}
      open={props.open}
      side="right"
      closeOnSwipe={false}
      onOpenChange={(e) => {
        if (!e.open) props.onClose();
      }}
      accessibilityLabel={props.title}
      backdropClass={DESKTOP_DIALOG_BACKDROP}
      popupClass={windowed() ? "h-full w-[392px] max-w-[85%]" : "h-full w-[380px] max-w-[85%]"}
      popupStyle={
        windowed()
          ? { paddingTop: captionArea().height + 8, paddingRight: 12, paddingBottom: 12, pointerEvents: "box-none" }
          : undefined
      }
    >
      <View
        testID={props.testID ?? "desktop-right-panel-card"}
        style={windowed() ? { pointerEvents: "auto" } : undefined}
        class={
          windowed()
            ? "flex-1 overflow-hidden rounded-[16px] border border-border bg-card shadow-lg"
            : "flex-1 overflow-hidden rounded-l-[16px] bg-card shadow-lg"
        }
      >
        <View class={`flex-row items-center justify-between ${GAP.element} px-4 pt-4 pb-2`}>
          <Text role="header" class="min-w-0 flex-1 text-[17px] font-semibold text-foreground line-clamp-1">
            {props.title}
          </Text>
          <IconButton icon="close" label={t("common.close")} variant="ghost" size="sm" onPress={() => props.onClose()} />
        </View>
        <Scroll class="min-h-0 flex-1" scrollbar={FORM === "desktop"} keyboardShouldPersistTaps={TAP_THROUGH}>
          <View class={`${LAYOUT_SPACE.pageSections} pt-2 pb-4`}>{props.children}</View>
        </Scroll>
      </View>
    </Sheet>
  );
}

export function Panel(props: {
  open: boolean;
  onClose: () => void;
  /** right is the right side (screen height) and bottom is a bottom sheet on phone/tablet or centered modal on desktop/TV. */
  side: "right" | "bottom";
  title: string;
  /** Optional test identifier targeting the presented panel surface while open. */
  testID?: string;
  children: JSX.Element;
}) {
  const modalSurface = FORM === "desktop" || isTv();
  const bottom = () => props.side === "bottom";
  if (modalSurface) {
    return (
      <If
        when={bottom()}
        else={
          <DesktopRightSheet open={props.open} onClose={props.onClose} title={props.title} testID={props.testID}>
            {props.children}
          </DesktopRightSheet>
        }
      >
        <DesktopPanelModal open={props.open} onClose={props.onClose} title={props.title} testID={props.testID}>
          {props.children}
        </DesktopPanelModal>
      </If>
    );
  }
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
      popupStyle={
        bottom()
          ? bottomPanelLayout(windowSize().height, safeArea().top, safeArea().bottom, keyboardFrame().height)
          : undefined
      }
    >
      <View testID={props.testID} class={bottom() ? "min-h-0 shrink" : "min-h-0 flex-1"}>
        {/* The drag handle only hints that a swipe down closes the sheet: it takes no taps */}
        <If when={bottom()}>
          <View class="mt-2 h-[5px] w-9 self-center rounded-full bg-muted-foreground/40" style={{ pointerEvents: "none" }} />
        </If>
        <Text role="header" class="px-4 pt-4 text-[17px] font-semibold text-foreground line-clamp-1">
          {props.title}
        </Text>
        <Scroll class={bottom() ? "min-h-0 shrink" : "min-h-0 flex-1"} scrollbar={false} keyboardShouldPersistTaps={TAP_THROUGH}>
          <View class={`${LAYOUT_SPACE.pageSections} pt-3 pb-2`}>{props.children}</View>
        </Scroll>
      </View>
    </Sheet>
  );
}

/**
 * One section of a panel: a 13 point grey subtitle (one level below the panel's title) with an optional action at its right (a spinner, a small button) and the content below.
 * The content leaves its own 16 point horizontal padding (a chip row uses px-4 and a full width list row has it built in).
 */
export function PanelSection(props: { title: string; trailing?: JSX.Element; children: JSX.Element }) {
  return (
    <View class={LAYOUT_SPACE.labelToBody}>
      <View class={`min-h-7 flex-row items-center ${GAP.element} ${PAD_X.container}`}>
        <Text role="header" class="flex-1 text-[13px] font-semibold text-muted-foreground line-clamp-1">
          {props.title}
        </Text>
        {props.trailing}
      </View>
      {props.children}
    </View>
  );
}

export interface ConfirmOptions {
  title: string;
  description?: string;
  confirmLabel: string;
  destructive?: boolean;
}

interface PendingConfirm {
  id: number;
  options: ConfirmOptions;
  resolve: (accepted: boolean) => void;
}

const confirmQueue = signal<readonly PendingConfirm[]>([]);
let nextConfirmId = 0;

/**
 * Shows a confirmation dialog, returning true when the user activates the confirm button:
 * - Phone & tablet: native OS `AlertDialog.show`.
 * - Desktop: handcrafted app-owned `<Dialog role="alertdialog">` hosted by `ConfirmDialogHost` in `App.tsx`.
 */
export async function confirm(options: ConfirmOptions): Promise<boolean> {
  if (FORM !== "desktop" && !isTv()) {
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
  return new Promise<boolean>((resolve) => {
    const id = ++nextConfirmId;
    confirmQueue.update((list) => [...list, { id, options, resolve }]);
  });
}

function DesktopConfirmModal(props: { item: PendingConfirm; onClosed: (id: number) => void }) {
  const open = signal(true);
  const reduced = untracked(reduceMotion);
  const cardMotion = createMotion({
    initial: reduced ? { opacity: 1, scale: 1 } : { opacity: 0, scale: 0.97 },
  });
  let resolved = false;
  let closed = false;

  if (!reduced) {
    void cardMotion.play({ keyframes: { opacity: [0, 1], scale: [0.97, 1] }, ...ENTER });
  }

  const markClosed = () => {
    if (closed) return;
    closed = true;
    props.onClosed(props.item.id);
  };

  const finish = (accepted: boolean) => {
    if (resolved) return;
    resolved = true;
    open.set(false);
    props.item.resolve(accepted);
    if (!untracked(reduceMotion)) {
      void cardMotion.play({ keyframes: { opacity: [1, 0], scale: [1, 0.97] }, ...EXIT });
    }
  };

  cleanup(() => {
    if (!resolved) {
      resolved = true;
      props.item.resolve(false);
    }
  });

  const options = props.item.options;
  return (
    <Dialog
      testID="desktop-confirm-dialog"
      open={open()}
      role="alertdialog"
      animation={reduceMotion() ? "none" : "fade"}
      closeOnEscape
      closeOnBackdropPress
      accessibilityLabel={options.title}
      accessibilityDescription={options.description}
      backdropClass={DESKTOP_DIALOG_BACKDROP}
      class="m-auto w-[420px] max-w-[90%]"
      onOpenChange={(e) => {
        if (!e.open) finish(false);
      }}
      onClose={markClosed}
    >
      <View
        testID="desktop-confirm-dialog-card"
        class={`rounded-[16px] border border-border bg-card p-6 shadow-lg ${GAP.container}`}
        style={cardMotion.style}
      >
        <View class={GAP.compact}>
          <Text role="header" class="text-[17px] font-semibold text-foreground">
            {options.title}
          </Text>
          <If when={options.description}>
            {(desc) => <Text class="text-[14px] leading-5 text-muted-foreground">{desc()}</Text>}
          </If>
        </View>
        <ButtonRow align="end">
          <Button label={t("common.cancel")} variant="secondary" onPress={() => finish(false)} />
          <Button
            label={options.confirmLabel}
            variant={options.destructive ? "danger" : "primary"}
            onPress={() => finish(true)}
          />
        </ButtonRow>
      </View>
    </Dialog>
  );
}

/** Root desktop & TV host for queued `confirm()` dialogs, mounted once in `App.tsx` beside `LightboxHost` and `ToastHost`. */
export function ConfirmDialogHost() {
  cleanup(() => {
    const pending = untracked(confirmQueue);
    confirmQueue.set([]);
    for (const item of pending) item.resolve(false);
  });

  const active = () => {
    const first = confirmQueue()[0];
    return first ? [first] : [];
  };

  const remove = (id: number) => {
    confirmQueue.update((list) => list.filter((entry) => entry.id !== id));
  };

  return (
    <Each of={active()} key={(item) => item.id}>
      {(item) => <DesktopConfirmModal item={item()} onClosed={remove} />}
    </Each>
  );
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
            class={`min-h-[52px] justify-center px-4 active:bg-accent ${isTv() ? `${focusRingClass()} focus-visible:bg-foreground/10` : ""} disabled:opacity-40`}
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
