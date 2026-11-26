# NTV

适配 Android 手机与平板的影视点播聚合 App：找片看媒体库（豆瓣等元数据扩展提供的榜单、资料与搜索），播放时按片名在用户自行添加的苹果 CMS V10 采集接口（JSON / XML，兼容海洋、飞飞等 CMS 资源站）中自动匹配播放源。

基于 [Native Shell（NSH）](https://github.com/longbridge/nsh) **0.7.1 正式版**的 TSX + nshm（mixed）模式：界面用 TSX，资源站解析与播放器用 Rust nshm。

## 功能

| 功能 | 说明 |
|---|---|
| 资源站管理 | 添加时填写名称（必填，详情页的播放源显示它）、规范化接口地址并测试连接；点按可改名或删除；查找播放源时按添加顺序 |
| 媒体库首页 | 豆瓣榜单（元数据扩展）：热门剧照卡、彩色分类方块（按分类配图标）、各榜单海报行（海报下只写片名），深色界面；Tab 页不放页面大标题 |
| 影视详情 | 大背景图（TMDB 为无文字剧照加片名 Logo）、元信息与评分徽章、类型；宽度随文字的播放按钮，下方是「播放源」（写当前站名，点按更换）与「收藏」两枚圆形操作钮；简介、演职员、剧照 |
| 播放 | Media3 ExoPlayer；控制层（渐变遮罩、后退/前进 10 秒、剩余时间），3 秒自动隐藏；拖动进度、全屏锁横屏、返回键先退全屏、自动连播、出错重试（从出错位置续播）、错误中文说明 |
| 去广告 | 自动删除资源站插在 HLS 点播列表里的广告分段（量子、暴风、非凡实测有效） |
| 资料来源 | 内置豆瓣与 TMDB（填写自己的读访问令牌，只存本机），在「我的」中切换；TMDB 背景图干净、带片名 Logo；可按地址订阅第三方扩展（确认可访问的域名后添加，每天自动检查更新） |
| 搜索 | 顶部只有搜索框：停止输入 0.5 秒后自动搜索，按键盘的搜索键立即搜索；在当前资料来源中按片名搜索影视，海报网格，滑到底加载更多 |
| 播放源 | 打开详情不查找；点「播放」才按片名与年份在所有资源站查找可播放的同名影片，找到后记住并直接播放（记住过的影视打开时就加载那个源，列出选集）；也可手动更换 |
| 播放历史 | 按影视记录（换播放源也是同一条），每 5 秒及暂停/拖动/换集/离开时记录；首页「继续观看」的播放钮外圈是环形进度，详情页「继续播放 第N集 12:34」；「我的 → 播放历史」为海报网格，可编辑删除 |
| 收藏 | 详情页「收藏」按钮；「我的 → 收藏」为海报网格，可编辑删除 |
| 平板 | 底部导航换成左侧导航栏（图标加名称）；海报网格 6 列、横版卡占屏宽 42%；播放仍是全屏页 |
| 动效 | 切换 Tab 时选中底块由原生弹簧动画滑过去，新 Tab 内容淡入；所有页面都不显示滚动条；启动时系统启动画面是纯黑、无图标（Android 12+），首页第一屏就绪后从黑底淡入 |
| 主题 | 只有深色，颜色全部来自 `theme.json` |

## 快速开始

```powershell
# 一次性：安装 nsh 0.7.1 与 Android 运行时（其余环境见 docs/development.md）
$env:NSH_VERSION = 'v0.7.1'; irm https://nsh.dev/install.ps1 | iex; Remove-Item Env:NSH_VERSION
nsh component add android
$env:LIBCLANG_PATH = 'C:/Program Files/LLVM/bin'   # 若未设为系统环境变量

nsh check     # 类型检查（cargo check + tsc）
nsh test      # cargo test + 无头 UI 测试
nsh package --target android --run      # 调试签名打包并在设备/模拟器上启动
pwsh tools/release-android.ps1 -Install # 正式签名打包并安装（见 docs/release.md）
```

## 目录

```
NTV/
├── nsh.json / nsh.lock      # 应用配置（包名 com.ntv.app、图标、rust crate、Android 选项）
├── theme.json               # 主题色（浅色/深色两套，shadcn cssVars 格式）
├── App.tsx / App.test.tsx   # 入口（导航栈 + 路由）与无头流程测试
├── nav.ts                   # 唯一的导航栈与路由类型
├── pages/                   # 页面：Main（三个 Tab）、Home、Search、Mine、MediaList、MediaDetail、Match、Player、History、Favorites、Extensions、ExtensionDetail、Sources、SourceAdd、UiGallery
├── components/              # 懂业务数据的组件：影视卡片与海报网格、详情页播放区、播放器控制层、资源站结果分组、VideoPlayer（原生组件声明）
├── ui/                      # 应用自己的设计系统：按钮、图标、输入框、底栏、加载圈等；页面只从这里取控件
├── store/                   # 持久化状态：资源站、播放源绑定、播放历史、收藏、资料来源配置（Storage + signal）
├── lib/                     # 不持有状态的业务逻辑：分页、播放源匹配与聚合搜索、片名比对、扩展下载与更新判定、图片加载、播放错误文案、时间格式、设备形态
├── assets/icon/             # 自适应图标：SVG 设计源文件与渲染出的 PNG（绿色播放键，tools/gen-icon.mjs 用 Edge 渲染）
├── keys/                    # 发布签名 keystore 与密码（仓库不公开，随仓库保存）
├── tools/                   # 脚本：发布、图标生成、真机测试辅助、假资源站、Referer 代理
├── docs/                    # 架构、开发、测试、发布文档
└── ext/
    ├── ntv-native/          # 业务 nshm：苹果 CMS 接口（Catalog）与元数据扩展运行时（Library，内置 extensions/douban.js）
    └── ntv-player/          # 播放器 nshm：Android 原生组件 `ntv.player`（Media3 ExoPlayer）
```

## 文档

- [docs/architecture.md](docs/architecture.md)：分层、数据流、原生组件协议、关键设计决定
- [docs/development.md](docs/development.md)：环境、命令、升级 nsh、改 Java / Android 依赖、改图标
- [docs/testing.md](docs/testing.md)：无头测试、真机验证脚本、假资源站与断流测试
- [docs/release.md](docs/release.md)：签名、版本号、发布流程
- [docs/extensions.md](docs/extensions.md)：元数据扩展的写法与宿主能力
