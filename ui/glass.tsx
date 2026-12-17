// The glass material: floating controls (the bottom navigation bar, back/action glass buttons, tablet search capsule)
// use NSH 0.10.0's native `glassEffect` (`"clear"` / `"regular"` + optional `"interactive"` press reaction) rendered
// on the RenderThread (AGSL RuntimeShader on Android 13+, native Liquid Glass on iOS/macOS 26+), paired with
// `backdropFilter` blur + translucent `bg-glass` as automatic fallback on Android <= 12, desktop, or `"none"` themes.
//
// Usage:
// - Interactive glass controls apply `glassSurfaceClass()` + `glassSurfaceStyle({ interactive: true })` directly on
//   the control container itself so Android 13+ / iOS 26+ interactive glass observes touches on the control and its children.
// - Small play badges repeated across poster/still cards use `<GlassBackdrop frosted />` (plain frosted blur, no per-card glass layer).
// - Controls over `<VideoPlayer>` use `<GlassTint />` (pure translucent fill without backdrop sampling, avoiding SurfaceView shift).
import { computed, platform, signal, View, type ViewStyle } from "nsh";
import type { GlassEffect } from "ntv-native";

/** Native glass material configuration controlled by the active theme (or default Liquid Glass). */
export interface GlassLook {
  /** `"clear"` (default), `"regular"`, or `"none"` for classic frosted blur only. */
  effect: GlassEffect;
  /** Enables native interactive press swell and highlight on supported platforms. */
  interactive: boolean;
  /** Optional hex tint color (`glassTintColor`); `null` uses the platform material default. */
  tint: string | null;
  /** Paired `backdropFilter` blur radius (points), used when `effect === "none"` or as fallback. */
  blur: number;
}

const DEFAULT_LOOK: GlassLook = { effect: "clear", interactive: true, tint: null, blur: 24 };

const look = signal<GlassLook>(DEFAULT_LOOK);

/** Whether the current OS renders NSH's native `glassEffect` (Android 13+ API 33 or iOS/macOS 26+). */
const majorVersion = Number.parseInt(platform.version, 10) || 0;
export const NATIVE_GLASS_SUPPORTED =
  (platform.os === "android" && majorVersion >= 33) ||
  ((platform.os === "ios" || platform.os === "macos") && majorVersion >= 26);

/** Changes the active glass look (from a theme plugin); `null` restores the default native Liquid Glass. */
export function setGlassLook(next: GlassLook | null) {
  look.set(next ?? DEFAULT_LOOK);
}

/** Whether native Liquid Glass is actively drawn on this device under the current theme. */
const nativeGlassActive = computed(() => NATIVE_GLASS_SUPPORTED && look().effect !== "none");

/** Whether interactive glass press swell/glow is actively handled natively by the platform. */
export function glassPressReactive(): boolean {
  return nativeGlassActive() && look().interactive;
}

/**
 * Class tokens for a glass container view:
 * - On native Liquid Glass platforms (Android 13+ / iOS 26+) with `effect !== "none"`, leaves both fill and border
 *   transparent so the native refracting lens and specular glass rim are never flattened by a flat tint or stroke.
 * - Elsewhere (Android <= 12, Windows, or `"none"` themes), applies `border border-glass-border bg-glass` over `backdropFilter` blur.
 */
export function glassSurfaceClass(): string {
  return nativeGlassActive() ? "" : "border border-glass-border bg-glass";
}

/**
 * Reactive `ViewStyle` applying NSH's native `glassEffect`, `glassTintColor`, and paired `backdropFilter` fallback
 * directly to a glass container view.
 */
export function glassSurfaceStyle(options?: { interactive?: boolean }): ViewStyle {
  const { effect, interactive, tint, blur } = look();
  const useInteractive = Boolean(options?.interactive && interactive && effect !== "none");
  const glassEffect: ViewStyle["glassEffect"] =
    effect === "none" ? "none" : useInteractive ? `${effect} interactive` : effect;
  return {
    backdropFilter: blur > 0 ? `blur(${blur}px)` : "none",
    glassEffect,
    glassTintColor: effect === "none" ? undefined : (tint ?? undefined),
  };
}

const FRAME = "absolute inset-0 rounded-full border border-glass-border";
const POINTER_NONE = { pointerEvents: "none" } as const;
const frostedStyle = computed<ViewStyle>(() => ({
  backdropFilter: look().blur > 0 ? `blur(${look().blur}px)` : "none",
  pointerEvents: "none" as const,
}));

/**
 * Plain frosted-glass backdrop layer for repeated small badges (e.g. play icons on poster/still cards)
 * where plain render-thread blur avoids allocating a separate Liquid Glass shader layer per card.
 */
export function GlassBackdrop(_props: { frosted?: boolean }) {
  return <View class={`${FRAME} bg-glass`} style={frostedStyle()} />;
}

/**
 * Translucent glass look over video without sampling what is behind it (no blur, no `glassEffect`).
 * Video renders into a SurfaceView: sampling the backdrop would pull the SurfaceView into the button's layer
 * and shift the picture when controls animate.
 */
export function GlassTint(props: { class?: string }) {
  return (
    <View
      class={`absolute inset-0 border border-glass-border bg-glass ${props.class ?? "rounded-full"}`}
      style={POINTER_NONE}
    />
  );
}
