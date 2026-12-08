// The tablet's root page (standing in for the phone's three tabs): the home content fills the screen with a top bar floating over it (the tablet layout),
// the glass capsule search box on the left and "片库", "下载" (ringed with the overall progress while downloads run) and "我的" (a portrait opening the two column settings page pages/Settings) on the right.
//
// Searching has no page of its own: a tap on the search box expands it in place into a long input (ui/search-field's native layout animation), the buttons at the right become "取消" and the home page fades out,
// with the results (a poster grid) under the top bar once something is typed. "取消" or the back key collapses it, clearing the search and fading the home page back in at the same scroll position (it stays mounted throughout, only covered).
//
// The fade does not change the home page's opacity but covers it with the page's background color and changes that layer's opacity (for the same reason as TabPane in ui/tab-layout:
// a glass shader sampling the picture behind counts an ancestor's opacity and a transparent page makes the glass buttons inside flash black).
import { cleanup, createMotion, effect, signal, untracked, View } from "nsh";
import { BackHandler } from "nsh/mobile";
import { MediaGrid } from "../../components/MediaGrid";
import { createSearchFeed } from "../../components/search-feed";
import { nav, openSettings, rootStack } from "../../nav";
import { primaryCatalog } from "../../store/catalog";
import { activeProgress, watchDownloads } from "../../store/downloads";
import { imageReferer } from "../../store/plugins";
import { Button, ENTER, EXIT, GUTTER_X, IconButton, ProgressRing, SearchField } from "../../ui";
import { Home } from "../Home";
import { t } from "../../lib/i18n";

/** The height (points) of the top bar. */
const BAR = 64;


export function TabletHome(props: { onReady: () => void }) {
  const plugin = primaryCatalog();
  const search = createSearchFeed(plugin);
  const searching = signal(false);
  /** The home page is covered and no longer shown (once the fade out ends) and shown again before the fade back starts. */
  const homeHidden = signal(false);
  const curtain = createMotion({ initial: { opacity: 0 } });
  cleanup(watchDownloads());

  const expand = () => searching.set(true);
  /** Text was typed: it expands first when still collapsed (typing straight on a hardware keyboard). */
  const change = (value: string) => {
    if (!untracked(searching)) expand();
    search.change(value);
  };
  const collapse = () => {
    search.clear();
    searching.set(false);
  };

  // Expanding fades the home page out (hiding it afterwards) and collapsing shows it before fading back in
  let first = true;
  effect(() => {
    const on = searching();
    if (first) {
      first = false;
      return;
    }
    untracked(() => {
      if (on) {
        // The home page is leaving: the curtain comes up on the exit rhythm (shorter, easing in), getting it out of the way
        void curtain.play({ keyframes: { opacity: [0, 1] }, ...EXIT }).then(({ finished }) => {
          if (finished && searching()) homeHidden.set(true);
        });
      } else {
        // The home page is coming back: the curtain leaves on the entrance rhythm
        homeHidden.set(false);
        void curtain.play({ keyframes: { opacity: [1, 0] }, ...ENTER });
      }
    });
  });

  // The back key collapses an expanded search while the home page is on top (handing it to the navigation stack when a detail or another page covers it)
  cleanup(
    BackHandler.on("press", () => {
      if (!searching() || rootStack.routes().length > 1) return false;
      collapse();
      return true;
    }),
  );

  return (
    <View class="flex-1">
      <View class="flex-1" classList={{ hidden: homeHidden() }}>
        <Home onReady={props.onReady} topInset={BAR + 8} />
        <View
          class="absolute inset-0 bg-background"
          style={{ ...curtain.style, pointerEvents: "none" }}
          accessibilityElementsHidden
        />
      </View>
      <If when={searching()}>
        <View class="absolute inset-0" style={{ paddingTop: BAR }}>
          <If when={search.keyword()}>
            <MediaGrid
              catalog={plugin.manifest.id}
              referer={imageReferer(plugin)}
              feed={search.feed}
              emptyTitle={t("search.empty")}
              tabBar
            />
          </If>
        </View>
      </If>
      <TopBar
        draft={search.draft()}
        onChange={change}
        onSubmit={search.submit}
        searching={searching()}
        onExpand={expand}
        onCancel={collapse}
      />
    </View>
  );
}

/** The top bar floating over the content with a gradient from the page's base color to transparent behind it, so the buttons stay readable as content scrolls under. */
function TopBar(props: {
  draft: string;
  onChange: (value: string) => void;
  onSubmit: () => void;
  searching: boolean;
  onExpand: () => void;
  onCancel: () => void;
}) {
  return (
    <View class="absolute inset-x-0 top-0" style={{ pointerEvents: "box-none" }}>
      <View
        class="absolute inset-x-0 top-0 bg-linear-to-b from-background via-background/80 to-transparent"
        style={{ height: BAR + 16, pointerEvents: "none" }}
      />
      <View class={`flex-row items-center gap-3 ${GUTTER_X}`} style={{ height: BAR }}>
        <SearchField
          value={props.draft}
          onChange={props.onChange}
          onSubmit={props.onSubmit}
          expanded={props.searching}
          onExpand={props.onExpand}
          label={t("main.search")}
          placeholder={t("search.placeholder")}
          accessibilityLabel={t("search.label")}
        />
        <If
          when={props.searching}
          else={
            <>
              <View class="flex-1" />
              <IconButton icon="film" label={t("main.library")} variant="glass" onPress={() => nav.push({ name: "library" })} />
              <DownloadsButton />
              <IconButton icon="user" label={t("mine.title")} variant="glass" onPress={() => openSettings()} />
            </>
          }
        >
          <Button label={t("common.cancel")} variant="ghost" size="sm" onPress={props.onCancel} />
        </If>
      </View>
    </View>
  );
}

/** The download button opening the downloads page, ringed with the average progress of the running downloads. */
function DownloadsButton() {
  return (
    <View class="relative">
      <IconButton icon="download" label={t("mine.downloads")} variant="glass" onPress={() => nav.push({ name: "downloads" })} />
      <If when={activeProgress() !== null}>
        <View class="absolute -inset-1" style={{ pointerEvents: "none" }}>
          <ProgressRing value={activeProgress() ?? 0} stroke={2} />
        </View>
      </If>
    </View>
  );
}
