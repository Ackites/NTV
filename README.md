# NTV

适配 Android 手机与平板的影视点播聚合 App：用户自行添加苹果 CMS V10 采集接口（JSON / XML，兼容海洋、飞飞等 CMS 资源站），聚合浏览、搜索与播放。

基于 [Native Shell（NSH）](https://github.com/longbridge/nsh) **0.7.0 正式版**的 TSX + nshm（mixed）模式：界面用 TSX，资源站解析与播放器用 Rust nshm。

## 功能

| 功能 | 说明 |
|---|---|
| 资源站管理 | 添加时规范化接口地址并测试连接；可切换当前源、删除 |
| 媒体库首页 | 豆瓣榜单（元数据扩展）：热门剧照卡、彩色分类方块、各榜单海报行，深色界面 |
| 影视详情 | 大背景图、片名与元信息、评分、简介、演职员、剧照；“播放”按片名在资源站中选择播放源 |
| 资源站详情 | 海报、年份、地区、导演、主演、简介；可直接播放的线路在前，网页播放页线路标为「网页」 |
| 播放 | Media3 ExoPlayer；控制层 3 秒自动隐藏、拖动进度、全屏锁横屏、返回键先退全屏、自动连播、出错重试（从出错位置续播）、错误中文说明 |
| 去广告 | 自动删除资源站插在 HLS 点播列表里的广告分段（量子、暴风、非凡实测有效） |
| 播放历史 | 每 5 秒及暂停/拖动/换集/离开时记录；详情页「继续播放 第N集 12:34」 |
| 收藏 | 详情页标题栏星标；「我的 → 收藏」 |
| 聚合搜索 | 并发查询所有资源站，结果按站分组，先返回先显示 |
| 平板 | 最短边 ≥ 600dp 时首页与搜索为两栏：左列表、右详情，选中项描边 |
| 主题 | 只有深色，颜色全部来自 `theme.json` |

## 快速开始

```powershell
# 一次性：安装 nsh 0.7.0 与 Android 运行时（其余环境见 docs/development.md）
$env:NSH_VERSION = 'v0.7.0'; irm https://nsh.dev/install.ps1 | iex; Remove-Item Env:NSH_VERSION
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
├── pages/                   # 页面：Main（三个 Tab）、Home、Search、Mine、Detail、Player、History、Favorites、Sources、SourceAdd、UiGallery
├── components/              # 懂业务数据的组件：PosterCard、VodDetail、SplitLayout、VideoPlayer（原生组件声明）
├── ui/                      # 应用自己的设计系统：按钮、图标、输入框、底栏、加载圈等；页面只从这里取控件
├── store/                   # 持久化状态：资源站、播放历史、收藏（Storage + signal）
├── lib/                     # 纯逻辑：分页、播放错误文案、时间格式、设备形态
├── assets/icon/             # 自适应图标前景（tools/gen-icon.mjs 生成）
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
