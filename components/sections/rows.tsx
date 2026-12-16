// The horizontal rows of the other layouts: category tiles, people and images.
import { computed, Text, View } from "nsh";
import type { MediaDetail, Person, Tile } from "ntv-native";
import { t } from "../../lib/i18n";
import { activeForm, Artwork, createLightboxPrefix, GAP, gutterX, ICON_NAMES, type IconName, LAYOUT_SPACE, LightboxImage, PAD_X, PAD_Y, SectionHeader } from "../../ui";
import { ScrollRow } from "../MediaRow";
import { CategoryTile, type TileLook } from "../MediaTiles";

const GRADIENTS = [
  "bg-linear-to-br from-tile-orange to-tile-red",
  "bg-linear-to-br from-tile-blue to-tile-teal",
  "bg-linear-to-br from-tile-pink to-tile-purple",
  "bg-linear-to-br from-tile-red to-tile-pink",
  "bg-linear-to-br from-tile-green to-tile-teal",
  "bg-linear-to-br from-tile-purple to-tile-indigo",
];

const tileWidthClass = () => (activeForm() === "phone" ? "w-36" : "w-44");
const avatarWidthClass = () => (activeForm() === "phone" ? "w-20" : "w-24");
const imageWidthClass = () => (activeForm() === "phone" ? "w-60" : "w-80");

const FALLBACK_ICONS: IconName[] = ["film", "clapper", "tv", "sparkles", "globe", "heart"];
const ICON_SET: ReadonlySet<string> = new Set(ICON_NAMES);
const isIconName = (name: string | null | undefined): name is IconName => !!name && ICON_SET.has(name);

function lookOf(tile: Tile, i: number): TileLook {
  return {
    gradient: GRADIENTS[i % GRADIENTS.length],
    icon: isIconName(tile.icon) ? tile.icon : FALLBACK_ICONS[i % FALLBACK_ICONS.length],
  };
}

/** A row of colored category tiles, a tap opening the ranking the tile points at. */
export function TileRow(props: { title: string; tiles: readonly Tile[]; onOpen: (tile: Tile) => void }) {
  const tileClass = tileWidthClass();
  return (
    <ScrollRow title={props.title}>
      <Each of={props.tiles} key={(tile) => tile.list}>
        {(tile, i) => (
          <CategoryTile title={tile().title} look={lookOf(tile(), i())} class={tileClass} onPress={() => props.onOpen(tile())} />
        )}
      </Each>
    </ScrollRow>
  );
}

/** A detail's credits: directors first (unlabeled ones counting as directors) and then the cast. */
export const creditsOf = (detail: MediaDetail): Person[] => [
  ...detail.directors.map((p) => ({ ...p, role: p.role ?? t("sections.director") })),
  ...detail.cast,
];

/** Reports whether at least one person in a section carries a non-empty avatar URL. */
export const hasPeopleAvatars = (people: readonly Person[]): boolean =>
  people.some((p) => Boolean(p.avatar?.trim()));

/**
 * A people section: renders the horizontal avatar-card row when at least one person has an avatar,
 * or a compact wrapped row of theme-tokenized name/role pills when all people are photo-less.
 */
export function PeopleRow(props: { title: string; people: readonly Person[]; referer: string | null }) {
  const hasAvatars = computed(() => hasPeopleAvatars(props.people));
  const avatarClass = avatarWidthClass();
  return (
    <If
      when={hasAvatars()}
      else={
        <View testID="people-chips" class="gap-3">
          <SectionHeader title={props.title} />
          <View class={`flex-row flex-wrap gap-2 ${gutterX()}`}>
            <Each of={props.people} key={(p, i) => `${p.name}-${i}`}>
              {(person, i) => (
                <View
                  testID={`people-chip-${i()}`}
                  class={`max-w-full flex-row items-center ${GAP.tight} rounded-full bg-secondary ${PAD_X.element} ${PAD_Y.tight}`}
                >
                  <Text class="shrink text-[13px] font-medium text-foreground line-clamp-1">{person().name}</Text>
                  <If when={person().role?.trim()}>
                    {(role) => (
                      <Text class="shrink text-[12px] text-muted-foreground line-clamp-1">{`· ${role()}`}</Text>
                    )}
                  </If>
                </View>
              )}
            </Each>
          </View>
        </View>
      }
    >
      <View testID="people-avatars">
        <ScrollRow title={props.title} gap="gap-4">
          <Each of={props.people} key={(p, i) => `${p.name}-${i}`}>
            {(person, i) => (
              <View testID={`people-avatar-${i()}`} class={`${avatarClass} items-center ${GAP.compact}`}>
                <Artwork src={person().avatar} referer={props.referer} ratio={1} class={`${avatarClass} rounded-full border border-border`} />
                <View class={`w-full items-center ${LAYOUT_SPACE.titleLockup}`}>
                  <Text class="text-[13px] text-foreground text-center line-clamp-1">{person().name}</Text>
                  <Text class="text-[11px] text-muted-foreground text-center line-clamp-1">{person().role ?? " "}</Text>
                </View>
              </View>
            )}
          </Each>
        </ScrollRow>
      </View>
    </If>
  );
}

/** A row of landscape images (16:9), each tapping through to the shared-bounds lightbox. */
export function ImageRow(props: { title: string; images: readonly string[]; referer: string | null }) {
  const prefix = createLightboxPrefix();
  const imageClass = imageWidthClass();
  return (
    <ScrollRow title={props.title}>
      <Each of={props.images} key={(src, i) => `${src}-${i}`}>
        {(_, i) => (
          <LightboxImage
            images={props.images}
            index={i()}
            referer={props.referer}
            prefix={prefix}
            ratio={16 / 9}
            accessibilityLabel={t("sections.image_item", { title: props.title, index: i() + 1, total: props.images.length })}
            class={imageClass}
          />
        )}
      </Each>
    </ScrollRow>
  );
}
