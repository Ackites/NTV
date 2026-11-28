// ==NTVPlugin==
// @id          quark-example
// @name        夸克网盘
// @version     1
// @api         2
// @provides    source resolver
// @description 把夸克网盘里的影视目录当作播放源：子文件夹是剧集（一个视频一集），视频文件是电影。原画播放，4 条连接分段并发（夸克按单条连接限速），直链过期自动续期
// @hosts       drive.quark.cn
// @match       drive.quark.cn
// @setting     COOKIE secret Cookie（在电脑浏览器登录 pan.quark.cn 后，从开发者工具复制请求头里的 Cookie）
// @field       folder text? 影视目录（如 /影视，不填为网盘根目录）
// ==/NTVPlugin==

// @ts-check
/// <reference path="../ntv-plugin.d.ts" />

// - connections: 4: Quark throttles the sustained throughput of each connection (about 10 Mbps each, while 4 pulling neighbouring ranges reach about 300 Mbps
//   and 8 get throttled), so the host pulls one file over 4 connections in parallel ranges and even a 4K Blu-ray plays smoothly;
// - the episode URL is stable (by file id) and the host uses it as the file's identity: the download cache, resuming and the renewal all go by it, whatever the different direct link;

const API = "https://drive.quark.cn/1/clouddrive";
/** The Quark PC client's UA, which alone the direct links accept (the same as OpenList and quarkdrive-webdav). */
const UA =
  "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) quark-cloud-drive/2.5.20 Chrome/100.0.4896.160 Electron/18.3.5.4-b478491100 Safari/537.36 Channel/pckk_other_ch";
const REFERER = "https://pan.quark.cn/";
const PLAY = "https://drive.quark.cn/ntv/play?fid=";
/** How many connections to use: 4 measured as the turning point on Quark. */
const CONNECTIONS = 4;
const VIDEO = /\.(mp4|mkv|m2ts|ts|mov|m4v|webm|flv|avi|wmv|rmvb|iso)$/i;
const LIST_TTL = 300;
const PAGE_SIZE = 100;

// ---------------------------------------------------------------- The login state and requests

/** The Cookie in use: the stored one when the API reissued __puus, and a new one once the user changes the setting's Cookie. */
function cookie() {
  if (!config.COOKIE) throw new Error("请先在“我的 → 插件 → 夸克网盘”中填写 Cookie");
  const saved = storage.get("cookie");
  if (saved) {
    const { base, value } = JSON.parse(saved);
    if (base === config.COOKIE) return value;
  }
  return config.COOKIE;
}

/** The response reissued __puus (a login renewal), so it goes into the Cookie and is stored. */
function keepCookie(setCookie) {
  const fresh = setCookie.map((c) => c.split(";")[0].trim()).find((c) => c.startsWith("__puus="));
  if (!fresh) return;
  const parts = cookie()
    .split(";")
    .map((c) => c.trim())
    .filter((c) => c && !c.startsWith("__puus="));
  parts.push(fresh);
  storage.set("cookie", JSON.stringify({ base: config.COOKIE, value: parts.join("; ") }));
}

async function call(path, { method = "GET", query = "", body } = {}) {
  const r = await http.request({
    method,
    url: `${API}${path}?pr=ucpro&fr=pc${query}`,
    headers: {
      Cookie: cookie(),
      Referer: REFERER,
      "User-Agent": UA,
      Accept: "application/json, text/plain, */*",
      ...(body === undefined ? {} : { "Content-Type": "application/json" }),
    },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  keepCookie(r.setCookie);
  if (r.status === 401) throw new Error("Cookie 已失效，请重新复制");
  /** @type {{ status?: number, code?: number, message?: string, data?: any, metadata?: any }} */
  let data;
  try {
    data = util.parseJson(r.body);
  } catch {
    throw new Error(`夸克返回 HTTP ${r.status}`);
  }
  if ((data.status ?? r.status) >= 400 || (data.code ?? 0) !== 0) {
    throw new Error(data.message || `夸克返回 HTTP ${r.status}`);
  }
  return data;
}

// ---------------------------------------------------------------- Directories

async function list(fid) {
  const key = `list ${fid}`;
  const hit = cache.get(key);
  if (hit) return JSON.parse(hit);
  const entries = [];
  for (let page = 1; ; page++) {
    const r = await call("/file/sort", {
      query: `&pdir_fid=${fid}&_page=${page}&_size=${PAGE_SIZE}&_fetch_total=1&_fetch_sub_dirs=0&_sort=file_type:asc,file_name:asc`,
    });
    for (const f of r.data?.list ?? []) {
      const name = unescapeHtml(String(f.file_name ?? ""));
      const dir = f.file === false || f.dir === true;
      entries.push({ fid: String(f.fid), name, dir, video: !dir && (f.category === 1 || VIDEO.test(name)) });
    }
    const total = Number(r.metadata?._total ?? 0);
    if (page * PAGE_SIZE >= total || (r.data?.list ?? []).length === 0) break;
  }
  cache.set(key, JSON.stringify(entries), LIST_TTL);
  return entries;
}

async function rootFid() {
  const path = folderPath(config.folder);
  if (path.length === 0) return "0";
  const key = `folder ${path.join("/")}`;
  const hit = cache.get(key);
  if (hit) return hit;
  let fid = "0";
  for (const name of path) {
    const next = (await list(fid)).find((e) => e.dir && e.name === name);
    if (!next) throw new Error(`网盘里没有目录“/${path.join("/")}”`);
    fid = next.fid;
  }
  cache.set(key, fid, LIST_TTL);
  return fid;
}

/** "/影视//电影/" → ["影视", "电影"]. */
function folderPath(folder) {
  return String(folder ?? "")
    .split("/")
    .map((s) => s.trim())
    .filter(Boolean);
}


const TAGS = /[.\s_-]+(2160p|1080p|720p|4k|uhd|hdr|dv|remux|bluray|blu-ray|web-?dl|webrip|x26[45]|hevc|h\.?26[45])\b.*$/i;
const YEAR = /[(（\[【]((?:19|20)\d{2})[)）\]】]|(?:^|[.\s_])((?:19|20)\d{2})(?=[.\s_]|$)/;

function titleOf(name) {
  return name
    .replace(VIDEO, "")
    .replace(TAGS, "")
    .replace(new RegExp(YEAR.source, "g"), " ")
    .replace(/[(（\[【][^)）\]】]*[)）\]】]/g, "")
    .replace(/[._]/g, " ")
    .replace(/\s+/g, " ")
    .trim();
}

