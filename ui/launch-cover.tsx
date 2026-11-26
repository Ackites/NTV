import { createMotion, effect, Image, signal, View } from "nsh";
import logo from "../assets/launch/logo@3x.png";

/** Covering → leaving → unmounted, one way only. */
const phase = signal<"shown" | "leaving" | "gone">("shown");

/** The first screen is ready: it leaves (only the first call counts). */
export function hideLaunchCover() {
  if (phase() === "shown") phase.set("leaving");
}

/** Placed as the last child of the app's root view (drawn over every page). */
export function LaunchCover() {
  const layer = createMotion();
  const mark = createMotion();
  effect(() => {
    if (phase() !== "leaving") return;
    const transition = { duration: 300, easing: "easeOut" } as const;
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
        <Image src={logo} class="h-24 w-24" style={mark.style} />
      </View>
    </If>
  );
}
