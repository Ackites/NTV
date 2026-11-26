# NTV

适配 Android 手机与平板的影视点播聚合 App。应用本身是一个**极简的框架**（导航、播放器、播放历史与收藏、自有的设计系统、插件运行时），**媒体库、播放源、播放地址解析、界面主题都由插件提供**：内置豆瓣、TMDB（媒体库）、苹果 CMS（播放源）与液态玻璃（主题），也可以按地址订阅第三方插件或插件仓库，不用改应用。

基于 [Native Shell（NSH）](https://github.com/longbridge/nsh) **0.7.1 正式版**的 TSX + nshm（mixed）模式：界面用 TSX，插件运行时与播放器用 Rust nshm。插件是 JavaScript 文件，在 QuickJS 沙箱里执行（与 nsh 运行界面的是同一份引擎）。

**写插件**：看 [docs/plugins/README.md](docs/plugins/README.md)。

## 功能

| 功能 | 说明 |
|---|---|
| 插件 | 「我的 → 插件」：内置与订阅的插件；按地址订阅插件（GitHub 文件页自动换成原始地址），添加前列出版本、提供的功能与可访问的域名；每天自动检查更新，新增可访问域名的更新要确认；插件页填写配置项（令牌等，只存本机）并测试连接；删除时一并清掉配置项、存储与用它添加的播放源 |
| 插件仓库 | 一个地址列出多个插件，浏览后挑着装；已添加的仓库每次打开都重新读取 |
| 媒体库首页 | 首页来源（媒体库插件，默认豆瓣）给出榜单与排布：横版剧照卡、彩色分类方块、各榜单海报行；深色界面，Tab 页不放页面大标题 |
| 影视详情 | 大背景图（TMDB 为无文字剧照加片名 Logo）、元信息与评分徽章、类型；播放按钮，下方“播放源”（写当前播放源名，点按更换）与“收藏”两枚圆形操作钮；简介、演职员、剧照 |
| 播放源 | 「我的 → 播放源」：添加播放源实例（选播放源插件，按插件声明的字段填写，如苹果 CMS 的接口地址；测试连接并规范化，重复的不加）；点「播放」才按片名与年份在所有播放源中查找同名影片，找到后记住并直接播放；也可手动更换 |
| 地址解析 | 装上地址解析插件后，网页播放页等线路在播放前换成媒体地址与请求头 |
| 播放 | Media3 ExoPlayer；控制层（渐变遮罩、后退/前进 10 秒、剩余时间），3 秒自动隐藏；拖动进度、全屏锁横屏、返回键先退全屏、自动连播、出错重试（从出错位置续播）、错误中文说明；支持播放请求头（Referer、网盘认证）；手势（横滑进度、左侧亮度、右侧音量、长按加速、双击暂停）；倍速、画面比例、跳过片头片尾（按影视记住）、音轨与字幕切换；全屏锁屏、右侧选集面板；播放中不熄屏 |
| 下载 | 播放页“下载”按集或全部加入；在前台服务里下载（断点续传，通知栏显示进度，退到后台也继续），下载的内容同样去广告；「我的 → 下载」按影视分组，暂停、继续、删除，离线播放；下载过的集在线播放时也直接读本地 |
| 投屏 | DLNA：播放页“投屏”搜索局域网里的电视与盒子，投放当前这一集并从当前位置接着播；电视上去广告（手机上的代理改写播放列表，分片由电视直连 CDN，需要请求头或已下载时才经手机中转）；投屏中可暂停、跳转、调音量、换集，播完自动投下一集，进度记历史；结束后回到手机接着播 |
| 去广告 | 自动删除资源站插在 HLS 点播列表里的广告分段：按目录、域名、文件名格式、编号、帧率指纹、路径关键字、SCTE-35 标记识别（量子、暴风、非凡实测有效，如意的频繁分隔不误删） |
| 相关推荐 / 猜你喜欢 | 详情页列出媒体库插件给的相关推荐；首页按最近看过（其次收藏）的影视的推荐合成“猜你喜欢”，去掉看过与收藏的 |
| 搜索 | 在首页来源中按片名搜索：停止输入 0.5 秒后自动搜索，海报网格，滑到底加载更多 |
| 播放历史 / 收藏 | 按影视记录（换播放源也是同一条）；首页「继续观看」的播放钮外圈是环形进度，详情页「继续播放 第N集 12:34」；「我的」中为海报网格，可编辑删除 |
| 主题 | 默认只有深色，颜色全部来自 `theme.json`；主题插件可改颜色与玻璃材质（毛玻璃或 WGSL 着色器，如内置的液态玻璃） |
| 平板 | 底部导航换成左侧导航栏（图标加名称）；海报网格 6 列；播放仍是全屏页 |
| 动效 | 切换 Tab 时选中底块由原生弹簧动画滑过去，新 Tab 内容淡入；不显示滚动条；启动时显示与系统启动画面相同的 logo，首页就绪后淡出 |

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
├── theme.json               # 主题色（深色；shadcn cssVars 格式），主题插件在它之上覆盖
├── App.tsx / App.test.tsx   # 入口（导航栈 + 路由）与无头流程测试
├── nav.ts                   # 唯一的导航栈与路由类型
├── pages/                   # 页面：Main（三个 Tab）、Home、Search、Mine、MediaList、MediaDetail、Match、Player、History、Favorites、
│                            #       Plugins、PluginDetail、PluginAdd、PluginIndex、Sources、SourceAdd、SourceEdit、UiGallery、About
├── components/              # 懂业务数据的组件：影视卡片与海报网格、详情页播放区、播放器控制层、播放源结果分组、配置项表单、VideoPlayer
├── ui/                      # 应用自己的设计系统：按钮、图标、输入框、底栏、玻璃材质等；页面只从这里取控件
├── store/                   # 持久化状态：插件订阅与配置项、播放源实例、首页来源、主题、插件仓库、绑定、历史、收藏
├── lib/                     # 不持有状态的逻辑：插件下载/安装/仓库、能否播放与地址解析、播放源匹配与聚合搜索、套用主题、片名比对、分页、图片加载、播放错误文案
├── assets/                  # 自适应图标（SVG 源文件与 PNG）、启动画面
├── keys/                    # 发布签名 keystore 与密码（仓库不公开，随仓库保存）
├── tools/                   # 脚本：发布、图标生成、真机测试辅助、假资源站、Referer 代理
├── docs/                    # 架构、开发、测试、发布文档；plugins/ 是插件开发指南与示例插件
└── ext/
    ├── ntv-native/          # 插件运行时 nshm：清单、各扩展点、QuickJS 沙箱与宿主能力、苹果 CMS（原生插件）；plugins/ 是内置脚本插件
    └── ntv-player/          # 播放器 nshm：Android 原生组件 `ntv.player`（Media3 ExoPlayer）、去广告、离线下载（前台服务）、投屏（DLNA 与代理）
```

## 文档

- [docs/plugins/](docs/plugins/README.md)：**插件开发指南**：清单、宿主能力、媒体库 / 播放源 / 地址解析 / 主题四个扩展点、发布与插件仓库、调试与测试、示例插件
- [docs/architecture.md](docs/architecture.md)：框架与插件运行时的分层、数据流、原生组件协议、关键设计决定
- [docs/development.md](docs/development.md)：环境、命令、升级 nsh、改 Java / Android 依赖、改图标
- [docs/testing.md](docs/testing.md)：无头测试、真机验证脚本、假资源站与断流测试
- [docs/release.md](docs/release.md)：签名、版本号、发布流程
