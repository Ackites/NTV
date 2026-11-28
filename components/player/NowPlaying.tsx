// plus the ambient backdrop filling the page behind (a still or poster heavily blurred and darkened, fading into the page's base color) so the playback page is more than a black block with text.
import { Text, View } from "nsh";
import { refererFor } from "../../store/plugins";
import type { MediaSnapshot } from "../../store/snapshot";
import { Artwork, GUTTER_X, TABLET } from "../../ui";
import { mediaCaption } from "../MediaTiles";

/** The poster width: w-20 on a phone and w-24 on a tablet. */
const POSTER = TABLET ? "w-24" : "w-20";

export function NowPlaying(props: {
  media: MediaSnapshot;
  /** "The playback source · the episode name". */
  subtitle: string;
}) {
  const meta = () => mediaCaption(props.media);
  return (
    <View class={`flex-row items-end gap-4 ${GUTTER_X}`}>
      <View class={POSTER}>
        <Artwork
          src={props.media.poster}
          referer={refererFor(props.media.catalog)}
          ratio={2 / 3}
          class="w-full rounded-(--radius-artwork) border border-border"
        />
      </View>
      <View class="flex-1 gap-1.5">
        <Text role="header" class="text-[22px] leading-7 font-bold text-foreground line-clamp-2">
          {props.media.title}
        </Text>
        <Text class="text-[15px] text-foreground/80 line-clamp-1">{props.subtitle}</Text>
        <If when={meta()}>{(text) => <Text class="text-[13px] text-muted-foreground line-clamp-1">{text()}</Text>}</If>
      </View>
    </View>
  );
}

/**
 * The ambient backdrop: a still (or a poster without one) heavily blurred and spread faintly over the page, fading down into the page's base color. Purely decorative, taking no taps.
 * It goes inside the area it fills and before the content.
 */
export function AmbientBackdrop(props: { media: MediaSnapshot }) {
  return (
    <View class="absolute inset-0" style={{ pointerEvents: "none" }} accessibilityElementsHidden>
      <Artwork
        src={props.media.backdrop ?? props.media.poster}
        referer={refererFor(props.media.catalog)}
        blur={40}
        class="absolute inset-0 opacity-50"
      />
      <View class="absolute inset-0 bg-linear-to-b from-background/30 via-background/80 to-background" />
    </View>
  );
}
