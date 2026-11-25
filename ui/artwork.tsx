// A media image (poster, still, avatar): a dark grey placeholder until it loads, then filling and cropped; an image needing a Referer loads through lib/remote-image.
// The size, ratio and corner radius come from the caller's `class` / `ratio` and `children` stack over the image (the play button, the progress bar, a gradient).
import { Image, type JSX, resource, View } from "nsh";
import { imageSource } from "../lib/remote-image";

export function Artwork(props: {
  src?: string | null;
  referer?: string | null;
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
      class={`overflow-hidden bg-card ${props.class ?? ""}`}
      style={props.ratio ? { aspectRatio: props.ratio } : undefined}
    >
      <If when={props.src && loaded()}>
        {(url) => <Image src={url()} class="absolute inset-0 size-full" style={{ objectFit: "cover" }} />}
      </If>
      {props.children}
    </View>
  );
}
