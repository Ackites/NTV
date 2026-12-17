// Page shell shared across all form factors:
// - Phone & tablet: neutral centered TopBar on standard pages, floating glass TopBar + scrim on overlay pages (`MediaDetail`),
//   centered 720pt `PageBody` on tablet, and `PaneLevel` suppressing the tablet right-column root back button.
// - Desktop: never draws mobile centered `TopBar`s and uses `animation="none"` everywhere for crisp instant switching.
//   `DesktopShell` hosts one unified borderless 44pt `DesktopTitleBar`: standard pages outside Settings publish their
//   `title` and `actions` straight into `DesktopTitleBar` via `DesktopChrome` with zero duplicate header row below it;
//   `bar="overlay"` pages (`MediaDetail`) bleed full-height behind the transparent top bar (only `[Back]`);
//   inside `DesktopSettings`'s right column (`inSettings: true`), category pages keep their local `DesktopPageHeader`.
// - TV (`isTv()`): locks Android orientation to `["landscape"]`, hides the system status bar, omits mobile top-bar safe-area
//   padding inside `TvShell`, and renders a clean 10-foot `TvPageHeader` (optional focusable Back + bold title + actions)
//   for standard pages and an overscan-safe floating Back button on overlay pages.
import { type Accessor, cleanup, context, type JSX, keyboardFrame, Scroll, Text, untracked, View } from "nsh";
import { NavPage } from "nsh/base";
import { t } from "../lib/i18n";
import { IconButton } from "./button";
import { TAP_THROUGH } from "./interaction";
import { activeForm, FORM, type FormFactor, GUTTER_X, gutterX, isTv, PAGE_END, READABLE, readableClass } from "./layout";
import { GAP, LAYOUT_SPACE, PAD_X, SPACE } from "./spacing";

const TV_ORIENTATIONS: ("portrait" | "landscape")[] = ["landscape"];
const TV_STATUS_BAR = { hidden: true, foreground: "light" as const };

/** Provided outside a split pane's `NavStack` so `Page` suppresses transitions and root back buttons at depth 1. */
export interface PaneLevel {
  depth: Accessor<number>;
}

export const PaneLevel = context<PaneLevel | null>(null);

/** Reactive header metadata registered by a desktop page outside Settings for `DesktopTitleBar`. */
export interface DesktopHeaderEntry {
  readonly id: symbol;
  readonly active: Accessor<boolean>;
  readonly overlay: Accessor<boolean>;
  readonly title: Accessor<string>;
  readonly hasActions: boolean;
  readonly renderActions: () => JSX.Element;
}

/** Provided by `DesktopShell` / `TvShell` (and overridden inside Settings) to coordinate title-bar clearance, headers, and gutters. */
export interface DesktopChromeMetrics {
  /** Clearance (points) below the floating `DesktopTitleBar` for non-overlay pages (0 on TV and inside Settings' right pane). */
  topInset: Accessor<number>;
  /** True inside Settings' right detail column (renders its category header locally and uses a 24pt leading gutter). */
  inSettings: boolean;
  /** True when mounted inside a retained root `TabPane` (already hosted inside `paneStack`'s root `NavPage`). */
  inTabPane?: boolean;
  /** Whether this page is currently the topmost active page outside Settings. */
  active?: Accessor<boolean>;
  /** Registers a desktop page's title and trailing actions with `DesktopTitleBar`, returning a cleanup disposer. */
  registerHeader?: (entry: DesktopHeaderEntry) => () => void;
}

export const DesktopChrome = context<DesktopChromeMetrics | null>(null);

export interface PageProps {
  /** The page title, shown in the top bar (desktop `DesktopTitleBar`, Settings right header, TV header, or mobile `TopBar`) and used for accessibility. */
  title: string;
  /** A back button is shown on phone/tablet and pushed TV pages; usually `() => nav.pop()`. Desktop uses the single `DesktopTitleBar` Back button. */
  onBack?: () => void;
  /** Trailing navigation commands (rendered on the right of `DesktopTitleBar`, Settings right header, TV header, or mobile `TopBar`). */
  actions?: JSX.Element;
  /**
   * standard: standard header (mobile centered TopBar; desktop `DesktopTitleBar` title+actions, or right-pane category header in Settings; TV `TvPageHeader`);
   * overlay: full-bleed content reaching the very top behind floating chrome (`MediaDetail`);
   * none: no page header, clearing status bar / desktop title bar;
   * bare: no page header and zero top clearance (shells managing their own top bar).
   */
  bar?: "standard" | "overlay" | "none" | "bare";
  /** What the Android back key does (see NavPage's popOnBack / onBackPress). */
  popOnBack?: boolean;
  onBackPress?: () => void;
  children: JSX.Element;
}

