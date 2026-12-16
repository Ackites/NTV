// The home page's skeleton while the media library plugin's sections are still loading: a section title over a row of large still cards, then two rows of posters,
// each placeholder the size of what replaces it (the hero card's width from media-rows, the poster tile's from MediaRow).
// The home page used to show a lone spinner in an empty screen here; the sections then arrived all at once and pushed it away. With the skeleton the page has its shape
// from the first frame and the rows fill in where they already are.
import { View } from "nsh";
import { BackdropSkeleton, GAP, GUTTER_X, PosterSkeleton, Skeleton } from "../../ui";
import { POSTER_TILE, wideWidth } from "../MediaRow";

/** A section title's placeholder: the 36 point tall header row with a bar where the 22 point title would be. */
function HeaderSkeleton() {
  return (
    <View class={`h-9 justify-center ${GUTTER_X}`}>
      <Skeleton class="h-5 w-32" round />
    </View>
  );
}

/** The first screen of the home page as placeholders: no taps, hidden from the screen reader (the page itself is announced as loading). */
export function SectionsSkeleton(props: { hero: boolean }) {
  return (
    <View class={GAP.section} accessibilityElementsHidden style={{ pointerEvents: "none" }}>
      <If when={props.hero}>
        <View class="gap-3">
          <HeaderSkeleton />
          <View class={`flex-row gap-3 overflow-hidden ${GUTTER_X}`}>
            <Each of={[0, 1]}>
              {() => (
                <View style={{ width: wideWidth() }}>
                  <BackdropSkeleton />
                </View>
              )}
            </Each>
          </View>
        </View>
      </If>
      <Each of={[0, 1]}>
        {() => (
          <View class="gap-3">
            <HeaderSkeleton />
            <View class={`flex-row gap-3 overflow-hidden ${GUTTER_X}`}>
              <Each of={[0, 1, 2, 3, 4, 5]}>{() => <PosterSkeleton class={POSTER_TILE} />}</Each>
            </View>
          </View>
        )}
      </Each>
    </View>
  );
}