function yearOf(name) {
  const m = YEAR.exec(name.replace(VIDEO, ""));
  return m ? (m[1] ?? m[2]) : null;
}

const normalize = (s) => s.toLowerCase().replace(/[\s·:：,，.!！?？'"“”-]/g, "");

/** Quark escapes & < > and the like inside the file names it returns. */
function unescapeHtml(s) {
  return s
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&quot;/g, '"')
    .replace(/&#39;/g, "'")
    .replace(/&amp;/g, "&");
}

const itemId = (e) => `${e.dir ? "d" : "f"}/${e.fid}/${e.name}`;

function parseId(id) {
  const m = /^([df])\/([^/]+)\/(.*)$/s.exec(String(id));
  return m ? { dir: m[1] === "d", fid: m[2], name: m[3] } : null;
}

const episode = (fid, name) => ({ name, url: PLAY + encodeURIComponent(fid), playable: false, connections: CONNECTIONS });

// ---------------------------------------------------------------- Exports

/** Plugin level: tests the Cookie (by fetching the first page of the drive's root). */
async function validate() {
  await call("/file/sort", { query: "&pdir_fid=0&_page=1&_size=1&_fetch_total=1" });
}

async function validateInstance() {
  await rootFid();
  const path = folderPath(config.folder);
  return { folder: path.length ? `/${path.join("/")}` : "" };
}

async function search(keyword) {
  const kw = normalize(keyword);
  if (!kw) return { items: [], hasMore: false };
  const items = (await list(await rootFid()))
    .filter((e) => (e.dir || e.video) && normalize(titleOf(e.name)).includes(kw))
    .map((e) => ({
      id: itemId(e),
      title: titleOf(e.name),
      year: yearOf(e.name),
      kind: e.dir ? undefined : "movie",
      remarks: e.dir ? "文件夹" : "原画",
    }));
  return { items, hasMore: false };
}

async function detail(id) {
  const item = parseId(id);
  if (!item) return null;
  const files = item.dir
    ? (await list(item.fid)).filter((e) => e.video).sort((a, b) => a.name.localeCompare(b.name, "zh"))
    : [{ fid: item.fid, name: item.name, dir: false, video: true }];
  if (files.length === 0) return null;
  return {
    id,
    title: titleOf(item.name),
    year: yearOf(item.name),
    kind: item.dir ? "tv" : "movie",
    lines: [{ name: "原画", episodes: files.map((f) => episode(f.fid, item.dir ? titleOf(f.name) : "正片")) }],
  };
}

async function resolve(url) {
  if (!url.startsWith(PLAY)) return null;
  const fid = decodeURIComponent(url.slice(PLAY.length));
  const r = await call("/file/download", { method: "POST", body: { fids: [fid] } });
  const link = r.data?.[0]?.download_url;
  if (!link) throw new Error("夸克没有给出下载地址（文件可能已删除或违规）");
  return {
    url: link,
    headers: { Cookie: cookie(), Referer: REFERER, "User-Agent": UA },
    connections: CONNECTIONS,
  };
}

export { validate };

/** @type {NTV.Source} */
export const source = { search, detail, validate: validateInstance };

/** @type {NTV.Resolver} */
export const resolver = { resolve };