export function Page(props: PageProps) {
  const bar = () => props.bar ?? "standard";
  const pane = PaneLevel();
  /** The column's first page (the item picked on the left): switching items replaces it without a transition (which would flash the column). */
  const paneRoot = pane !== null && untracked(pane.depth) === 1;

  if (FORM === "desktop") {
    const chrome = DesktopChrome();
    const topInset = () => (bar() === "overlay" || bar() === "bare" ? 0 : (chrome?.topInset() ?? 0));
    const inSettings = !!chrome?.inSettings;
    const inTabPane = !!chrome?.inTabPane;

    // Publish title & trailing actions to the unified `DesktopTitleBar` when outside Settings.
    if (!inSettings && chrome?.registerHeader) {
      const isActive = chrome.active;
      const entry: DesktopHeaderEntry = {
        id: Symbol("desktop-header"),
        active: () => (isActive ? isActive() : true),
        overlay: () => bar() === "overlay" || bar() === "bare",
        title: () => (bar() === "standard" ? props.title : ""),
        hasActions: "actions" in props,
        renderActions: () => props.actions,
      };
      cleanup(chrome.registerHeader(entry));
    }

    const content = (
      <View class="flex-1 bg-background">
        <If when={bar() !== "bare" && bar() !== "overlay"} else={props.children}>
          <View class="flex-1" style={{ paddingTop: topInset() }}>
            <If when={inSettings && bar() === "standard"}>
              <DesktopPageHeader title={props.title} actions={props.actions} />
            </If>
            <View class="min-h-0 flex-1">{props.children}</View>
          </View>
        </If>
      </View>
    );

    if (inTabPane) return content;

    return (
      <NavPage
        title={props.title}
        headerVisible={false}
        animation="none"
        popOnBack={props.popOnBack}
        onBackPress={props.onBackPress}
      >
        {content}
      </NavPage>
    );
  }

  if (isTv()) {
    const chrome = DesktopChrome();
    const inSettings = !!chrome?.inSettings;
    const inTabPane = !!chrome?.inTabPane;
    const onBack = () => (paneRoot || inTabPane ? undefined : props.onBack);

    const content = (
      <View class="flex-1 bg-background">
        <If when={bar() !== "bare"} else={props.children}>
          <If
            when={bar() === "overlay"}
            else={
              <View class="flex-1">
                <If when={bar() === "standard"}>
                  <TvPageHeader title={props.title} onBack={onBack()} actions={props.actions} inSettings={inSettings} />
                </If>
                <View class="min-h-0 flex-1">{props.children}</View>
              </View>
            }
          >
            {props.children}
            <If when={onBack() || props.actions}>
              <View class={`absolute inset-x-0 top-0 flex-row items-center justify-between pt-6 ${gutterX()}`} style={{ pointerEvents: "box-none" }}>
                <View class="flex-row items-center" style={{ pointerEvents: "box-none" }}>
                  <If when={onBack()}>
                    {(goBack) => <IconButton icon="back" label={t("common.back")} variant="glass" onPress={() => goBack()()} />}
                  </If>
                </View>
                <View class="flex-row items-center gap-2" style={{ pointerEvents: "box-none" }}>
                  {props.actions}
                </View>
              </View>
            </If>
          </If>
        </If>
      </View>
    );

    if (inTabPane) return content;

    return (
      <NavPage
        title={props.title}
        headerVisible={false}
        animation="none"
        statusBar={TV_STATUS_BAR}
        android={{ supportedOrientations: TV_ORIENTATIONS }}
        popOnBack={props.popOnBack}
        onBackPress={props.onBackPress}
      >
        {content}
      </NavPage>
    );
  }

  /** The back button on phone/tablet, omitted on a tablet Settings column's depth-1 root page. */
  const onBack = () => (paneRoot ? undefined : props.onBack);
  return (
    <NavPage
      title={props.title}
      headerVisible={false}
      animation={paneRoot ? "none" : undefined}
      popOnBack={props.popOnBack}
      onBackPress={props.onBackPress}
    >
      <View class="flex-1 bg-background">
        <If when={bar() !== "bare"} else={props.children}>
          <If
            when={bar() === "overlay"}
            else={
              <View class="flex-1 pt-[env(safe-area-inset-top)]">
                <If when={bar() === "standard"}>
                  <TopBar title={props.title} onBack={onBack()} actions={props.actions} />
                </If>
                <View class="flex-1">{props.children}</View>
              </View>
            }
          >
            {props.children}
            {/* A gradient scrim under the status bar: its text stays readable while content scrolls beneath it */}
            <View
              class="absolute inset-x-0 top-0 pt-[env(safe-area-inset-top)] pb-3 bg-linear-to-b from-background/80 to-transparent"
              style={{ pointerEvents: "none" }}
            />
            <View class="absolute inset-x-0 top-0 pt-[env(safe-area-inset-top)]" style={{ pointerEvents: "box-none" }}>
              <TopBar overlay onBack={onBack()} actions={props.actions} />
            </View>
          </If>
        </If>
      </View>
    </NavPage>
  );
}

/** Category header inside `DesktopSettings`'s right detail pane: bold 22pt title aligned to the 24pt column gutter with trailing actions (min-h-14 = 12 + 36 + 8 keeps zero vertical jump whether a 36pt action button is present or not). */
function DesktopPageHeader(props: { title: string; actions?: JSX.Element }) {
  return (
    <View class={`min-h-14 flex-row items-center justify-between ${GAP.element} pt-3 pb-2 ${PAD_X.section}`}>
      <Text role="header" class="min-w-0 flex-1 text-[22px] leading-7 font-bold text-foreground line-clamp-1">
        {props.title}
      </Text>
      <If when={props.actions}>
        {(actions) => <View class={`flex-none flex-row items-center ${LAYOUT_SPACE.actionRow}`}>{actions()}</View>}
      </If>
    </View>
  );
}

