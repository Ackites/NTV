// The media library's cards: portrait posters, landscape stills and colored category tiles. The images load through Artwork (possibly with a Referer).
import { Text, View } from "nsh";
import type { Media } from "ntv-native";
import { Artwork, GLASS_CLASS, GLASS_STYLE, Icon, type IconName, Pressable } from "../ui";

export type TileMedia = Pick<Media, "title" | "poster" | "backdrop" | "year" | "rating"> & { subtitle?: string | null };

export function mediaCaption(media: TileMedia): string {
  return [media.year, media.rating ? media.rating.toFixed(1) : null].filter(Boolean).join(" · ");
}

export function PosterTile(props: { media: TileMedia; referer: string | null; onPress: () => void; class?: string }) {
  return (
    <Pressable onPress={() => props.onPress()} accessibilityLabel={props.media.title} class={`gap-1.5 ${props.class ?? ""}`}>
      <Artwork
        src={props.media.poster}
        referer={props.referer}
        ratio={2 / 3}
        class="rounded-[10px] border border-border"
      />
      <View class="gap-0.5">
        <Text class="text-[15px] text-foreground line-clamp-1">{props.media.title}</Text>
        <Text class="text-[13px] text-muted-foreground line-clamp-1">{mediaCaption(props.media) || " "}</Text>
      </View>
    </Pressable>
  );
}

export function BackdropTile(props: {
  media: TileMedia;
  /** The caption under the title; without one the short subtitle, or the year and the rating. */
  caption?: string;
  referer: string | null;
  onPress: () => void;
  progress?: number;
  class?: string;
}) {
  return (
    <Pressable onPress={() => props.onPress()} accessibilityLabel={props.media.title} class={`gap-2 ${props.class ?? ""}`}>
      <Artwork
        src={props.media.backdrop ?? props.media.poster}
        referer={props.referer}
        ratio={16 / 9}
        class="rounded-[12px]"
      >
        <View class="absolute inset-0 items-center justify-center" style={{ pointerEvents: "none" }}>
          <View class={`size-14 items-center justify-center rounded-full ${GLASS_CLASS}`} style={GLASS_STYLE}>
            <Icon name="play" size="lg" />
          </View>
        </View>
        <If when={(props.progress ?? 0) > 0}>
          <View class="absolute inset-x-0 bottom-0 h-1 bg-foreground/25">
            <View class="h-full bg-highlight" style={{ width: `${Math.min(1, props.progress ?? 0) * 100}%` }} />
          </View>
        </If>
      </Artwork>
      <View class="gap-0.5">
        <Text class="text-[15px] text-foreground line-clamp-1">{props.media.title}</Text>
        <Text class="text-[13px] text-muted-foreground line-clamp-1">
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

/** A category tile: a colored gradient rounded block with a white icon and its name below (the "收藏" row). */
export function CategoryTile(props: { title: string; look: TileLook; onPress: () => void; class?: string }) {
  return (
    <Pressable onPress={() => props.onPress()} accessibilityLabel={props.title} class={`gap-1.5 ${props.class ?? ""}`}>
      <View class={`h-[86px] items-center justify-center rounded-[14px] ${props.look.gradient}`}>
        <Icon name={props.look.icon} size="xl" />
      </View>
      <Text class="text-[15px] text-foreground line-clamp-1">{props.title}</Text>
    </Pressable>
  );
}
