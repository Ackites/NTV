# 主题 `theme`

主题插件改界面的四样东西：**深浅**（深色或浅色）、**颜色 token**、**圆角**与**玻璃材质**（底部导航、返回钮、播放钮、右上角工具组这些浮在画面上的控件背后的那层）。框架的组件只从 token 取颜色与圆角，所以改 token 就改了整个界面；玻璃默认是毛玻璃，主题可以换成着色器，比如内置的液态玻璃。卡片上的播放钮成排出现，着色器主题下也只用毛玻璃（模糊半径、底色与亮边仍跟主题）。

真实的例子是内置的液态玻璃 `ext/ntv-native/plugins/liquid-glass.js`（WGSL 着色器、uniform、配色）；下文的片段可以直接拼成一个插件。

用户在「我的 → 主题」点选主题插件：宿主先调用一次 `theme.get()` 并套用，成功了才记下；失败时显示“主题套用失败：原因”，界面保持原样。选“默认”回到应用自带的主题。主题插件的配置项（强调色等）在它的插件页改。应用启动时自动套用记下的主题；插件更新、配置项变了会重新套用。

## 导出函数

### `theme.get()` → `{ appearance?, colors?, shape?, glass? }`

```js
export const theme = {
  get() {
    return {
      colors: { highlight: "#ff9f0a", glass: "#3a2a1a99", "glass-border": "#ffb34733" },
      glass: { blur: 32 },
    };
  },
};
```

可以是 `async`（比如按配置项从网上取配色），但要快：启动时会等它。主题插件用 `@setting` 的 `select` / `bool` 给用户几种配色或效果可选，比发几个插件好：改了配置项、点“保存”后宿主重新调用 `theme.get()` 套用。

```js
// @setting ACCENT select 强调色
// @option  ACCENT blue 蓝
// @option  ACCENT orange 橙
// @setting ROUND bool 更圆的卡片

const ACCENTS = { blue: "#007aff", orange: "#ff9500" };

export const theme = {
  get() {
    const accent = ACCENTS[config.ACCENT] ?? ACCENTS.blue;
    return {
      appearance: "light",
      colors: { highlight: accent, ring: accent },
      shape: config.ROUND ? { radius: 18, artworkRadius: 14 } : {},
      glass: { blur: 30 },
    };
  },
};
```

## 深浅 `appearance`

`"dark"`（默认）或 `"light"`，不认识的写法当作深色。

- 决定用 `theme.json` 的哪套色板打底：应用自带一套深色、一套浅色（iOS 浅色模式的系统色），`colors` 叠在这套上；
- 状态栏、系统对话框等平台控件跟着变深或变浅；
- **播放页总是深色**：控制层画在画面上，选集、设置面板也像影院一样暗。浅色主题的 `colors` 只改浅色色板，播放页看到的是应用自带的深色色板（玻璃材质照样用主题的）。

改成浅色时不必自己写全套颜色：只写想改的（比如强调色），其余用应用的浅色色板。

## 颜色 `colors`

token 名 → 颜色。只写要改的，其余沿用 `appearance` 对应的那套色板（`theme.json`）。

- 颜色写成 `#rgb`、`#rgba`、`#rrggbb`、`#rrggbbaa`（不认识的写法、名称不合规的项单独丢掉）；
- token 名为小写字母开头的小写字母、数字、`-`。

| token | 用在哪 |
|---|---|
| `background` / `foreground` | 页面底色 / 正文 |
| `card` / `card-foreground` | 分组卡片 |
| `popover` / `popover-foreground` | 弹出层 |
| `primary` / `primary-foreground` | 主按钮（浅灰胶囊）与上面的字 |
| `secondary` / `secondary-foreground` | 次要按钮 |
| `muted` / `muted-foreground` | 骨架屏 / 说明文字 |
| `accent` / `accent-foreground` | 按下状态、选中底块 |
| `highlight` / `highlight-foreground` | **唯一的强调色**：超链接、输入光标、选中勾、进度环、撤销动作、已收藏态 |
| `ring` | 焦点环 |
| `destructive`、`success`、`warning` | 删除 / 开启的开关与正向状态徽章 / 警告 |
| `border`、`input` | 分隔线 / 输入框底色 |
| `scrim` / `scrim-foreground` | 画面上的遮罩（播放出错层）与上面的字 |
| `glass` / `glass-border` | 玻璃的半透明底色 / 一圈细亮边 |
| `glass-active` | 玻璃上的选中块（底部导航当前 Tab 后面那块） |
| `player` | 播放器背后的底色 |
| `tile-orange` `tile-red` `tile-pink` `tile-purple` `tile-indigo` `tile-blue` `tile-teal` `tile-green` `tile-gray` | 分类方块的渐变色 |

当前的值见仓库根目录的 `theme.json`（`light` 与 `dark` 两套）。

## 圆角 `shape`

| 字段 | 默认 | 用在哪 |
|---|---|---|
| `radius` | 12 | 卡片、分组列表、输入框、骨架屏、横版剧照卡、分类方块（token `radius`） |
| `artworkRadius` | 10 | 竖版海报、剧照（token `radius-artwork`） |

单位是点，0～24（超出的取边界值）；没写的用应用自带的。胶囊形的按钮与圆形头像不受影响。

## 玻璃 `glass`

