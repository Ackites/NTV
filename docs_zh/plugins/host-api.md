# 宿主能力

插件脚本在沙箱里执行：引擎是 QuickJS（与 nsh 运行应用界面的是同一份），每次调用一个全新的上下文（每个工作线程复用干净的运行时）。沙箱外能做的事只有宿主装上的这几个全局对象：

| 全局 | 用途 |
|---|---|
| [`config`](#config配置项) | 用户填写的配置项（只读） |
| [`http`](#http联网) | 联网：`get` 取文本、`request` 任意请求 |
| [`util`](#util工具) | Base64、哈希与 HMAC、解析 JSON（大整数不丢精度）与 XML、拼接地址、等待 |
| [`html`](#html解析网页) | 解析网页，用 CSS 选择器查找元素 |
| [`crypto`](#crypto加解密) | AES / DES / 3DES 加解密、RSA 公钥加密、随机字节、编码转换 |
| [`storage`](#storage插件存储) | 插件自己的持久化键值 |
| [`cache`](#cache内存缓存) | 插件的内存缓存：带有效期，跨调用共享，不落盘 |
| [`smb`](#smbsmb-共享) | 列 SMB 共享里的目录 |
| [`media`](#media认片) | 从文件名、文件夹名认影片：片名、季集、版本，把一层目录归成影片，字幕配给视频 |
| [`console`](#console日志) | 写应用日志 |

另外是 JavaScript 标准库（ES2023）：`Promise` 与 `async/await`、`JSON`、`RegExp`、`Map`/`Set`、`Date`、`Math`、`BigInt`、`Proxy`/`Reflect`、`encodeURIComponent`、`atob`/`btoa`、`queueMicrotask` 等。

**没有**：`fetch`、`setTimeout`/`setInterval`（等待用 `util.sleep`）、`URL` 类（拼地址用 `util.resolveUrl`）、`TextEncoder`、`Intl`（`localeCompare` 可用但不分语言）、`structuredClone`、`require`，也**不能 `import` 别的文件**：一个插件就是一个文件。

## 调用模型

- 宿主调用插件导出的函数，参数依次传入（JSON 值），等返回值；`async` 函数等它的 Promise 完成。
- 返回值转成 JSON：`undefined` 当作 `null`，函数、`Symbol` 这类 JSON 表示不了的丢掉。返回值随后按扩展点的约定整理（见各扩展点文档）。
- **每次调用都是新环境**：模块顶层每次都会执行一遍；顶层变量、闭包里的缓存都留不到下一次。要留的放 `storage`。顶层别做费事的事。
- 同一个插件可能被同时调用多次（首页十几个榜单并发加载），各次调用互不影响。

## 限制

| 项 | 上限 | 超出时 |
|---|---|---|
| 内存 | 每次调用 64 MB（`html.parse` 的文档另有 128 MB）；同时运行的插件调用合计 256 MB（含文档） | 调用失败：“插件的 catalog.list 出错：内存不够用（一次调用最多 64 MB，同时运行的插件合计最多 256 MB）” |
| 栈 | 1 MB | `RangeError`（过深的递归），可以 catch |
| 执行量 | 约 4 亿条指令（等待网络的时间不算） | 调用被中断：“插件的 catalog.list 出错：执行太久（可能是死循环），已中断” |
| 单个请求 | 15 秒超时；重定向最多 5 次 | 抛错：“请求超时” / “重定向次数过多” |
| 同一站点同时的请求 | 所有插件合计 6 个 | 多出的排队，前面的完成一个放一个（排队的时间算在调用的 30 秒内） |
| 一次调用 | 30 秒（网络等待算在内） | 调用被中断：“插件的 catalog.list 出错：超过 30 秒没有完成，已中断” |
| 插件存储 | 每个插件 256 KB | `storage.set` 抛错 |
| `util.sleep` | 一次最长 10 秒 | 按 10 秒等 |
| 插件文件 | 512 KB（订阅时下载） | 拒绝添加 |

解析一页接口数据通常只要一两毫秒（桌面实测：解析一页 83 KB 的豆瓣榜单约 0.7 ms），离上限很远。插件在专用的插件线程上执行（2～4 个线程并行），不会让界面卡顿；同一份源码只编译一次。

**取消**：界面不再需要结果时（离开页面、换了关键词），应用会取消这次调用：等待中的请求与 `util.sleep` 立即抛出 `code` 为 `CANCELLED` 的错误，之后的脚本也不再执行。插件不用为此做任何事，但不要指望 `catch` 住它之后还能继续干活。

## 错误

- 插件里 `throw new Error(i18n.pick({ en: "reason", zh: "原因" }))`，用户看到“插件的 list 出错：原因”（英文界面下是英文的那句）。`TypeError` 等其他类型会带上类型名（“TypeError: …”），便于排查。
- 完整信息（含脚本里的调用栈）写进应用日志（见[调试](debugging.md#看日志)）。
- 宿主函数的失败（网络错误、域名不允许、非 2xx）都是普通的 `Error`，可以 `try/catch` 后降级处理，比如演职员请求失败时只返回基本资料。
- 它们的 message 是给人看的，随应用的语言变，所以判断时看 `e.code`（SDK 里的 `HostError`）：`CANCELLED`（应用不再需要结果）、`DEADLINE`（调用超过时限）、`TIMEOUT`（请求超时没有应答）、`NETWORK`（DNS、连接、TLS）、`HTTP`（`http.get` 收到非 2xx，状态码在 `e.status`）。其他失败没有 code。

---

## `i18n`：语言

应用显示的语言，用于插件自己生成的文字（区块标题、报错），以及结果随语言变的请求（接口的 `language` 参数）。

| 名称 | 说明 |
|---|---|
| `i18n.language` | `"en"` 或 `"zh"`：这次调用所用的语言，即发起调用的页面显示的语言 |
| `i18n.pick(texts)` | 从按语言给出的对象里取这种语言的文字，没有就取英文，再没有就取第一个；参数不是对象时抛 `TypeError` |

```js
throw new Error(i18n.pick({ en: "Fill in the access token first", zh: "请先填写访问令牌" }));
const url = `${API}/movie/${id}?language=${i18n.language === "zh" ? "zh-CN" : "en-US"}`;
```

插件的 `cache` 按语言分开存，一种语言算出的结果不会在另一种语言下取到。清单自己的文字写在带后缀的行里（`@name:en`，见[清单](manifest.md#其他语言nameen-等)）。

## `config`：配置项

清单 `@setting` 与 `@field` 声明的配置项，合在一个只读对象里，按类型给出：

```js
// @setting TOKEN  secret 访问令牌
// @setting HD     bool   只要高清
// @setting REGION select 地区
// @option  REGION cn 中国大陆
// @option  REGION us 美国
// @field   url    url    站点地址

const headers = { Authorization: `Bearer ${config.TOKEN}` };
const base = config.url;
if (config.HD) { /* true / false */ }
const region = config.REGION; // "cn" 或 "us"，没选时是第一项 "cn"
```

- 只有**声明过**的名称。文本类（`text` / `secret` / `url`）是去掉首尾空白的字符串，用户没填的**不存在**（`config.TOKEN === undefined`）；`bool` 总是 `true` / `false`（没动过为 `false`）；`select` 总是某个选项的值（没选过为第一项）。
- 播放源插件被调用时，`config` 里是插件级配置项加上**这一个实例**的配置项。
- 对象已冻结，改它在模块（严格模式）里抛 `TypeError`。
- 没填时最好给出明确的提示，而不是发一个必然失败的请求：

```js
function token() {
  if (!config.TOKEN) throw new Error("请先在“我的 → 插件 → 示例”中填写访问令牌");
  return config.TOKEN;
}
```

---

## `http`：联网

只能访问清单 `@hosts` 声明的域名（含子域名，`*` 为任意），只允许 http / https，重定向每一跳都检查。不在声明内时抛错“不允许访问 …：不在插件声明的域名内”，请求根本不会发出。

没给 `User-Agent` 时带应用默认的（`Mozilla/5.0 (Linux; Android 15) NTV/0.1`）。

### `http.get(url, headers?, options?)` → `Promise<string>`

最常用的写法：GET，自动跟随重定向，返回响应文本（按编码解码：BOM → `Content-Type` 的 charset → XML 声明 → 合法 UTF-8 → GB18030，GBK 的老站点也能直接拿到正确的文字）。**非 2xx 抛错**，消息形如“服务器返回 HTTP 404”。

```js
const data = JSON.parse(await http.get(`${API}/movie/${id}`, { Referer: "https://m.douban.com/" }));
```

`options.cache`：缓存秒数，见下文“缓存”。

区分“没有这一条”与真正的错误：

```js
try {
  subject = JSON.parse(await http.get(url));
} catch (e) {
  if (e?.code === "HTTP" && e.status === 404) return null;
  throw e;
}
```

### `http.request(options)` → `Promise<Response>`

任意方法、带请求体、看响应头。**不因状态码抛错**（网络错误、域名不允许仍然抛）。

| 选项 | 默认 | 说明 |
|---|---|---|
| `url` | 必填 | 地址 |
| `method` | `"GET"` | 任意方法名（字母），如 `POST`、`PUT`、`PROPFIND`、`DELETE`、`HEAD`；大小写不敏感 |
| `headers` | `{}` | 请求头，值须为字符串 |
| `body` | 无 | 请求体，字符串（按 UTF-8 发出）。JSON 请自己 `JSON.stringify` 并设 `Content-Type` |
| `redirect` | `"follow"` | `"manual"` 时不跟随：3xx 原样交回，目标在 `headers.location` |
| `responseType` | `"text"` | `"base64"` 时正文为 Base64（图片、二进制） |
| `cache` | 不缓存 | 缓存秒数，见下文“缓存” |

| 响应字段 | 说明 |
|---|---|
| `status` | 状态码 |
| `url` | 最后一跳的地址（跟随了重定向时与请求的不同） |
| `headers` | 响应头，名称**小写**；同名的按标准用“, ”合并 |
| `setCookie` | 所有 `Set-Cookie` 的值（数组；它们不能合并） |
| `body` | 正文：文本（编码规则同 `http.get`），或 Base64 |

重定向按 Fetch 规范处理：303 一律改成不带正文的 GET；301、302 的 POST 改成 GET；307、308 原样重发。跳到别的源（协议、主机或端口与上一跳不同，比如网盘把下载跳到 CDN）时，去掉 `Authorization`、`Cookie`、`Proxy-Authorization` 请求头：只对最初那个站有效的凭据不会被带到别处。别的源也要凭据时，用 `redirect: "manual"` 取出 `headers.location`，自己再发一次。

```js
// 登录，记下 Cookie
const r = await http.request({
  method: "POST",
  url: "https://api.example.com/login",
  headers: { "Content-Type": "application/json" },
  body: JSON.stringify({ user: config.USER, password: config.PASSWORD }),
});
if (r.status !== 200) throw new Error(`登录失败（HTTP ${r.status}）`);
const cookie = r.setCookie.map((c) => c.split(";")[0]).join("; ");
storage.set("cookie", cookie);

// WebDAV 列目录
const list = await http.request({
  method: "PROPFIND",
  url: root,
  headers: { Authorization: "Basic " + util.base64Encode(`${user}:${pass}`), Depth: "1" },
});
const tree = util.parseXml(list.body);
```

---


### 缓存

请求写了 `cache: 秒数`，有效期内**完全相同**的请求（方法、地址、请求头、请求体、是否跟随重定向都相同）直接用上次的响应，不再联网：

```js
// 分类目录十分钟内不重取
const tree = JSON.parse(await http.get(`${API}/categories`, {}, { cache: 600 }));
// http.request 也一样
const r = await http.request({ method: "PROPFIND", url: base, headers: { Depth: "1" }, cache: 600 });
```

- 只缓存 2xx 响应；单个响应超过 2 MB 不缓存；有效期最长一天（写得更长按一天算；0、负数或不是数字时不缓存）；
- 按插件隔开：别的插件看不到你的缓存；
- 同一时刻同样的请求只发一次：几次调用（或 `Promise.all` 里几处）同时请求同一个可缓存的地址时，第一个去请求，其余等它的结果；它失败或被取消时，等着的各自重新请求；
- 放在内存里，所有插件合计 16 MB，最久没用的先丢；应用重启后清空。要跨重启保留的数据（登录令牌）放 `storage`；
- 会变的数据（搜索结果、播放地址、带签名的直链）别缓存，或者缓存很短。

## `util`：工具

在 Rust 里实现，比在脚本里自己写快得多。参数按 JS 规则转成字符串。

| 函数 | 返回 | 说明 |
|---|---|---|
| `util.base64Encode(text)` | 字符串 | 按 UTF-8 编码后转 Base64 |
| `util.base64Decode(text)` | 字符串 | Base64 → 按 UTF-8 解码的文本；兼容 URL 安全字母表（`-_`）与缺少的 `=` 填充；不是 UTF-8 的字节换成替换字符 |
| `util.hash(algorithm, text, options?)` | 小写十六进制 | `"md5"`、`"sha1"`、`"sha256"`、`"sha384"`、`"sha512"`；默认按 UTF-8 计算。`options.input` / `options.output` 改输入、输出的编码（见下文 `crypto` 的编码），如 `{ output: "base64" }` |
| `util.hmac(algorithm, key, text, options?)` | 小写十六进制 | 同上五种算法的 HMAC；`options.key` / `input` / `output` 指定编码 |
| `util.parseJson(text)` | 值 | 与 `JSON.parse` 相同，但超出 JS 安全整数（±2^53）的整数交成字符串，不丢精度（资源站的雪花 id 常有 18 位）；开头的 BOM 忽略。没有 16 位以上的数字时与 `JSON.parse` 一样快 |
| `util.parseXml(text)` | 元素树 | 见下 |
| `util.resolveUrl(base, ref)` | 字符串 | 按 WHATWG URL 规范拼接：`resolveUrl("https://a.com/x/index.m3u8", "../seg/1.ts")` → `https://a.com/seg/1.ts`；也可用来规范化地址（`resolveUrl(url, "")`，中文会被百分号编码） |
| `util.sleep(ms)` | `Promise` | 等待（最长 10 秒），如轮询转码状态 |

`util.parseXml` 的元素：

```js
{ tag: "response", attrs: { id: "1" }, text: "直接文本（已去首尾空白，CDATA 亦可）", children: [/* 子元素 */] }
```

- `tag` 不含命名空间前缀：`<d:href>` 的 `tag` 是 `"href"`；
- `text` 只是这个元素自己的直接文本，不含子元素的；
- 格式错误抛错“XML 格式错误：…”。可以有 DOCTYPE，但声明了 `<!ENTITY>` 的文档不收（每次引用都重复一遍实体，几 KB 能展开成几个 GB），超过 8 MB、一个元素超过 256 个属性、超过 50 万个节点的也不收。

```js
const hrefs = util
  .parseXml(xml)
  .children.filter((n) => n.tag === "response")
  .map((n) => n.children.find((c) => c.tag === "href").text);
```

签名的例子：

```js
const ts = String(Math.floor(Date.now() / 1000));
const sign = util.hmac("sha256", config.SECRET, `${path}\n${ts}`);
```

---

## `html`：解析网页

刮削网页的播放源、解析插件用它代替正则：按浏览器的规则解析（html5ever，残缺的标签、没闭合的段落都能容忍），用 CSS 选择器查找元素。

```js
const doc = html.parse(await http.get(`${base}/search?wd=${encodeURIComponent(keyword)}`));
const items = doc.select("ul.list > li").map((li) => {
  const a = li.selectOne("a");
  return { id: a.attr("href"), title: a.attr("title") || a.text, cover: li.selectOne("img")?.attr("data-src") };
});
// 播放页里的 var player_aaaa = {...}
const script = doc.select("script").find((s) => s.rawText.includes("player_aaaa"));
const player = JSON.parse(script.rawText.match(/player_aaaa\s*=\s*(\{.*?\})\s*</s)?.[1] ?? "{}");
```

`html.parse(text)` 得到文档。文档与元素是同一种节点：

| 成员 | 说明 |
|---|---|
| `select(css)` | 后代里匹配选择器的元素，按文档顺序的数组；选择器无效时抛错“CSS 选择器无效：…” |
| `selectOne(css)` | 第一个匹配的元素，没有时为 `null` |
| `attr(name)` | 属性值，没有时为 `null` |
| `tag` | 小写标签名（文档为 `null`） |
| `attrs` | 全部属性（对象） |
| `text` | 全部文字，连续空白合成一个空格、去掉首尾空白：取标题、简介用它 |
| `rawText` | 全部文字原样：取 `<script>` 里的代码用它 |
| `html` / `outerHtml` | 内部 / 连同自身的 HTML |
| `children` | 子元素数组 |
| `parent` | 父节点：根元素 `<html>` 的父节点是文档，文档为 `null` |

- 选择器是 CSS Selectors Level 4 的常用部分：标签、类、id、属性（`[href^="/v/"]`、`[data-id]`）、组合（空格、`>`、`+`、`~`）、`:first-child`、`:nth-child(2n)`、`:not(...)`、`:has(...)`、`:scope`（元素上调用时指它自己：`li.select(":scope > a")`）等；
- 节点只是句柄（树在宿主里），每次取成员都现算：循环里反复用的值先存到变量里；`JSON.stringify(节点)` 是 `{}`，要输出请取出需要的字段；
- 一次最多解析 8 MB；一次调用留着的文档合计最多 128 MB，也算进 256 MB 的总额（按节点、属性与文字估算；文档的节点都不再被引用，就不再计入），超出时 `html.parse` 抛错：解析一页、取完要的就放手。解析超过 5 秒就放弃（普通页面只要几毫秒，刻意构造的标记可能要几分钟）。相对地址用 `util.resolveUrl(页面地址, href)` 补全。

## `crypto`：加解密

解析站常把播放地址加密，登录页常用 RSA 公钥加密密码。这些都在 Rust 里做（快，也不会写错），插件不必自带 crypto-js。

二进制都写成字符串，编码由 `encoding` 指定：

| 编码 | 说明 |
|---|---|
| `utf8` | 文本 |
| `hex` | 十六进制 |
| `base64` | Base64；解码时兼容 URL 安全字母表（`-_`）与缺少的 `=` |
| `latin1` | 一个字符一个字节（crypto-js 的 `Latin1`） |

### `crypto.encrypt(options)` / `crypto.decrypt(options)` → 字符串

| 选项 | 默认 | 说明 |
|---|---|---|
| `cipher` | 必填 | `aes-ecb`、`aes-cbc`、`aes-ctr`、`aes-gcm`、`des-ecb`、`des-cbc`、`3des-ecb`、`3des-cbc`。AES-128/192/256 按密钥长度（16/24/32 字节），DES 8 字节，3DES 16 或 24 字节 |
| `key` | 必填 | 密钥 |
| `iv` | 无 | 初始向量：CBC / CTR 与块长相同（AES 16、DES 8 字节）；GCM 为 12 字节的 nonce；ECB 不用 |
| `data` | 必填 | 加密时是明文，解密时是密文 |
| `padding` | `pkcs7` | ECB / CBC 的填充：`pkcs7`（crypto-js 默认）、`zero`（补零）、`none`（长度须为块长的整数倍） |
| `encoding` | 见说明 | `{ key, iv, data, output }`：密钥与 iv 默认 `utf8`；加密时 `data` 默认 `utf8`、输出 `base64`，解密反过来 |

GCM 的认证标签附在密文末尾（与 WebCrypto 相同）。解密失败（密钥、iv、填充不对）时抛出按应用语言写的原因。

```js
// 页面里：var key = "0123456789abcdef", iv = "fedcba9876543210"; play(decrypt(data))
const url = crypto.decrypt({ cipher: "aes-cbc", key, iv, data: encrypted });
// 密钥是十六进制、密文是十六进制
const url2 = crypto.decrypt({ cipher: "aes-ecb", key: keyHex, data: hexData, encoding: { key: "hex", data: "hex" } });
```

### `crypto.rsaEncrypt(options)` → 字符串

| 选项 | 默认 | 说明 |
|---|---|---|
| `publicKey` | 必填 | 公钥：PEM（`BEGIN PUBLIC KEY` 或 `BEGIN RSA PUBLIC KEY`，写成一行也行），或只有 Base64 的密钥体；最多 8192 位，指数要小于模数 |
| `data` | 必填 | 明文 |
| `padding` | `pkcs1` | `pkcs1`（JSEncrypt 用的）、`oaep-sha1`、`oaep-sha256` |
| `encoding` | `{ data: "utf8", output: "base64" }` | 同上 |

带随机填充：同样的输入每次结果都不同，这是正常的。

### 其他

| 函数 | 说明 |
|---|---|
| `crypto.randomBytes(n, encoding?)` | `n`（1～1024）个随机字节，默认十六进制：做 nonce、设备 id |
| `crypto.convert(text, from, to)` | 编码转换：`crypto.convert(hexText, "hex", "base64")` |

## `storage`：插件存储

插件自己的持久化键值，按插件 id 隔开（插件之间互相看不到），重启应用、更新插件都还在，**卸载插件时删除**。用来保存登录状态、刷新后的令牌、目录缓存。

| 函数 | 说明 |
|---|---|
| `storage.get(key)` | 字符串，没有时 `null` |
| `storage.set(key, value)` | 值**必须是字符串**（对象先 `JSON.stringify`，否则抛 `TypeError`）；写入立即生效（之后的 `get`、别的调用都能读到），这次调用结束时写盘（一次调用里写多少次都只写一次文件） |
| `storage.remove(key)` | 删除一项 |
| `storage.keys()` | 全部键的数组 |

每个插件键与值合计最多 256 KB，超出时 `set` 抛错“插件存储已满”。存储是同步的。

带过期时间的缓存：

```js
async function cached(key, ttlMs, load) {
  const hit = storage.get(key);
  if (hit) {
    const { at, value } = JSON.parse(hit);
    if (Date.now() - at < ttlMs) return value;
  }
  const value = await load();
  storage.set(key, JSON.stringify({ at: Date.now(), value }));
  return value;
}

const token = await cached("token", 50 * 60 * 1000, refreshToken);
```

注意：同一个插件的几次调用可能同时在跑，它们读写的是同一份存储，后写的覆盖先写的。不要指望“读-改-写”之间没有别人插进来；缓存这种覆盖了也没关系的数据最合适。

---

## `cache`：内存缓存

“刚算过的结果”放这里，下一次调用直接用：带有效期，跨调用、跨插件线程共享，只在内存里（读写不碰磁盘），应用重启后清空。

| 函数 | 说明 |
|---|---|
| `cache.get(key)` | 有效期内的值（字符串），没有或过期时为 `null` |
| `cache.set(key, value, seconds)` | 存一个字符串 `seconds` 秒（最长一天）；值不是字符串时抛 `TypeError`，有效期不是正数时抛错；单项超过 1 MB 时不存 |
| `cache.remove(key)` | 删掉 |

```js
// 苹果 CMS：搜索结果里已经带着每部影片的线路，留十分钟给紧接着的 detail 用（点播放时每个候选省一次请求）
for (const v of items) cache.set(`detail ${api} ${v.id}`, JSON.stringify(v), 600);
// detail 里先看缓存
const hit = cache.get(`detail ${api} ${id}`);
if (hit) return JSON.parse(hit);
```

- 按插件隔开：别的插件看不到；同一个插件的多个实例（多个资源站）共用，键里带上实例的地址；同一个地址的内容因账号而不同的（WebDAV、SMB 的目录列表），还要带上账号的摘要（不把密码写进键里）；
- 所有插件合计 8 MB，每项按键与值的字节另加约 256 字节计；满了从最久没用的丢起，一次丢到九成：**随时可能取不到**，没命中时照常去取数据；
- 与 `storage` 的分工：要跨重启保留的（登录令牌）放 `storage`；能重新算出来、只是想省一次请求的放 `cache`；
  整个 HTTP 响应能直接复用的，用请求上的 `cache: 秒数`（见上文“缓存”）更省事。

## `smb`：SMB 共享

局域网里的 Windows 共享文件夹、NAS（SMB 2/3，不支持 SMB1）。地址写成 `smb://主机[:端口]/共享名/路径`，中文等按 URL 规则编码（`encodeURIComponent` 每一级）；主机要在 `@hosts` 里（地址由用户填写时写 `*`）。

| 函数 | 说明 |
|---|---|
| `smb.list(url, { username?, password? }?)` | 列出目录：`[{ name, dir, size }]`，按名字排好，不含 `.` 与 `..`，最多一万项；没给用户名时以访客登录。登录被拒后，同一组用户名与密码 10 分钟内不再去登录，直接抛登录失败（Windows 默认 10 分钟内失败 10 次就锁账号）。出错时抛按应用语言写的原因（“SMB 登录失败：用户名或密码不对”“SMB 共享里找不到这个文件或目录”“连不上 SMB 服务器：…”） |

```js
const entries = await smb.list("smb://192.168.1.10/%E5%BD%B1%E8%A7%86/", { username: config.username, password: config.password });
// [{ name: "肖申克的救赎 (1994).mkv", dir: false, size: 8589934592 }, { name: "请回答1988", dir: true, size: 0 }]
```

读文件不在这里：选集写 `smb://` 地址，账号放在 `headers` 的 `Authorization: "Basic " + util.base64Encode(用户 + ":" + 密码)` 里（与 WebDAV 一样，不要写进地址：地址会存进播放历史与下载记录），播放、下载与投屏由宿主自己读。外挂字幕的地址也可以是 `smb://`。每次调用会连到服务器（同一个服务器与用户共用一条连接），列表放进 `cache` 几分钟。完整的例子是内置的 SMB 插件 `ext/ntv-native/plugins/smb.js`。

## `media`：认片

网盘、WebDAV、SMB 这类存储播放源只有文件名。认片的规则由宿主做（Rust，`domain/naming`），各插件共用一份、一起改进；插件只负责列目录。

| 函数 | 说明 |
|---|---|
| `media.parseName(name)` | 一个文件名或文件夹名 → `{ title, aliases, year, season, episode, part, version, extra, video }`；认不出片名时 `title` 为空串 |
| `media.classify(folder, entries)` | 一层目录 → `{ works, folders, subtitleFolders }`：`folder` 是这个目录的名字（根目录为空串），`entries` 是 `[{ name, dir?, size?, folder? }]`（可以带别的字段，原样不用）；`folders` 是要往下走的子目录、`subtitleFolders` 是字幕文件夹（`Subs`、`字幕`）在 `entries` 里的下标；字幕文件夹里的文件写上 `folder`（那个字幕文件夹的下标），见下文“外挂字幕” |

`parseName` 认得出的写法：

- 发布名：`生化危机：爆发夜.Resident.Evil.2026.2160p.WEB-DL.HDR.DV.mkv` → 片名“生化危机：爆发夜”、别名“Resident Evil”、2026、版本“4K 杜比视界”；片名到第一个季集、发布标注（分辨率、片源、编码、音频、HDR）或中文标注（中英双字、国语、高码率、蓝光原盘、全16集……）为止；
- 年份：独立的、括号里的；片名里的数字不算（“请回答1988”“流浪地球2”），有两个时取后一个（“Blade Runner 2049 2017”）；
- 季集：`S01E02`、`1x02`、`E02` / `EP 02`、第二季 / 第3集 / 第五期、`Season 2`、字幕组的 `[120]`、`Show - 01`，只有一个小数字的文件名（`05.mp4`）；分段：`CD1`、`Part 2`、（上）/（下）；
- 网站广告（`【xx网 www.xx.com】`、`[电影天堂www…]`）、字幕组与分类标签（`[GM-Team][国漫]`）去掉；《书名号》里的就是片名；防屏蔽的“【标.准.人】”拼回“标准人”；“H 好搭档”的首字母归档前缀去掉；
- 中英混写拆开：中文是片名，英文进 `aliases`（刮削时片名搜不到再用它搜）；
- `extra`：预告、花絮、样片；`video`：扩展名是 22 种已识别视频/光盘扩展名之一（含 `m2ts`、`vob`、`rmvb`、`wmv`、`iso` 等）。

`classify` 的 `works` 是认出的影片：

```js
{
  key: "m:生化危机爆发夜:2026",  // 在这个目录里的标识：写进影片 id，详情时用同样的目录名再归类一次、按它找回来
  kind: "movie",                 // "movie" | "tv"
  title: "生化危机：爆发夜",     // 剧集带“第N季”（刮削按它认季）
  aliases: ["Resident Evil"],
  year: "2026",
  season: null,
  lines: [                       // 一个版本一条线路，画质高的在前（同样分辨率 HDR10、SDR、杜比视界）
    { name: "4K 杜比视界", files: [{ index: 0, name: "正片", subtitles: [{ index: 2, format: "ass", name: "简体中文", language: "zh-Hans" }] }] },
    { name: "1080P", files: [{ index: 1, name: "正片", subtitles: [] }] },
  ],
}
```

- 文件名认不出片名（`2026.2160p.WEB-DL.mkv`、`第05集.mp4`）用所在文件夹的名字；目录里只认出一部、文件夹名又更像片名（带年份或发布标注、是中文而文件名不是、两者互相包含）时，片名用文件夹的、文件里的作别名。“电影”“影视”“来自：分享”这类收纳用的文件夹名不当片名；
- 剧集：带集号的视频按“片名 + 季”合成一部，线路里按集排（集名“第N集”），几个版本各一条线路；电影：分段合成一条线路（“第N部分”）；样片、花絮不算；
- 只有一个版本、没写画质时线路名是空串，插件用自己的名字（“原画”“SMB”）；
- 季文件夹（`Season 1`、“第2季（2026）【共16集】”）是一部：带 `folder`（它的下标）与 `context`（列那个目录时作为 `folder` 交给 `classify` 的名字，如“好搭档 第1季 (2024)”），`lines` 为空；
- 有 `BDMV`（蓝光）或 `VIDEO_TS`（DVD）的目录本身是一部原盘：`disc: true`、`lines` 为空，正片由插件在 `BDMV/STREAM`（最大的 `.m2ts`）或 `VIDEO_TS`（最大主标题集的 `VTS_XX_[1-9].VOB`，跳过菜单）里找；
- 花絮、字幕、系统文件夹（`Extras`、`@eaDir`）跳过。

### 外挂字幕

`classify` 把目录里全部 9 种受支持格式的字幕文件（`.srt`、`.ass` / `.ssa`、`.vtt`、`.sup`、`.sub`、`.idx`、`.smi` / `.sami`、`.ttml` / `.dfxp`、`.lrc`）配给各个视频，写在线路里每个文件的 `subtitles`：`{ index, format, name?, language? }`，中文在前。同目录下同名的 VobSub `.idx` 索引与 `.sub` 数据配对时只保留 `.idx`（播放器会自动拉取同伴 `.sub`），独立的 `.sub` 文本字幕照常保留。插件把 `index` 换成字幕文件的地址，放进选集的 [`subtitles`](source.md#详情-sourcedetail)（`format` 照抄：网盘直链没有扩展名时靠它）。

一条字幕依次按下面的规则找视频，前一条配上了就不看后面的：

1. **同名开头**：字幕名以视频名（去掉扩展名）开头、后面是分隔符或什么都没有（`电影.mkv` 配 `电影.chs.ass`、`电影.srt`）；几个视频都对得上时取名字最长的（`S01E01.Extended`）；
2. **集号**：字幕名里认出集号（`Show.S01E02.chs.srt`、`第02集.ass`、`02.chs.srt`），配给同一季同一集，几个版本的同一集都配；目录里有几部剧时片名还要对得上（片名或别名）；
3. **唯一一部电影**：目录里只认出一部电影（不分段）时，其余的字幕都归它的每个版本（`Subs/2_English.srt`）。

字幕名末尾的标注认成语言与显示名：`chs` / `sc` / `简体` / `zh-CN` → 简体中文（`zh-Hans`），`cht` / `tc` / `繁中` / `zh-TW` → 繁体中文（`zh-Hant`），`chi` / `中文` → 中文（`zh`），`eng` / `英文` → 英语，`jpn` → 日语，`kor` → 韩语；`简英`、`chs&eng` 这类双语写作“简体中文 / 英语”、语言按中文；认不出的说明词跟在后面（“英语 SDH”）；开头的序号（`2_English` 的 2）去掉；什么都没写的没有名字（播放器叫它“字幕 N”）。

**字幕文件夹**：`subtitleFolders` 里的子目录（`Subs`、`Sub`、`Subtitles`、`字幕`）不往下走。详情时把它也列出来，里面的文件带上 `folder`（字幕文件夹的下标）追加到 `entries` 后面，再归类一次；带 `folder` 的只拿来配字幕，不算视频。只看字幕文件夹里直接放着的文件（不再往下一层）：

```js
async function shelveWithSubtitles(dir, name) {
  const entries = await list(dir);
  const shelf = media.classify(name, entries);
  if (shelf.subtitleFolders.length === 0) return { entries, works: shelf.works };
  const all = [...entries];
  for (const i of shelf.subtitleFolders) {
    for (const e of await list(entries[i].url).catch(() => [])) if (!e.dir) all.push({ ...e, folder: i });
  }
  return { entries: all, works: media.classify(name, all).works };
}
```

`search`、`browse` 用不到字幕，不用列字幕文件夹。

只做计算、不联网，一次最多 20000 项。内置的 WebDAV、SMB 插件（`ext/ntv-native/plugins/webdav.js`、`smb.js`）与示例 [夸克插件](../../plugin-sdk/examples/quark/src/index.js) 的 `search`、`detail`、`browse` 都用它。

## `console`：日志

`console.log` / `info` / `debug`（信息）、`console.warn`（警告）、`console.error`（错误），写进应用日志，前缀 `ntv.plugin[插件 id]`。参数用空格连接，对象写成 JSON。

```js
console.log("列表", id, { page, count: items.length });
// ntv.plugin[douban]: 列表 movie_top250 {"page":1,"count":20}
```

用户看不到日志；它是给开发者调试用的（看法见[调试](debugging.md#看日志)）。不要打印配置项里的密钥。
