# 主题 `theme`

主题插件改界面的四样东西：**深浅**（深色或浅色）、**颜色 token**、**圆角**与**玻璃材质**（底部导航、返回钮、悬浮玻璃按钮与平板搜索胶囊这些浮在内容上的控件材质）。框架的组件只从 token 取颜色与圆角，所以改 token 就改了整个界面；浮层玻璃控件默认启用 NSH 原生液态玻璃（Android 13+ / iOS 26+ / macOS 26+ 下为 `glassEffect: "clear interactive"`，更早系统与桌面端自动回退毛玻璃 `backdropFilter`），主题插件可以定制玻璃材质（`"clear"`、`"regular"` 或 `"none"` 纯毛玻璃）、按压反馈、玻璃色调与模糊半径。卡片上的播放钮成排出现，始终保持轻量毛玻璃（模糊半径、底色与细边仍跟主题）。

内置默认主题已在「主题」页（`pages/Themes.tsx`）直接提供原生液态玻璃质感与强调色设置；下文的片段可直接拼成一个第三方主题插件（例如浅色主题或自定义配色、圆角与玻璃材质）。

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
| `effect` | `"clear"` | NSH 原生液态玻璃质感：`"clear"`（清透透镜，默认）、`"regular"`（标准磨砂液态玻璃）或 `"none"`（仅纯毛玻璃 `backdropFilter`） |
| `interactive` | `true` | 在 Android 13+ / iOS 26+ / macOS 27+ 上开启原生按压膨胀与跟手高光（`effect` 为 `"none"` 时不生效） |
| `tint` | 无 | 可选的十六进制着色（`#rgb`、`#rgba`、`#rrggbb`、`#rrggbbaa`），传给原生 `glassTintColor`；不写用系统默认 |
| `blur` | 24 | 配套的 `backdropFilter` 模糊半径（点，0～64），在 `effect: "none"` 以及 Android ≤ 12 / 桌面端自动回退时使用 |

- **原生渲染**：Android 13+（API 33+）上由 NSH 在 `RenderThread` 用原生 AGSL `RuntimeShaderEffect` 直接在 hwui 模糊背景上绘制折射、高光斜边与交互效果（零 GPU→CPU 回读）；iOS / macOS 26+ 直接使用系统液态玻璃。在这些平台上控件底色与平直描边保持透明，把边缘完整交给原生玻璃高光边表达。
- **自动回退**：Android ≤ 12、Windows、Linux 或主题设为 `effect: "none"` 时，自动绘制 `backdropFilter: blur(<blur>px)` + `glass` 底色 + `glass-border`。
- **玻璃上的选中块**：底部导航的滑动选中胶囊使用 `glass-active`（深色默认半透明 `#ffffff26`，在液态玻璃下呈现通透的亮玻璃效果）。

```js
export const theme = {
  get() {
    return {
      colors: { highlight: "#30d158", ring: "#30d158", "glass-active": "#ffffff2e" },
      glass: { effect: "regular", interactive: true, tint: "#30d15838", blur: 28 },
    };
  },
};
```

## 建议

- 只改强调色就只写 `highlight`（和要配套的 `ring`）；不必把所有 token 都抄一遍。
- 想给用户几种配色或玻璃质感，用 `@setting` 的 `select` / `bool`（见[清单 · 配置项](manifest.md#配置项settingfieldoption)），在 `get()` 里按 `config` 返回不同的值。
- 改了深浅关系（比如把 `background` 改成浅色）要把对应的 `*-foreground` 一起改，保证文字看得清。
- `glass.tint` 宜采用低不透明度十六进制色（如 `#rrggbb30`～`#rrggbb48`），既能染色又保留背后画面与边缘折射质感。
- 主题插件通常不需要联网，不写 `@hosts`；用户添加时看到“不联网”会更放心。
