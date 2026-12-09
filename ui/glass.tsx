// The glass material: the floating controls (the bottom navigation, the back button, the play button, the tool group at the top right) all sit over the content on a layer of glass.
// The default is frosted glass: the picture behind is blurred and covered with a translucent dark grey (the glass token) and a very thin bright edge (the glass-border token);
// a theme plugin can switch it to a shader (liquid glass with refraction and highlights, say) and a device without shader support keeps the frosted glass. On a system without background blur only the translucent background remains.
//
// Usage: the glass control itself is a rounded capsule or a circle (rounded-full) whose first child is <GlassBackdrop />, filling it and taking no touches.
// Small controls appearing in rows on cards (the play buttons on posters and stills) use <GlassBackdrop frosted />, which stays frosted glass even under a shader theme.
import { computed, type JSX, Shader, type ShaderUniform, shadersAvailable, signal, View } from "nsh";

/** The glass look: the blur radius (points), the shader (WGSL, with only the blur without one) and its uniforms. */
export interface GlassLook {
  blur: number;
  shader: string | null;
  uniforms: Record<string, ShaderUniform> | null;
}

const DEFAULT_LOOK: GlassLook = { blur: 24, shader: null, uniforms: null };

const look = signal<GlassLook>(DEFAULT_LOOK);
/** Shader sources this device's GPU pipeline refused at runtime (`Shader.onError`): keep them on frosted glass instead of an unblurred base. */
const refused = signal<ReadonlySet<string>>(new Set());

function markRefused(source: string, message: string) {
  if (refused().has(source)) return;
  console.warn("glass shader refused, falling back to frosted glass:", message);
  const next = new Set(refused());
  next.add(source);
  refused.set(next);
}

/** Changes the glass look (a theme plugin); null returns to the default frosted glass. */
export function setGlassLook(next: GlassLook | null) {
  look.set(next ?? DEFAULT_LOOK);
}

/** The current glass look (subscribed where it is read). */
export const glassLook = () => look();

/**
 * The material behind a glass control: it fills the rounded control it sits in and is drawn under the other children.
 * An unblurred glass base sits under the shader, so that before nsh has sampled the picture behind (the first frames after mounting or after a tab switch back)
 * `sample_backdrop` reads transparent and, when the shader outputs by that transparency, those frames show the base color instead of a black block.
 * The base color also enters the picture the shader samples, so a shader theme's glass color should be very faint (liquid glass uses 6% white).
 *
 * `frosted` uses only frosted glass whatever the theme's shader (the blur radius, base color and edge still following the theme). A shader makes every visible control
 * sample the picture behind it every frame (nsh recording on the UI thread, handing it to the render thread and reading it back), and with a dozen play buttons on screen
 * scrolling sideways drops frames on a 120 Hz screen, while frosted glass is blurred by the render thread without touching the UI thread.
 */
const FRAME = "absolute inset-0 rounded-full border border-glass-border";
const POINTER_NONE = { pointerEvents: "none" } as const;
const frostedStyle = computed(() => ({ backdropFilter: `blur(${look().blur}px)`, pointerEvents: "none" as const }));

export function GlassBackdrop(props: { frosted?: boolean }) {
  const shader = computed(() => {
    const source = look().shader;
    return !props.frosted && source && shadersAvailable() && !refused().has(source) ? source : null;
  });
  return (
    <If
      when={shader()}
      else={<View class={`${FRAME} bg-glass`} style={frostedStyle()} />}
    >
      {(source) => (
        <View class="absolute inset-0" style={POINTER_NONE}>
          <View class="absolute inset-0 rounded-full bg-glass" />
          <Shader source={source()} uniforms={look().uniforms ?? undefined} onError={(e) => markRefused(source(), e.message)} class={FRAME} />
        </View>
      )}
    </If>
  );
}

/**
 * The "glass" over a video: the same translucent base and thin bright edge without sampling the picture behind (no blur, no shader).
 * The video is drawn on a SurfaceView: sampling the picture behind would draw the SurfaceView into the glass's own layer, and Android would place the video again by that layer's transform,
 * so pressing a button to scale or a gesture hint appearing would shrink and shift the whole video. Glass cannot sample the video inside a SurfaceView anyway
 * and only the translucent base would show over the video, so this is always used there. `class` gives the corner radius (a circle or a capsule by default).
 */
export function GlassTint(props: { class?: string }) {
  return (
    <View
      class={`absolute inset-0 border border-glass-border bg-glass ${props.class ?? "rounded-full"}`}
      style={POINTER_NONE}
    />
  );
}

/** A glass capsule grouping a few icon buttons (the "sort / refresh" at the top right). */
export function GlassGroup(props: { children: JSX.Element; class?: string }) {
  return (
    <View class={`flex-row items-center rounded-full p-0.5 ${props.class ?? ""}`}>
      <GlassBackdrop />
      {props.children}
    </View>
  );
}
