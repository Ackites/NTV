// The tablet's root page (standing in for the phone's three tabs): the home content fills the screen with a top bar floating over it (the tablet layout),
// the glass capsule search box on the left and "片库", "下载" (ringed with the overall progress while downloads run) and "我的" (a portrait opening the two column settings page pages/Settings) on the right.
//
// SearchField owns the expansion animation. Switch panes atomically so results never draw over a fading
// home screen and a rapid cancellation cannot replay an obsolete exit animation.
import { cleanup, signal, untracked, View } from "nsh";
import { BackHandler } from "nsh/mobile";
import { createUnifiedSearch, SearchResults } from "../../components/SearchResults";
import { nav, openSettings, rootStack } from "../../nav";
import { canDownloadMedia } from "../../store/capabilities";
import { primaryCatalog } from "../../store/catalog";
import { activeProgress, watchDownloads } from "../../store/downloads";
import { Button, GUTTER_X, IconButton, ProgressRing, SearchField } from "../../ui";
import { Home } from "../Home";
import { t } from "../../lib/i18n";

/** The height (points) of the top bar. */
const BAR = 64;


export function TabletHome(props: { onReady: () => void }) {
  const plugin = primaryCatalog();
  const search = createUnifiedSearch(plugin);
  const searching = signal(false);
  if (canDownloadMedia()) cleanup(watchDownloads());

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
      <View class="flex-1" classList={{ hidden: searching() }}>
        <Home onReady={props.onReady} topInset={BAR + 8} />
      </View>
      <If when={searching()}>
        <View class="absolute inset-0" style={{ paddingTop: BAR }}>
          <If when={search.keyword()}>
            <SearchResults search={search} tabBar />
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
              <If when={canDownloadMedia()}>
                <DownloadsButton />
              </If>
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