/** 10-foot TV page header: overscan-safe top spacing, optional focusable Back button on pushed routes, bold title, and trailing actions. */
function TvPageHeader(props: { title: string; onBack?: () => void; actions?: JSX.Element; inSettings: boolean }) {
  return (
    <View
      testID="tv-page-header"
      class={`min-h-16 flex-row items-center justify-between ${GAP.element} pt-6 pb-2 ${props.inSettings ? PAD_X.section : gutterX()}`}
    >
      <View class={`min-w-0 flex-1 flex-row items-center ${GAP.element}`}>
        <If when={props.onBack}>
          {(goBack) => <IconButton icon="back" label={t("common.back")} variant="ghost" onPress={() => goBack()()} />}
        </If>
        <Text role="header" class="min-w-0 flex-1 text-[24px] leading-8 font-bold text-foreground line-clamp-1">
          {props.title}
        </Text>
      </View>
      <If when={props.actions}>
        {(actions) => <View class={`flex-none flex-row items-center ${LAYOUT_SPACE.actionRow}`}>{actions()}</View>}
      </If>
    </View>
  );
}

/**
 * Phone/tablet top bar: 56 points tall, the back button on the left, the actions on the right and the title centered between them.
 */
function TopBar(props: { overlay?: boolean; title?: string; onBack?: () => void; actions?: JSX.Element }) {
  return (
    <View class={`min-h-14 flex-row items-center gap-2 ${props.overlay ? "px-4" : "px-2"}`} style={{ pointerEvents: "box-none" }}>
      <View class="min-w-11 flex-none flex-row items-center" style={{ pointerEvents: "box-none" }}>
        <If when={props.onBack}>
          {(onBack) => <IconButton icon="back" label={t("common.back")} variant={props.overlay ? "glass" : "ghost"} onPress={() => onBack()()} />}
        </If>
      </View>
      <View class="min-w-0 flex-1 items-center justify-center" style={{ pointerEvents: "none" }}>
        <If when={props.title}>
          {(title) => <Text role="header" class="text-[17px] font-semibold text-foreground line-clamp-1">{title()}</Text>}
        </If>
      </View>
      <View class="min-w-11 flex-none flex-row items-center justify-end gap-1" style={{ pointerEvents: "box-none" }}>
        {props.actions}
      </View>
    </View>
  );
}

/**
 * Reactive bottom keyboard clearance (points) for `<PageBody>`'s `<Scroll>` viewport.
 * Desktop and 10-foot TV never shrink for a soft keyboard; phone and tablet move `<Scroll>`'s
 * bottom edge to the top of the IME so Android's `Mounter.keyboardSettled()` measures zero
 * remaining overlap (zero double-padding) while bottom form fields and buttons scroll cleanly clear.
 */
export function pageBodyKeyboardInset(form: FormFactor, keyboardHeight: number): number {
  if (form === "desktop" || form === "tv") return 0;
  return Math.max(0, keyboardHeight);
}

/**
 * Scrollable body for list and form pages:
 * - Desktop & TV: left-aligned (`max-w-[760px]`) sharing the exact content gutter spine (`px-6 pt-2` inside Settings, `gutterX() pt-3` otherwise).
 * - Phone/tablet: 16pt horizontal padding centered into at most 720pt on tablet, lifting its scroll viewport above the soft keyboard.
 */
export function PageBody(props: { children: JSX.Element; class?: string; keyboardDismiss?: boolean }) {
  const desktop = FORM === "desktop";
  const tv = isTv();
  const chrome = desktop || tv ? DesktopChrome() : null;
  const padClass = desktop
    ? chrome?.inSettings
      ? `${PAD_X.section} pt-2`
      : `${GUTTER_X} pt-3`
    : tv
      ? chrome?.inSettings
        ? `${PAD_X.section} pt-2`
        : `${gutterX()} pt-3`
      : `${PAD_X.container} pt-4`;
  const widthClass = desktop ? READABLE : readableClass();
  const keyboardInset = () => (desktop ? 0 : pageBodyKeyboardInset(activeForm(), keyboardFrame().height));
  return (
    <Scroll
      class="flex-1"
      style={keyboardInset() > 0 ? { marginBottom: keyboardInset() } : undefined}
      scrollbar={desktop}
      keyboardShouldPersistTaps={TAP_THROUGH}
      keyboardDismissMode={props.keyboardDismiss ? "on-drag" : undefined}
    >
      <View
        class={`${widthClass} ${padClass} ${PAGE_END} ${props.class ?? LAYOUT_SPACE.pageSections}`}
        style={keyboardInset() > 0 ? { paddingBottom: SPACE.section } : undefined}
      >
        {props.children}
      </View>
    </Scroll>
  );
}
