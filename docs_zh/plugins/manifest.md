# 清单

插件文件开头的声明块：插件是谁、提供哪些扩展点、能访问什么、需要用户填写什么。应用在安装、更新与**每次调用**时都会读它（调用时据此决定能调用哪些函数、能访问哪些域名、交出哪些配置项）。

```js
// 声明块前可以有其他注释（版权说明等）
// ==NTVPlugin==
// @id           my-dav
// @name         我的网盘
// @version      3
// @api          2
// @provides     source
// @description  把网盘目录里的视频当作播放源
// @hosts        *
// @setting      TOKEN secret 访问令牌
// @field        url url 目录地址
// @field        username text 用户名
// @field        original bool 原画优先
// ==/NTVPlugin==
```

格式规则：

- 从 `// ==NTVPlugin==` 到 `// ==/NTVPlugin==`，中间**每一行都必须是 `//` 注释**，否则报“声明块只能由 // 注释行组成”；
- 每个字段一行：`// @字段 值`，字段名与值之间至少一个空白；
- 可以重复的字段（`@provides`、`@hosts`、`@match`、`@setting`、`@field`、`@option`）写多行会累加；
- 不认识的字段忽略（留给以后的 API 版本）；不以 `@` 开头的注释行忽略，可以当说明写。

## 字段

| 字段 | 必填 | 说明 |
|---|---|---|
| `@id` | 是 | 小写字母、数字、`-`、`_`、`.`。同 id 视为同一个插件：更新靠它认，存储与配置项按它存。不能与内置插件（`douban`、`tmdb`、`liquid-glass`、`maccms`、`webdav`、`smb`）或已添加的插件（订阅或粘贴的）重名。发布后不要改 |
| `@name` | 是 | 显示名 |
| `@version` | 是 | 正整数。订阅更新时比较，**发新版本必须增大** |
| `@api` | 是 | 插件 API 版本，目前为 `2`，必须与应用的相同：比应用的大时提示更新应用，比应用的小时提示更新插件（旧版本的插件不再支持） |
| `@provides` | 是 | 提供的扩展点：`catalog`、`source`、`resolver`、`theme`，空格分隔，至少一个；写了不认识的报错 |
| `@description` | 否 | 一段说明，显示在插件页与添加确认框里 |
| `@hosts` | 否 | 脚本可访问的域名，空格分隔。见下文“域名” |
| `@imageReferer` | 否 | 加载插件给出的图片（海报、剧照、头像）时带的 Referer，须为 http(s) 地址。豆瓣图片不带会返回 418 |
| `@setting` | 否 | 插件级配置项：`@setting 名称 类型 说明`。见下文“配置项” |
| `@field` | 否 | 实例级配置项（**只用于 `source`**）：`@field 名称 类型 说明` |
| `@option` | `select` 配置项必填 | `select` 配置项的一个选项：`@option 配置项名称 值 显示名` |
| `@match` | `resolver` 必填 | 能解析的地址的域名，写法同 `@hosts` |
| `@login` | 否 | 扫码登录：`@login qrcode 配置项`，配置项是登录得到的凭据存进的那一项（声明过的文本类配置项）。它是 `@setting` 时在插件页登录，是 `@field` 时在添加、编辑播放源时登录。见[扫码登录](login.md) |

一个插件可以同时提供几个扩展点，比如一个站点既有影视资料又能播放，还带一套配色：`@provides catalog source theme`。

每个扩展点的函数放在**与扩展点同名的导出对象**里，宿主按「扩展点.函数名」调用（以这个对象为 `this`）；插件级的 `validate` 导出在顶层。几个扩展点的同名函数（媒体库与播放源都有 `search`、`detail`）因此互不冲突：

```js
export function validate() {}                         // 插件级：测试 @setting（可选）
export const catalog  = { lists, list, detail, search, related };
export const source   = { search: findPlayable, detail: playableDetail, validate: checkSite };
export const theme    = { get };
```

