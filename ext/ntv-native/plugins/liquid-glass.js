// ==NTVPlugin==
// @id          liquid-glass
// @name        液态玻璃
// @version     1
// @api         1
// @provides    theme
// @description 浮在画面上的导航栏、返回钮、播放钮换成液态玻璃：边缘像透镜一样折射背后的画面，带一圈高光。设备不支持着色器时仍是毛玻璃
// ==/NTVPlugin==

// theme() → { colors?: { token: "#rrggbb[aa]" }, glass?: { blur?, shader?, uniforms? } }
// The shader is WGSL defining fn shade(uv: vec2f) -> vec4f; sample_backdrop(uv) reads the picture behind the control and nsh.size is the control's size (points).
// Glass controls are all capsules or circles, so the distance to the edge is computed with "corner radius = half the short side".

const SHADER = /* wgsl */ `
struct Uniforms { tint: vec4f, strength: f32 }

// The signed distance of a capsule (corner radius = half the short side): negative inside, 0 at the edge
fn capsule(p: vec2f, half: vec2f) -> f32 {
  let r = min(half.x, half.y);
  let q = abs(p) - half + vec2f(r, r);
  return length(max(q, vec2f(0.0, 0.0))) + min(max(q.x, q.y), 0.0) - r;
}

fn shade(uv: vec2f) -> vec4f {
  let size = max(nsh.size, vec2f(1.0, 1.0));
  let half = size * 0.5;
  let p = uv * size - half;
  let r = max(min(half.x, half.y), 1.0);
  let d = capsule(p, half);
  // 0 deep inside, approaching 1 towards the edge
  let rim = clamp(1.0 + d / (r * 0.55), 0.0, 1.0);
  let dir = p / max(length(p), 0.001);
  // The edge refracts inwards: the sample point moves towards the center, so the backdrop is magnified and bent at the edge
  let bend = rim * rim * uniforms.strength;
  let base = uv - dir * bend / size;
  let px = vec2f(1.25, 1.25) / size;
  var c = sample_backdrop(base) * 0.4;
  c = c + sample_backdrop(base + vec2f(px.x, 0.0)) * 0.15;
  c = c + sample_backdrop(base - vec2f(px.x, 0.0)) * 0.15;
  c = c + sample_backdrop(base + vec2f(0.0, px.y)) * 0.15;
  c = c + sample_backdrop(base - vec2f(0.0, px.y)) * 0.15;
  let tinted = mix(c.rgb, uniforms.tint.rgb, uniforms.tint.a);
  // Light from the upper left: a highlight ring at the edge, brighter on the side facing the light
  let light = max(dot(dir, normalize(vec2f(-0.6, -0.8))), 0.0);
  let glow = pow(rim, 4.0) * (0.16 + 0.5 * light);
  return vec4f(min(tinted + vec3f(glow, glow, glow), vec3f(1.0, 1.0, 1.0)), 1.0);
}
`;

export function theme() {
  return {
    // Clearer glass: the base color barely tints and the edge is a little brighter
    colors: { glass: "#ffffff0f", "glass-border": "#ffffff33" },
    glass: { blur: 20, shader: SHADER, uniforms: { tint: "#ffffff10", strength: 9 } },
  };
}
