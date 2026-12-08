// The launch cover: a dark graphite background with the app's 96×96 logo in the middle, over everything in the app.
// The system splash screen has only the background color (nsh.json android.launchScreen.image is a transparent blank.png holding no logo):
// it is removed as soon as the app draws its first frame, before JS has mounted this cover, so a logo on it would
// leave a few empty frames (the logo vanishing and coming back, a flash). nsh offers no way to hold the system splash screen, so the logo is drawn only here.
// The sequence: the background, the logo fading in and then, once the home page is ready (hideLaunchCover), the logo growing slightly while the whole layer fades out to the home page already drawn, and then it unmounts.
// The exit waits for the fade in to finish so that even a fast home page does not just flash the logo, and motion lands at once where the system asks for reduced animation.
import { createMotion, effect, Image, signal, View } from "nsh";
import logo from "../assets/launch/logo@3x.png";
import { DURATION, EASE, ENTER } from "./motion";

/** Covering → leaving → unmounted, one way only. */
const phase = signal<"shown" | "leaving" | "gone">("shown");

/** The first screen is ready: it leaves (only the first call counts). */
export function hideLaunchCover() {
  if (phase() === "shown") phase.set("leaving");
}

/** Placed as the last child of the app's root view (drawn over every page). */
export function LaunchCover() {
  const layer = createMotion();
  const mark = createMotion({ initial: { opacity: 0 } });
  /** The logo is fully shown (or failed to load with nothing to wait for), which is when it may leave. */
  const markShown = signal(false);
  const showMark = () => {
    void mark.play({ keyframes: { opacity: [0, 1] }, ...ENTER }).then(() => markShown.set(true));
  };
  effect(() => {
    if (phase() !== "leaving" || !markShown()) return;
    // The cover is leaving, so it eases in (accelerating away); it is slower than an ordinary exit because the logo grows at the same time and the hand-over to the home page should be felt, not snapped through
    const transition = { duration: DURATION.move, easing: EASE.exit } as const;
    void Promise.all([
      layer.play({ keyframes: { opacity: [1, 0] }, ...transition }),
      mark.play({ keyframes: { scale: [1, 1.1] }, ...transition }),
    ]).then(() => phase.set("gone"));
  });
  return (
    <If when={phase() !== "gone"}>
      <View
        class="absolute inset-0 items-center justify-center bg-background"
        style={{ ...layer.style, pointerEvents: "none" }}
        accessibilityElementsHidden
      >
        {/* Image's own fade-in on load is off (300ms by default on Android): mark drives the fade-in */}
        <Image
          src={logo}
          fadeDuration={0}
          onLoad={showMark}
          onError={() => markShown.set(true)}
          class="h-24 w-24"
          style={mark.style}
        />
      </View>
    </If>
  );
}
