// A media image (poster, still, avatar): a dark grey placeholder until it loads, then filling and cropped; an image needing a Referer loads through lib/remote-image.
// The size, ratio and corner radius come from the caller's `class` / `ratio` and `children` stack over the image (the play button, the progress bar, a gradient).
// The box always takes its final size before the image arrives (`ratio` or the caller's `class`), so a poster wall never reflows as pictures land, and the picture
// itself fades in over the placeholder (the platform's own fade, at the app's entrance duration) instead of snapping in: with a screen full of posters,
// snapping reads as the page flickering while they trickle in. The fade is native, so hundreds of images cost no JS.
import { Image, type JSX, reduceMotion, resource, View } from "nsh";
import { imageSource } from "../lib/remote-image";
import { DURATION } from "./motion";

export function Artwork(props: {
  src?: string | null;
  /** The Referer the image loads with (the plugin manifest's @imageReferer). */
  referer?: string | null;
  /** cover fills and crops, showing a dark grey placeholder until loaded (the default); contain shows the whole image on a transparent background (a title logo). */
  fit?: "cover" | "contain";
  /** Where the image sits in its box (CSS object-position, such as "left bottom"); centered by default. */
  position?: string;
  /** The blur radius (points) for use as an ambient backdrop (the playback page), where there is no dark grey placeholder and the box is transparent until loaded. */
  blur?: number;
  /** The aspect ratio, such as 2 / 3 for a poster and 16 / 9 for a still; `class` sets the size without one. */
  ratio?: number;
  children?: JSX.Element;
  /** Only for the layout and the corner radius (such as `w-28 rounded-(--radius)`). */
  class?: string;
}) {
  const loaded = resource(
    () => (props.src ? { src: props.src, referer: props.referer ?? null } : null),
    ({ src, referer }) => imageSource(src, referer),
  );
  return (
    <View
      class={`overflow-hidden ${props.fit === "contain" || props.blur ? "" : "bg-card"} ${props.class ?? ""}`}
      style={props.ratio ? { aspectRatio: props.ratio } : undefined}
    >
      <If when={props.src && loaded()}>
        {(url) => <Image
            src={url()}
            blurRadius={props.blur}
            fadeDuration={reduceMotion() ? 0 : DURATION.enter}
            class="absolute inset-0 size-full"
            style={{ objectFit: props.fit ?? "cover", objectPosition: props.position }}
          />}
      </If>
      {props.children}
    </View>
  );
}