| 字段 | 默认 | 说明 |
|---|---|---|
| `blur` | 24 | 背景模糊半径（点），0～64。毛玻璃用它；也是着色器不可用时的退路 |
| `shader` | 无 | WGSL 着色器源码（最多 64 KB）；没有时就是毛玻璃 |
| `uniforms` | 无 | 着色器 `struct Uniforms` 各成员的值，按名称 |

毛玻璃 = 背后画面模糊 `blur` 点 + `glass` 底色 + `glass-border` 细边。着色器玻璃 = 一层不模糊的 `glass` 底色 + 着色器画出的整块 + `glass-border` 细边。

底色在着色器下面，所以：

- 着色器读到的“背后的画面”也包含这层底色。着色器主题的 `glass` 宜很淡（液态玻璃是 `#ffffff0f`），着色交给着色器自己混；
- 刚挂上的头几帧，nsh 还没取到背后的画面，`sample_backdrop` 返回透明。**着色器应按背后画面的透明度输出**（见下面的示例），这几帧露出的就是底色；总输出不透明的着色器这几帧会是黑块。
- 背后的画面会算上祖先的透明度（祖先在做透明度动画时采到的是半透明的画面），着色器的结果也比画面晚一两帧。宿主自己的动画因此不改含玻璃控件的页面的透明度。

**退路**：宿主取主题时先用 nsh 的着色器编译器检查一遍，编译不过就丢掉着色器（日志里写原因），玻璃退回毛玻璃；设备不支持着色器（拿不到 GPU）时也是毛玻璃。不会出现透明、看不清的玻璃。

### 写着色器

着色器是一段 WGSL（WebGPU 的着色语言），定义一个函数：

```wgsl
fn shade(uv: vec2f) -> vec4f
```

- `uv` 是控件里的点，左上角 `(0, 0)`、右下角 `(1, 1)`；
- 返回这一点的颜色：sRGB，直通 alpha，各分量 0～1；
- 控件都是胶囊或圆形（圆角半径为短边一半），着色器画在圆角之内。

可以读：

| 名称 | 类型 | 值 |
|---|---|---|
| `nsh.size` | `vec2f` | 控件大小（点）；`uv * nsh.size` 是点坐标 |
| `nsh.time` | `f32` | 出现以来的秒数。**读了它就每帧重画**，玻璃一般不需要 |
| `nsh.scale` | `f32` | 每点多少像素 |
| `sample_backdrop(uv)` | `vec4f` | **控件背后的画面**（未模糊）在 `uv` 处的颜色；超出控件的点透明 |
| `uniforms.名称` | 按声明 | `struct Uniforms` 的成员，值来自 `glass.uniforms` |

`uniforms` 的值：`f32` 写数字，`vec2f` 写两个数的数组，`vec3f` / `vec4f` 写颜色字符串（`"#ffffff10"`）或数字数组。`struct Uniforms` 最多 4096 字节；源码里还可以写辅助函数、常量与 `var<private>` 变量。

一个最小的“磨砂 + 着色”。`sample_backdrop` 返回直通 alpha 的颜色，几次采样按**预乘**累加（透明的采样不会把颜色拉黑），最后输出背后画面的透明度：

```wgsl
struct Uniforms { tint: vec4f }

fn tap(uv: vec2f, weight: f32) -> vec4f {
  let s = sample_backdrop(uv);
  return vec4f(s.rgb * s.a, s.a) * weight;
}

fn shade(uv: vec2f) -> vec4f {
  let px = vec2f(2.0, 2.0) / max(nsh.size, vec2f(1.0, 1.0));
  var acc = tap(uv, 0.2);
  acc = acc + tap(uv + vec2f(px.x, 0.0), 0.2);
  acc = acc + tap(uv - vec2f(px.x, 0.0), 0.2);
  acc = acc + tap(uv + vec2f(0.0, px.y), 0.2);
  acc = acc + tap(uv - vec2f(0.0, px.y), 0.2);
  if (acc.a <= 0.001) { return vec4f(0.0); }  // 还没有背后的画面：露出底色
  return vec4f(mix(acc.rgb / acc.a, uniforms.tint.rgb, uniforms.tint.a), acc.a);
}
```

液态玻璃（内置 `liquid-glass.js`）的思路：按到胶囊边缘的距离算出“边缘程度”，越靠近边缘，采样点越往中心收（像透镜一样折射背后的画面）；再做轻微的五点模糊、混一点底色，最后在边缘加一圈迎光更亮的高光。

在 JS 里写 WGSL 时用模板字符串，注意其中的 `` ` `` 与 `${` 要转义。着色器能不能编译，可以照 `ext/ntv-native/src/application/builtins.rs` 的测试用 `nsh_core::shader::Shader::compile` 检查（见[调试与测试](debugging.md#自动测试)）。

## 建议

- 只改强调色就只写 `highlight`（和要配套的 `ring`）；不必把所有 token 都抄一遍。
- 想给用户几种配色或效果，用 `@setting` 的 `select` / `bool`（见[清单 · 配置项](manifest.md#配置项settingfieldoption)），在 `get()` 里按 `config` 返回不同的值。
- 改了深浅关系（比如把 `background` 改成浅色）要把对应的 `*-foreground` 一起改，保证文字看得清。
- 着色器每个像素都要跑：采样次数控制在十次以内，不要读 `nsh.time`（除非真要动画）。
- 主题插件通常不需要联网，不写 `@hosts`；用户添加时看到“不联网”会更放心。
