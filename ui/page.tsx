// The page skeleton: the system title bar is hidden and replaced by a transparent top bar (a frosted glass back button on the left, the title between the two sides and frosted glass actions on the right).
// Every navigation stack page uses it rather than NavPage directly. List and form pages put their body in PageBody (centered into a readable width column on a tablet).
// The pages of a tablet's "我的" side column use PaneLevel: the column's first page has nothing to go back to and shows no back button.
import { type Accessor, context, type JSX, Scroll, Text, untracked, View } from "nsh";
import { NavPage } from "nsh/base";
import { IconButton } from "./button";
import { TAP_THROUGH } from "./interaction";
import { PAGE_END, READABLE } from "./layout";
import { t } from "../lib/i18n";

/** Provided outside a tablet's right-column NavStack (NavStack requires each route's outermost element to be a NavPage) so `Page` suppresses the back button on depth 1. */
export interface PaneLevel {
  depth: Accessor<number>;
}

export const PaneLevel = context<PaneLevel | null>(null);

export interface PageProps {
  /** The page title, shown in the top bar between the back button and the actions, and used as the name in the screen reader and the system's task switcher. */
  title: string;
  /** A back button is shown; usually `() => nav.pop()`. */
  onBack?: () => void;
  /** The right of the top bar: frosted glass icon buttons or actions. */
  actions?: JSX.Element;
  /**
   * standard: the top bar takes its space and the content starts below it;
   * overlay: the content fills the page (reaching under the status bar) with the top bar floating over it and showing no title (the detail page's large backdrop);
   * none: no top bar and the content starts below the status bar (a tab root page without a title);
   * bare: no top bar with the content filling the page and keeping clear of the status bar itself (the tablet's "我的" split page, whose column pages are navigation stack pages keeping clear of it on their own).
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
  /** The column's first page (the item picked on the left): there is no page to go back to and switching items replaces it without a transition (which would flash the column). It is the only page when created. */
  const paneRoot = pane !== null && untracked(pane.depth) === 1;
  /** The back button, which the column's first page does not have. */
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
              <TopBar onBack={onBack()} actions={props.actions} />
            </View>
          </If>
        </If>
      </View>
    </NavPage>
  );
}

/**
 * The top bar: 56 points tall, the back button on the left, the actions on the right and the title between them.
 * Both sides are at least one round button wide (44 points), so the title stays exactly centered on the usual pages
 * (a back button and at most one action) and, when the actions are wider than that, moves aside and clips rather
 * than ending up underneath them.
 */
function TopBar(props: { title?: string; onBack?: () => void; actions?: JSX.Element }) {
  return (
    <View class="h-14 flex-row items-center gap-2 px-4" style={{ pointerEvents: "box-none" }}>
      <View class="min-w-11 flex-none flex-row items-center" style={{ pointerEvents: "box-none" }}>
        <If when={props.onBack}>
          {(onBack) => <IconButton icon="back" label={t("common.back")} variant="glass" onPress={() => onBack()()} />}
        </If>
      </View>
      <View class="min-w-0 flex-1 items-center justify-center" style={{ pointerEvents: "none" }}>
        <If when={props.title}>
          {(title) => <Text class="text-[17px] font-semibold text-foreground line-clamp-1">{title()}</Text>}
        </If>
      </View>
      <View class="min-w-11 flex-none flex-row items-center justify-end gap-2" style={{ pointerEvents: "box-none" }}>
        {props.actions}
      </View>
    </View>
  );
}

/**
 * The body of list, form and explanatory pages: scrollable, 16 points around the content with PAGE_END after it and, on a tablet, centered into a column of 720 points at most
 * rather than stretching the grouped lists and inputs across the screen (as an iPad's settings page does). `class` only gives the content's spacing (gap-6 by default).
 */
export function PageBody(props: { children: JSX.Element; class?: string; keyboardDismiss?: boolean }) {
  return (
    <Scroll
      class="flex-1"
      scrollbar={false}
      keyboardShouldPersistTaps={TAP_THROUGH}
      keyboardDismissMode={props.keyboardDismiss ? "on-drag" : undefined}
    >
      <View class={`${READABLE} px-4 pt-4 ${PAGE_END} ${props.class ?? "gap-6"}`}>{props.children}</View>
    </Scroll>
  );
}
