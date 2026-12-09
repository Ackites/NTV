// The horizontal rows of the other layouts: category tiles, people and images.
import { Scroll, Text, View } from "nsh";
import type { MediaDetail, Person, Tile } from "ntv-native";
import { Artwork, createLightboxPrefix, GUTTER_X, ICON_NAMES, type IconName, LightboxImage, SectionHeader, TABLET } from "../../ui";
import { CategoryTile, type TileLook } from "../MediaTiles";
import { t } from "../../lib/i18n";

/** The category tiles' gradient colors, rotating by position. */
const GRADIENTS = [
  "bg-linear-to-br from-tile-orange to-tile-red",
  "bg-linear-to-br from-tile-blue to-tile-teal",
  "bg-linear-to-br from-tile-pink to-tile-purple",
  "bg-linear-to-br from-tile-red to-tile-pink",
  "bg-linear-to-br from-tile-green to-tile-teal",
  "bg-linear-to-br from-tile-purple to-tile-indigo",
];

/** The width of a category tile, an avatar and a landscape image, one step wider on a tablet. */
const TILE = TABLET ? "w-44" : "w-36";
const AVATAR = TABLET ? "w-24" : "w-20";
const IMAGE = TABLET ? "w-80" : "w-60";

/** Used in rotation when a plugin gives no icon or one the framework does not recognize. */
const FALLBACK_ICONS: IconName[] = ["film", "clapper", "tv", "sparkles", "globe", "heart"];

const ICON_SET: ReadonlySet<string> = new Set(ICON_NAMES);
const isIconName = (name: string | null | undefined): name is IconName => !!name && ICON_SET.has(name);

/** The look of category tile i: the colors rotate by position and the icon is the plugin's. */
function lookOf(tile: Tile, i: number): TileLook {
  return {
    gradient: GRADIENTS[i % GRADIENTS.length],
    icon: isIconName(tile.icon) ? tile.icon : FALLBACK_ICONS[i % FALLBACK_ICONS.length],
  };
}

/** A row of colored category tiles, a tap opening the ranking the tile points at. */
export function TileRow(props: { title: string; tiles: readonly Tile[]; onOpen: (tile: Tile) => void }) {
  return (
    <View class="gap-3">
      <SectionHeader title={props.title} />
      <Scroll horizontal scrollbar={false} contentClass={`flex-row gap-3 ${GUTTER_X}`}>
        <Each of={props.tiles} key={(tile) => tile.list}>
          {(tile, i) => (
            <CategoryTile
              title={tile().title}
              look={lookOf(tile(), i())}
              class={TILE}
              onPress={() => props.onOpen(tile())}
            />
          )}
        </Each>
      </Scroll>
    </View>
  );
}

/** A detail's credits: the directors first (unlabeled ones counting as directors) and then the cast. */
export const creditsOf = (detail: MediaDetail): Person[] => [
  ...detail.directors.map((p) => ({ ...p, role: p.role ?? t("sections.director") })),
  ...detail.cast,
];

/** A row of people: round avatars with the name and role below. */
export function PeopleRow(props: { title: string; people: readonly Person[]; referer: string | null }) {
  return (
    <View class="gap-3">
      <SectionHeader title={props.title} />
      <Scroll horizontal scrollbar={false} contentClass={`flex-row gap-4 ${GUTTER_X}`}>
        <Each of={props.people} key={(p, i) => `${p.name}-${i}`}>
          {(person) => (
            <View class={`${AVATAR} items-center gap-1.5`}>
              <Artwork src={person().avatar} referer={props.referer} ratio={1} class={`${AVATAR} rounded-full`} />
              <Text class="text-[13px] text-foreground text-center line-clamp-1">{person().name}</Text>
              <Text class="text-[11px] text-muted-foreground text-center line-clamp-1">{person().role ?? " "}</Text>
            </View>
          )}
        </Each>
      </Scroll>
    </View>
  );
}

/** A row of landscape images (16:9), each tapping through to the shared-bounds lightbox. */
export function ImageRow(props: { title: string; images: readonly string[]; referer: string | null }) {
  const prefix = createLightboxPrefix();
  return (
    <View class="gap-3">
      <SectionHeader title={props.title} />
      <Scroll horizontal scrollbar={false} contentClass={`flex-row gap-3 ${GUTTER_X}`}>
        <Each of={props.images} key={(src, i) => `${src}-${i}`}>
          {(_, i) => (
            <LightboxImage
              images={props.images}
              index={i()}
              referer={props.referer}
              prefix={prefix}
              ratio={16 / 9}
              accessibilityLabel={t("sections.image_item", { title: props.title, index: i() + 1, total: props.images.length })}
              class={IMAGE}
            />
          )}
        </Each>
      </Scroll>
    </View>
  );
}
