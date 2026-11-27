// The horizontal rows of the other layouts: category tiles, people and images.
import { Scroll, Text, View } from "nsh";
import type { Person, Tile } from "ntv-native";
import { isTablet } from "../../lib/device";
import { Artwork, ICON_NAMES, type IconName, SectionHeader } from "../../ui";
import { CategoryTile, type TileLook } from "../MediaTiles";

/** The category tiles' gradient colors, rotating by position. */
const GRADIENTS = [
  "bg-linear-to-br from-tile-orange to-tile-red",
  "bg-linear-to-br from-tile-blue to-tile-teal",
  "bg-linear-to-br from-tile-pink to-tile-purple",
  "bg-linear-to-br from-tile-red to-tile-pink",
  "bg-linear-to-br from-tile-green to-tile-teal",
  "bg-linear-to-br from-tile-purple to-tile-indigo",
];

/** Used in rotation when a plugin gives no icon or one the framework does not recognize. */
const FALLBACK_ICONS: IconName[] = ["film", "clapper", "tv", "sparkles", "globe", "heart"];

const isIconName = (name: string | null | undefined): name is IconName => !!name && (ICON_NAMES as string[]).includes(name);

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
      <Scroll horizontal scrollbar={false} contentClass="flex-row gap-3 px-4">
        <Each of={props.tiles as Tile[]} key={(t) => t.list}>
          {(tile, i) => (
            <CategoryTile
              title={tile().title}
              look={lookOf(tile(), i())}
              class={isTablet ? "w-48" : "w-36"}
              onPress={() => props.onOpen(tile())}
            />
          )}
        </Each>
      </Scroll>
    </View>
  );
}

/** A row of people: round avatars with the name and role below. */
export function PeopleRow(props: { title: string; people: readonly Person[]; referer: string | null }) {
  return (
    <View class="gap-3">
      <SectionHeader title={props.title} />
      <Scroll horizontal scrollbar={false} contentClass="flex-row gap-4 px-4">
        <Each of={props.people as Person[]} key={(p, i) => `${p.name}-${i}`}>
          {(person) => (
            <View class="w-20 items-center gap-1.5">
              <Artwork src={person().avatar} referer={props.referer} ratio={1} class="w-20 rounded-full" />
              <Text class="text-[13px] text-foreground text-center line-clamp-1">{person().name}</Text>
              <Text class="text-[11px] text-muted-foreground text-center line-clamp-1">{person().role ?? " "}</Text>
            </View>
          )}
        </Each>
      </Scroll>
    </View>
  );
}

/** A row of landscape images (16:9). */
export function ImageRow(props: { title: string; images: readonly string[]; referer: string | null }) {
  return (
    <View class="gap-3">
      <SectionHeader title={props.title} />
      <Scroll horizontal scrollbar={false} contentClass="flex-row gap-3 px-4">
        <Each of={props.images as string[]}>
          {(src) => <Artwork src={src()} referer={props.referer} ratio={16 / 9} class="w-60 rounded-(--radius-artwork)" />}
        </Each>
      </Scroll>
    </View>
  );
}