框架只在插件声明了对应扩展点时才调用；声明了却没导出要调用的函数时报“插件没有导出函数 catalog.list”。几个扩展点的同名函数（媒体库与播放源都有 `search`、`detail`）互不干扰，`ext/ntv-native/src/application/runtime.rs` 的测试“一个插件几个扩展点”就是这样一个插件。

提供几个扩展点的插件在「我的 → 插件」里只占一行（副标题列出它提供的功能），按功能筛选时在每个对应的筛选里都出现；插件仓库的索引里用 `provides` 写明（见[发布](publishing.md#插件仓库索引)）。

## 其他语言（`@name:en` 等）

应用显示英文或简体中文。键后带语言标签的行给出那种语言的文字；应用显示这种语言时，它代替不带后缀的那一行，没有这种行的地方仍用不带后缀的文字。不带后缀的行用插件的主要语言写，再补上其他语言：

```js
// @name         豆瓣
// @name:en      Douban
// @description  豆瓣电影与剧集榜单
// @description:en Douban's movie and series rankings
// @setting      TOKEN secret 访问令牌
// @setting:en   TOKEN Access token
// @setting      REGION select 地区
// @setting:en   REGION Region
// @option       REGION cn 中国
// @option:en    REGION cn China
```

| 行 | 给出 |
|---|---|
| `@name:xx 名称` | 显示名 |
| `@description:xx 文字` | 说明 |
| `@setting:xx 配置项 显示名` / `@field:xx 配置项 显示名` | 同一个键不带后缀的行声明的配置项的显示名（类型与 `?` 取那一行的） |
| `@option:xx 配置项 值 显示名` | 已声明选项的显示名 |

`xx` 是语言标签（`en`、`zh`）；应用先找自己语言的标签，再找更短的（`zh-CN` 找 `zh`）。带后缀的行写了插件没声明的配置项或选项时报错。插件自己显示的文字（区块标题、报错）用 `i18n.language` 与 `i18n.pick`（见[宿主 API](host-api.md#i18n语言)）。

## 域名（`@hosts`、`@match`）

| 写法 | 匹配 |
|---|---|
| `example.com` | `example.com` 本身与它的所有子域名（`api.example.com`、`a.b.example.com`） |
| `*.example.com` | 同上（与不写 `*.` 等价） |
| `*` | 任意域名 |

- 大小写不敏感；端口、路径不参与比较；只允许 http / https。
- 地址按 WHATWG URL 规范解析后再比对（与真正发请求用的是同一个解析结果），`https://evil.com\@example.com/` 这类写法绕不过去。
- 重定向的每一跳都重新检查：声明域名上的开放重定向不能把请求带到别处。
- 不写 `@hosts` 就不能联网。

**谨慎用 `*`**：添加和更新时，用户看到的是“可访问：任意域名”。只有地址本来就由用户填写的插件（WebDAV、自建服务）才需要它。

## 配置项（`@setting`、`@field`、`@option`）

```js
// @setting  TMDB_TOKEN  secret   API 读访问令牌
// @setting  PROXY       url?     代理地址
// @setting  ADULT       bool     显示限制级内容
// @setting  REGION      select   地区
// @option   REGION      cn       中国大陆
// @option   REGION      us       美国
// @field    api         url      接口地址
```

| 部分 | 规则 |
|---|---|
| 名称 | 字母开头，字母、数字、`_`。`@setting` 与 `@field` 合在一起不能重名。脚本里是 `config.名称` |
| 类型 | 见下表；文本类（`text`、`secret`、`url`）后面加 `?` 为可选 |
| 说明 | 输入框或开关、选项行的标题；不写时用名称 |

| 类型 | 界面 | 没填时 | 插件拿到的值 |
|---|---|---|---|
| `text` | 输入框 | 必填（`text?` 可不填） | 字符串（去掉首尾空白）；可选项没填时不出现 |
| `secret` | 隐藏输入，编辑页不回显 | 同上 | 同上 |
| `url` | 网址键盘 | 同上 | 同上 |
| `bool` | 开关 | 关 | `true` / `false` |
| `select` | “多选一”行，点按弹出选项 | 第一个选项 | 选中项的值（字符串） |

`select` 的选项用 `@option 配置项名称 值 显示名` 声明，按书写顺序排列；值是存下、交给插件的，显示名是给用户看的（不写时用值）。改显示名不影响用户已经选的值，改值则会让老用户的选择退回第一项。`bool` 与 `select` 总有值，所以不能加 `?`，也不会让插件变成“需要配置”。

两种配置项的区别：

| | `@setting` 插件级 | `@field` 实例级 |
|---|---|---|
| 填几份 | 每个插件一份 | 每个播放源实例一份 |
| 在哪填 | 「我的 → 插件 → 插件页」 | 「我的 → 播放源 → 添加播放源」 |
| 典型用途 | API 令牌、账号、内容偏好、主题配色 | 资源站接口地址、WebDAV 目录、线路偏好 |
| 测试 | 顶层 `validate()`（可选），插件页“保存”时调用 | `source.validate()`（可选），“测试并保存”时调用 |
| 可用于 | 所有扩展点 | 只有 `source` |

- 必填的插件级配置项没填全时，插件不能用作首页来源、不能选为主题、不参与网页解析，用它添加的播放源标“不可用”。
- 值只存在用户设备上，不进插件文件、不进安装包。脚本只拿得到**清单声明过**的项，见[宿主能力 · config](host-api.md#config配置项)。
- 两个 `validate` 都可以返回整理过的值（如规范化后的地址）：宿主只采用这一层声明过、类型对得上的项（`bool` 要布尔值，`select` 要是声明过的选项），见[播放源 · validate](source.md#validate测试连接并整理配置项)与[媒体库 · validate](catalog.md#validate可选)。
- 播放源实例的开关与选项可以在“编辑播放源”里直接改，不重新测试；文本类实例配置项要删掉实例重新添加。

## 校验失败时的提示

| 情况 | 提示（“插件清单无效：”之后） |
|---|---|
| 没有声明块 | 缺少 // ==NTVPlugin== 声明块 |
| 没有结束行 | 缺少 // ==/NTVPlugin== 结束行 |
| 声明块里有代码 | 声明块只能由 // 注释行组成 |
| id 不合规 | @id 应由小写字母、数字、-、_、. 组成 |
| 缺名称 | 缺少 @name |
| 版本不是正整数 | @version 应为正整数 / 缺少 @version（正整数） |
| 缺 API 版本 | 缺少 @api（插件 API 版本） |
| API 版本太新 | 插件需要 API 版本 N，应用只支持到 2，请更新应用 |
| API 版本太旧 | 插件用的是旧的 API 版本 N，应用需要 2，请更新插件 |
| 没写扩展点 | 缺少 @provides（catalog、source、resolver 或 theme） |
| 扩展点拼错 | @provides 不认识「xxx」 |
| 配置项名称或类型不对 | @setting 的名称应为字母开头的字母、数字、_ / @field api 的类型应为 text、secret、url、bool 或 select |
| 开关、选项加了 ? | @setting ADULT：bool 与 select 总有默认值，不能加 ? |
| 选项写法不对 | @option 应写成「配置项名称 值 显示名」 |
| 选项没有对应的配置项 | @option REGION：没有这个配置项 / @option REGION：只有 select 配置项有选项 |
| 选项重复 | @option REGION：选项「cn」重复 |
| select 没有选项 | select 配置项 REGION 要用 @option 声明选项 |
| 配置项重名 | 配置项「api」重名 |
| 非播放源插件写了 @field | @field 只用于提供 source 的插件 |
| 解析插件没写 @match | 提供 resolver 的插件要用 @match 声明能解析的地址 |
| Referer 不是网址 | @imageReferer 应为 http(s) 地址 |
| 语言行写了没有的配置项或选项 | @setting:en TOKEN：没有这个配置项 / @option:en REGION jp：没有这个选项 |
| 语言行没写显示名 | @setting:en 应写成「配置项名称 显示名」 |
| 后缀不是语言标签 | 不是语言标签：@name:english |
