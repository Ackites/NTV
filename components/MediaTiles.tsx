// The media library's cards: portrait posters, landscape stills and colored category tiles. The images load through Artwork (possibly with a Referer).
// The corner radii come from the theme: radius-artwork for a poster and radius for a landscape card and a category tile.
import { Text, View } from "nsh";
import type { Media } from "ntv-native";
import { Artwork, FORM, GAP, GlassBackdrop, Icon, type IconName, LAYOUT_SPACE, Pressable, ProgressRing, TABULAR } from "../ui";
import { t } from "../lib/i18n";

/** The fields a card needs, satisfied both by a media library plugin's item (Media) and by a snapshot in the history or the favorites. */
export type TileMedia = Pick<Media, "title" | "poster" | "backdrop" | "year" | "rating"> & { subtitle?: string | null };

const POINTER_NONE = { pointerEvents: "none" } as const;

/** The caption under a card: the year and the rating (also used under the title on the playback page). */
export function mediaCaption(media: TileMedia): string {
  return [media.year, media.rating ? media.rating.toFixed(1) : null].filter(Boolean).join(" · ");
}

/**
 * A frosted glass round play button with a progress ring around it when there is progress. The size (square) comes from `class`.
 * A screen holds about a dozen of them and even under a shader theme only frosted glass is used (`GlassBackdrop frosted`, see ui/glass.tsx for why).
 */
function PlayBadge(props: { progress?: number; class: string; icon: "sm" | "lg"; stroke: number }) {
  return (
    <View class={`items-center justify-center rounded-full ${props.class}`} style={POINTER_NONE}>
      <GlassBackdrop frosted />
      <If when={(props.progress ?? 0) > 0}>
        <ProgressRing value={props.progress ?? 0} stroke={props.stroke} />
      </If>
      <Icon name="play" size={props.icon} />
    </View>
  );
}

/**
 * A media card: a rounded artwork box (`2:3` portrait poster by default, or `16:9` horizontal card when `aspect="landscape"`) with a thin border, the title below it and an optional caption line.
 * The width comes from the caller's `class`.
 * With watch progress a small play button with a progress ring sits at the artwork's bottom right.
 * selected (the one in use on the "选择播放源" page): a white tick on an accent colored disc at the top right (with a thin dark rim so it shows on light posters too)
 * and the caption below turns accent colored; both are overlays that do not change the layout. A screen reader reads "已选中".
 */
export function PosterTile(props: {
  media: TileMedia;
  referer: string | null;
  onPress: () => void;
  /** Artwork aspect ratio: `"poster"` (2:3 portrait, default) or `"landscape"` (16:9 horizontal). */
  aspect?: "poster" | "landscape";
  /** The caption under the title (such as the episode name in the playback history); only the title without one. */
  caption?: string;
  /** 0 to 1: the watch progress. */
  progress?: number;
  selected?: boolean;
  class?: string;
}) {
  const isLandscape = () => props.aspect === "landscape";
  const label = () => (props.selected ? t("common.selected_item", { name: props.media.title }) : props.media.title);
  return (
    <Pressable onPress={() => props.onPress()} accessibilityLabel={label()} class={`group/card ${GAP.compact} ${props.class ?? ""}`}>
      <Artwork
        src={props.media.poster}
        referer={props.referer}
        ratio={isLandscape() ? 16 / 9 : 2 / 3}
        hoverZoom
        class={`${isLandscape() ? "rounded-(--radius)" : "rounded-(--radius-artwork)"} border border-border`}
      >
        {/* No poster (a cloud drive video with only a file name): the title is drawn where the artwork would be */}
        <If when={!props.media.poster}>
          <View class="absolute inset-0 items-center justify-center p-3" style={POINTER_NONE}>
            <Text
              class={`text-center text-[15px] font-semibold text-muted-foreground ${isLandscape() ? "line-clamp-2" : "line-clamp-4"}`}
            >
              {props.media.title}
            </Text>
          </View>
        </If>
        <If when={(props.progress ?? 0) > 0}>
          <View class="absolute right-2 bottom-2" style={POINTER_NONE}>
            <PlayBadge progress={props.progress} class="size-8" icon="sm" stroke={2.5} />
          </View>
        </If>
        <If when={props.selected}>
          <View
            class="absolute top-2 right-2 size-6 items-center justify-center rounded-full border-[1.5px] border-player/40 bg-highlight"
            style={POINTER_NONE}
          >
            <Icon name="check" size="sm" tone="on-highlight" />
          </View>
        </If>
      </Artwork>
      <View class={LAYOUT_SPACE.titleLockup}>
        <Text class="text-[15px] text-foreground line-clamp-1">{props.media.title}</Text>
        <If when={props.caption}>
          {/* The caption carries the year and rating, or the remaining time while watching, so its digits are equal width */}
          {(caption) => (
            <Text
              class="text-[13px] line-clamp-1"
              style={TABULAR}
              classList={{ "text-highlight": !!props.selected, "text-muted-foreground": !props.selected }}
            >
              {caption()}
            </Text>
          )}
        </If>
      </View>
    </Pressable>
  );
}

/**
 * A landscape still card: 16:9 with a frosted glass play button in the middle and the title and caption below (the home page's first row). A cropped poster stands in for a missing still.
 * With watch progress (continue watching) the play button gets a progress ring.
 */
export function BackdropTile(props: {
  media: TileMedia;
  /** The caption under the title; without one the short subtitle, or the year and the rating. */
  caption?: string;
  referer: string | null;
  onPress: () => void;
  /** 0 to 1: the watch progress (the ring around the play button). */
  progress?: number;
  class?: string;
}) {
  return (
    <Pressable onPress={() => props.onPress()} accessibilityLabel={props.media.title} class={`group/card gap-2 ${props.class ?? ""}`}>
      <Artwork
        src={props.media.backdrop ?? props.media.poster}
        referer={props.referer}
        ratio={16 / 9}
        hoverZoom
        class="rounded-(--radius)"
      >
        <View class="absolute inset-0 items-center justify-center" style={POINTER_NONE}>
          <PlayBadge progress={props.progress} class="size-14" icon="lg" stroke={3} />
        </View>
      </Artwork>
      <View class={LAYOUT_SPACE.titleLockup}>
        <Text class="text-[15px] text-foreground line-clamp-1">{props.media.title}</Text>
        <Text class="text-[13px] text-muted-foreground line-clamp-1" style={TABULAR}>
          {props.caption ?? (props.media.subtitle && props.media.subtitle.length <= 12 ? props.media.subtitle : mediaCaption(props.media) || " ")}
        </Text>
      </View>
    </Pressable>
  );
}

/** A category tile's colors (both ends of the gradient) and its icon. */
export interface TileLook {
  gradient: string;
  icon: IconName;
}

/** The height of a category tile's block, one step taller with the width on tablet and desktop. */
const CATEGORY_HEIGHT = FORM === "phone" ? "h-[86px]" : "h-24";

/** A category tile: a colored gradient rounded block with a white icon and its name below (the "收藏" row). */
export function CategoryTile(props: { title: string; look: TileLook; onPress: () => void; class?: string }) {
  return (
    <Pressable onPress={() => props.onPress()} accessibilityLabel={props.title} class={`${GAP.compact} ${props.class ?? ""}`}>
      <View class={`${CATEGORY_HEIGHT} items-center justify-center rounded-(--radius) ${props.look.gradient}`}>
        <Icon name={props.look.icon} size="xl" tone="on-scrim" />
      </View>
      <Text class="text-[15px] text-foreground line-clamp-1">{props.title}</Text>
    </Pressable>
  );
}
