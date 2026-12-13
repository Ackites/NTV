// One section a plugin provides (Section in domain/section): drawn by a component chosen from its layout. Shared by the home and detail pages, filling the page width.
// A media layout (hero, posters, backdrops) with a list fetches page 1 on demand and its heading opens the ranking page, while items given directly are drawn as they are.
// Built-in sections (the detail page's synopsis, cast and so on) do not come through here and the detail page draws them itself.
import { effect, resource } from "nsh";
import type { Section } from "ntv-native";
import { errorMessage } from "../../lib/error";
import { nav } from "../../nav";
import { fetchList } from "../../store/catalog";
import { imageReferer, type Plugin } from "../../store/plugins";
import { BackdropRow, MediaRow } from "../MediaRow";
import { ImageRow, PeopleRow, TileRow } from "./rows";
import { FactList, TextBlock } from "./text";

export function SectionBlock(props: {
  plugin: Plugin;
  section: Section;
  /** hero draws large cards (the home page's first row); without it hero draws a row of small landscape cards. */
  wide?: boolean;
  /** A user-initiated channel refresh also renews the first pages of list-backed sections. */
  refreshList?: boolean;
  onRefreshError?: (error: unknown) => void;
  /** A failed or empty on-demand load hides the whole section (the detail page); without it "这一排加载失败" and a retry show (the home page). */
  quiet?: boolean;
}) {
  const openList = (listId: string, title: string) =>
    nav.push({ name: "media-list", catalog: props.plugin.manifest.id, listId, title });
  const referer = imageReferer(props.plugin);
  switch (props.section.layout) {
    case "hero":
    case "posters":
    case "backdrops":
      return <MediaSection plugin={props.plugin} section={props.section} onRefreshError={props.onRefreshError} wide={props.wide} refreshList={props.refreshList} quiet={props.quiet} onMore={openList} />;
    case "tiles":
      return <TileRow title={props.section.title} tiles={props.section.tiles} onOpen={(tile) => openList(tile.list, tile.title)} />;
    case "people":
      return <PeopleRow title={props.section.title} people={props.section.people} referer={referer} />;
    case "images":
      return <ImageRow title={props.section.title} images={props.section.images} referer={referer} />;
    case "facts":
      return <FactList title={props.section.title} facts={props.section.facts} />;
    case "text":
      return <TextBlock title={props.section.title} text={props.section.text ?? ""} />;
  }
}

/** A media layout: the items come from the section itself or from page 1 of a ranking fetched on demand. */
function MediaSection(props: {
  plugin: Plugin;
  section: Section;
  wide?: boolean;
  refreshList?: boolean;
  onRefreshError?: (error: unknown) => void;
  quiet?: boolean;
  onMore: (listId: string, title: string) => void;
}) {
  // Each successful channel refresh supplies a new section object, even when its ID is unchanged.
  // Resource retains the previous page in flight; the parent keys this row by list and layout.
  const listId = props.section.list;
  const page = resource(
    () => listId ? props.section : null,
    (section, { signal, refetching }) =>
      fetchList(props.plugin, section.list!, 1, signal, { bypass: refetching || props.refreshList }).catch((e) => {
        if (!signal.aborted) console.warn(`loading the section ${section.title} failed: ${errorMessage(e)}`);
        throw e;
      }),
  );
  const items = () => (listId ? page()?.items : props.section.media);
  const onMore = listId ? () => props.onMore(listId, props.section.title) : undefined;
  const retry = () => page.refetch();
  const keepItems = () => !!props.onRefreshError && !!page()?.items.length;
  const rowError = () => keepItems() ? undefined : page.error();
  if (props.onRefreshError) {
    effect(() => {
      if (page.state() === "errored" && keepItems()) props.onRefreshError?.(page.error());
    });
  }
  /** In quiet mode nothing shows on a failure or when empty. */
  const visible = () => !props.quiet || (!rowError() && (items()?.length ?? 1) > 0);
  return (
    <If when={visible()}>
      <If
        when={props.section.layout === "posters"}
        else={
          <BackdropRow
            title={props.section.title}
            plugin={props.plugin}
            items={items()}
            wide={props.wide && props.section.layout === "hero"}
            onMore={onMore}
            error={rowError()}
            onRetry={retry}
          />
        }
      >
        <MediaRow title={props.section.title} plugin={props.plugin} items={items()} onMore={onMore} error={rowError()} onRetry={retry} />
      </If>
    </If>
  );
}
