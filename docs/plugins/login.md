# 扫码登录 `@login`

网盘这类要账号的插件，凭据（Cookie、令牌）放在插件级配置项（`@setting`）里。让用户去电脑浏览器复制 Cookie 很麻烦，过期了还得再复制一遍；声明 `@login qrcode` 后，插件页的配置项旁边多一个“扫码登录”：弹出二维码，用手机上的 App 扫码确认，凭据自动写进配置项、保存并测试连接。

完整的例子是 [examples/quark.js](examples/quark.js)（夸克网盘：用夸克 App 扫码，换出登录 Cookie）。

## 清单

```js
// @setting COOKIE secret Cookie      登录得到的凭据存在这里（也可以手动填）
// @login   qrcode
// @hosts   drive.example.com login.example.com   登录要访问的域名也要写上
```

- 目前只有 `qrcode` 一种；写了别的报错；
- 声明了 `@login` 就要有 `@setting`：登录的结果只写进插件级配置项。

## 导出函数

放在导出对象 `login` 里：`export const login = { start, poll }`。

### `start()` → `{ qrcode, session, expiresIn? }`

开始一次扫码登录：

| 字段 | 说明 |
|---|---|
| `qrcode` | 要编码成二维码的文字（一般是登录页网址）。二维码由宿主画，插件不用管图片 |
| `session` | 这次登录的会话：原样交回 `poll(session)`，插件自己定的写法（如服务器给的令牌） |
| `expiresIn` | 可选，二维码多少秒后过期；不写时等 `poll` 说 `expired` |

### `poll(session)` → `{ status, settings? }`

宿主每 2 秒调一次，直到登录成功、过期，或用户关掉面板（进行中的调用随之取消）：

| `status` | 界面 |
|---|---|
| `waiting` | 等待扫码 |
| `scanned` | 已扫码，等待确认 |
| `expired` | 二维码已过期，用户点“刷新”重新开始（再调 `start`） |
| `done` | 登录成功：`settings` 里是要写进的插件级配置项，如 `{ COOKIE: "…" }` |

- `settings` 按 `validate` 同样的规则采用：只收声明过的 `@setting`，类型要对得上；一项都没采用时报错；
- 写进配置项后，宿主像用户点了“保存”一样调顶层的 `validate()` 测试连接；
- 查询偶尔失败（网络抖一下）不打断，连续失败 3 次才显示原因，用户可以重试；
- 不认识的 `status` 当作 `waiting`。

```js
export const login = {
  async start() {
    const r = JSON.parse(await http.get("https://login.example.com/qr/token"));
    return { qrcode: `https://login.example.com/scan?t=${r.token}`, session: r.token, expiresIn: 120 };
  },
  async poll(token) {
    const r = await http.request({ url: `https://login.example.com/qr/state?t=${token}`, redirect: "manual" });
    const state = JSON.parse(r.body).state;
    if (state === "confirmed") {
      const cookie = r.setCookie.map((c) => c.split(";")[0]).join("; ");
      return { status: "done", settings: { COOKIE: cookie } };
    }
    return { status: state === "timeout" ? "expired" : state === "scanned" ? "scanned" : "waiting" };
  },
};
```

## 建议

- 凭据会过期的（短期凭据随响应换发），按[宿主能力 · storage](host-api.md#storage插件存储)存下换发的新值；长期凭据失效时抛出明确的原因（“Cookie 已失效，请重新扫码登录”），用户再扫一次即可；
- 登录用到的接口（取令牌、查询、换 Cookie）的域名都要写进 `@hosts`；
- 换 Cookie 的接口常有重定向、每一跳都设 Cookie：用 `redirect: "manual"` 逐跳收集 `setCookie`（见夸克示例的 `cookieOfTicket`）。
