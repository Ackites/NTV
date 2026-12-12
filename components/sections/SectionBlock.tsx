// One section a plugin provides (Section in domain/section): drawn by a component chosen from its layout. Shared by the home and detail pages, filling the page width.
// A media layout (hero, posters, backdrops) with a list fetches page 1 on demand and its heading opens the ranking page, while items given directly are drawn as they are.
// Built-in sections (the detail page's synopsis, cast and so on) do not come through here and the detail page draws them itself.
import { resource } from "nsh";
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
  /** A failed or empty on-demand load hides the whole section (the detail page); without it "这一排加载失败" and a retry show (the home page). */
  quiet?: boolean;
}) {
  const s = props.section;
  const openList = (listId: string, title: string) =>
    nav.push({ name: "media-list", catalog: props.plugin.manifest.id, listId, title });
  const referer = imageReferer(props.plugin);
  switch (s.layout) {
    case "hero":
    case "posters":
    case "backdrops":
      return <MediaSection plugin={props.plugin} section={s} wide={props.wide} refreshList={props.refreshList} quiet={props.quiet} onMore={openList} />;
    case "tiles":
      return <TileRow title={s.title} tiles={s.tiles} onOpen={(tile) => openList(tile.list, tile.title)} />;
    case "people":
      return <PeopleRow title={s.title} people={s.people} referer={referer} />;
    case "images":
      return <ImageRow title={s.title} images={s.images} referer={referer} />;
    case "facts":
      return <FactList title={s.title} facts={s.facts} />;
    case "text":
      return <TextBlock title={s.title} text={s.text ?? ""} />;
  }
}

/** A media layout: the items come from the section itself or from page 1 of a ranking fetched on demand. */
function MediaSection(props: {
  plugin: Plugin;
  section: Section;
  wide?: boolean;
  refreshList?: boolean;
  quiet?: boolean;
  onMore: (listId: string, title: string) => void;
}) {
  const s = props.section;
  const listId = s.list ?? null;
  const page = resource(
    () => listId,
    (id, { signal }) =>
      fetchList(props.plugin, id, 1, signal, { bypass: props.refreshList }).catch((e) => {
        console.warn(`loading the section ${s.title} failed: ${errorMessage(e)}`);
        throw e;
      }),
  );
  const items = () => (listId ? page()?.items : s.media);
  const onMore = listId ? () => props.onMore(listId, s.title) : undefined;
  const retry = () => page.refetch();
  /** In quiet mode nothing shows on a failure or when empty. */
  const visible = () => !props.quiet || (!page.error() && (items()?.length ?? 1) > 0);
  return (
    <If when={visible()}>
      <If
        when={s.layout === "posters"}
        else={
          <BackdropRow
            title={s.title}
            plugin={props.plugin}
            items={items()}
            wide={props.wide && s.layout === "hero"}
            onMore={onMore}
            error={page.error()}
            onRetry={retry}
          />
        }
      >
        <MediaRow title={s.title} plugin={props.plugin} items={items()} onMore={onMore} error={page.error()} onRetry={retry} />
      </If>
    </If>
  );
}
