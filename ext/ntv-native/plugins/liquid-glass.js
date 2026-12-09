// ==NTVPlugin==
// @id          liquid-glass
// @name        液态玻璃
// @name:en     Liquid Glass
// @version     5
// @api         2
// @provides    theme
// @description 浮在画面上的导航栏、返回钮、工具组换成液态玻璃：边缘像透镜一样折射背后的画面，带一圈高光。设备不支持着色器时仍是毛玻璃
// @description:en The floating navigation bar, back button and tool groups become liquid glass: the edges refract what is behind like a lens, with a rim of highlight. Frosted glass where the device has no shaders
// ==/NTVPlugin==

// The built-in theme plugin, and an example of how to write one (see docs/plugins/theme.md):
// theme.get() → { colors?: { token: "#rrggbb[aa]" }, glass?: { blur?, shader?, uniforms? } }
// The shader is WGSL defining fn shade(uv: vec2f) -> vec4f; sample_backdrop(uv) reads the picture behind the control and nsh.size is the control's size (points).
// Glass controls are all capsules or circles, so the distance to the edge is computed with "corner radius = half the short side".
// Before the backdrop has been grabbed sample_backdrop is transparent: samples are accumulated premultiplied and the backdrop's alpha is output,
// so those frames show the framework's glass base color underneath instead of a black block.

const SHADER = /* wgsl */ `
struct Uniforms { tint: vec4f, strength: f32 }

// The signed distance of a capsule (corner radius = half the short side): negative inside, 0 at the edge
fn capsule(p: vec2f, half: vec2f) -> f32 {
  let r = min(half.x, half.y);
  let q = abs(p) - half + vec2f(r, r);
  return length(max(q, vec2f(0.0, 0.0))) + min(max(q.x, q.y), 0.0) - r;
}

// One backdrop sample, premultiplied by its alpha and then weighted
fn tap(uv: vec2f, weight: f32) -> vec4f {
  let s = sample_backdrop(uv);
  return vec4f(s.rgb * s.a, s.a) * weight;
}

fn shade(uv: vec2f) -> vec4f {
  let size = max(nsh.size, vec2f(1.0, 1.0));
  let half = size * 0.5;
  let p = uv * size - half;
  let r = max(min(half.x, half.y), 1.0);
  let d = capsule(p, half);
  // 0 deep inside, approaching 1 towards the edge
  let rim = clamp(1.0 + d / (r * 0.55), 0.0, 1.0);
  // The edge normal: up and down along the long sides and outwards along the semicircles at the ends. Refracting by it keeps a wide capsule's long sides from smearing sideways
  let core = half - vec2f(r, r);
  let toward = p - clamp(p, -core, core);
  let dir = toward / max(length(toward), 0.001);
  // The edge refracts inwards: the sample point moves towards the center, so the backdrop is magnified and bent at the edge
  let rim2 = rim * rim;
  let bend = rim2 * uniforms.strength;
  let base = uv - dir * bend / size;
  // A slight five point blur so the glass is not too clear (premultiplied accumulation: a transparent sample does not darken the color)
  let px = vec2f(1.25, 1.25) / size;
  var acc = tap(base, 0.4);
  acc = acc + tap(base + vec2f(px.x, 0.0), 0.15);
  acc = acc + tap(base - vec2f(px.x, 0.0), 0.15);
  acc = acc + tap(base + vec2f(0.0, px.y), 0.15);
  acc = acc + tap(base - vec2f(0.0, px.y), 0.15);
  if (acc.a <= 0.001) {
    return vec4f(0.0, 0.0, 0.0, 0.0);
  }
  let tinted = mix(acc.rgb / acc.a, uniforms.tint.rgb, uniforms.tint.a);
  // Light from the upper left (vec2f(-0.6, -0.8) is already unit length): a highlight ring at the edge, brighter on the side facing the light
  let light = max(dot(dir, vec2f(-0.6, -0.8)), 0.0);
  let glow = rim2 * rim2 * (0.16 + 0.5 * light);
  return vec4f(min(tinted + vec3f(glow, glow, glow), vec3f(1.0, 1.0, 1.0)), acc.a);
}
`;

function get() {
  return {
    // Clearer glass: the base color barely tints and the edge is a little brighter.
    // glass-active: the selected block of the bottom navigation gets a frosted white rather than the
    // default opaque dark grey, so under the lens the selection reads as lit glass, not a hole.
    colors: { glass: "#ffffff0f", "glass-border": "#ffffff33", "glass-active": "#ffffff2e" },
    // A gentler bend (strength 8) keeps the refraction visible on small capsules without smearing
    glass: { blur: 20, shader: SHADER, uniforms: { tint: "#ffffff10", strength: 8 } },
  };
}

/** @type {NTV.Theme} */
export const theme = { get };
