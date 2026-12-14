// The launch cover: a dark graphite background with the app's 96×96 logo in the middle, over everything in the app.
// The system splash screen has only the background color (nsh.json android.launchScreen.image is a transparent blank.png holding no logo):
// it is removed as soon as the app draws its first frame, before JS has mounted this cover, so a logo on it would
// leave a few empty frames (the logo vanishing and coming back, a flash). nsh offers no way to hold the system splash screen, so the logo is drawn only here.
// The sequence: the background and logo render immediately at full opacity and, once the home page is ready (hideLaunchCover), the logo grows slightly while the whole layer fades out to the home page already drawn, and then it unmounts.
// Motion lands at once where the system asks for reduced animation.
import { createMotion, effect, Image, signal, View } from "nsh";
import logo from "../assets/launch/logo@3x.png";
import { FORM } from "./layout";
import { DURATION, EASE } from "./motion";

/** Covering → leaving → unmounted, one way only (skipped immediately on desktop where there is no mobile splash screen). */
const phase = signal<"shown" | "leaving" | "gone">(FORM === "desktop" ? "gone" : "shown");

/** The first screen is ready: it leaves (only the first call counts). */
export function hideLaunchCover() {
  if (phase() === "shown") phase.set("leaving");
}

/** Placed as the last child of the app's root view (drawn over every page). */
export function LaunchCover() {
  const layer = createMotion();
  const mark = createMotion();
  const layerStyle = { ...layer.style, pointerEvents: "none" } as const;
  effect(() => {
    if (phase() !== "leaving") return;
    // Exit immediately once Home is ready instead of blocking behind an artificial fade-in gate.
    const transition = { duration: DURATION.move, easing: EASE.exit } as const;
    void Promise.all([
      layer.play({ keyframes: { opacity: [1, 0] }, ...transition }),
      mark.play({ keyframes: { scale: [1, 1.1] }, ...transition }),
    ]).then(() => phase.set("gone"));
  });
  return (
    <If when={phase() !== "gone"}>
      <View class="absolute inset-0 items-center justify-center bg-background" style={layerStyle} accessibilityElementsHidden>
        <Image src={logo} fadeDuration={0} class="h-24 w-24" style={mark.style} />
      </View>
    </If>
  );
}
