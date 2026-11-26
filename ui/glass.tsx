// The glass material: the floating controls (the bottom navigation, the back button, the play button, the tool group at the top right) all sit over the content on a layer of glass.
// The default is frosted glass: the picture behind is blurred and covered with a translucent dark grey (the glass token) and a very thin bright edge (the glass-border token);
// a theme plugin can switch it to a shader (liquid glass with refraction and highlights, say) and a device without shader support keeps the frosted glass. On a system without background blur only the translucent background remains.
//
// Usage: the glass control itself is a rounded capsule or a circle (rounded-full) whose first child is <GlassBackdrop />, filling it and taking no touches.
import { type JSX, Shader, type ShaderUniform, shadersAvailable, signal, View } from "nsh";

/** The glass look: the blur radius (points), the shader (WGSL, with only the blur without one) and its uniforms. */
export interface GlassLook {
  blur: number;
  shader: string | null;
  uniforms: Record<string, ShaderUniform> | null;
}

const DEFAULT_LOOK: GlassLook = { blur: 24, shader: null, uniforms: null };

const look = signal<GlassLook>(DEFAULT_LOOK);

/** Changes the glass look (a theme plugin); null returns to the default frosted glass. */
export function setGlassLook(next: GlassLook | null) {
  look.set(next ?? DEFAULT_LOOK);
}

/** The current glass look (subscribed where it is read). */
export const glassLook = () => look();

export function GlassBackdrop() {
  const frame = "absolute inset-0 rounded-full border border-glass-border";
  return (
    <If
      when={look().shader && shadersAvailable() ? look().shader : null}
      else={<View class={`${frame} bg-glass`} style={{ backdropFilter: `blur(${look().blur}px)`, pointerEvents: "none" }} />}
    >
      {(source) => <Shader source={source()} uniforms={look().uniforms ?? undefined} class={frame} style={{ pointerEvents: "none" }} />}
    </If>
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
