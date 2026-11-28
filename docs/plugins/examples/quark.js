// ==NTVPlugin==
// @id          quark-example
// @name        夸克网盘
// @version     1
// @api         2
// @provides    source
// @description 把整个夸克网盘当作播放源：按片名搜全盘（放在哪一层都行），文件夹是剧集（一个视频一集），视频文件是电影。原画播放，4 条连接分段并发（夸克按单条连接限速），直链过期自动续期。Cookie 在电脑浏览器登录 pan.quark.cn 后，从开发者工具复制请求头里的 Cookie
// @hosts       drive.quark.cn
// @setting     COOKIE secret Cookie
// ==/NTVPlugin==

// @ts-check
/// <reference path="../ntv-plugin.d.ts" />

// A complete example of a cloud drive playback source (see "cloud drives" in docs/plugins/source.md and docs/transfer.md), showing:
// - a source resolving its own URLs: the episode URL is the plugin's own notation (fid:<file id>) marked resolve: true, and before playback the host calls
//   source.resolve to turn it into a signed direct link. The link expires (in a few hours) and, expiring during playback or a download, is resolved again by the host (a renewal), so playback never stops;
// - nothing to fill in when adding (no @field): the source is created along with the install and works once the Cookie is set;
// - connections: 4: Quark throttles the sustained throughput of each connection (about 10 Mbps each, while 4 pulling neighbouring ranges reach about 300 Mbps
//   and 8 get throttled), so the host pulls one file over 4 connections in parallel ranges and even a 4K Blu-ray plays smoothly;
// - the episode URL is stable (by file id) and the host uses it as the file's identity: the download cache, resuming and the renewal all go by it, whatever the different direct link;

const API = "https://drive.quark.cn/1/clouddrive";
/** The Quark PC client's UA, which alone the direct links accept (the same as OpenList and quarkdrive-webdav). */
const UA =
  "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) quark-cloud-drive/2.5.20 Chrome/100.0.4896.160 Electron/18.3.5.4-b478491100 Safari/537.36 Channel/pckk_other_ch";
const REFERER = "https://pan.quark.cn/";
const PLAY = "fid:";
/** How many connections to use: 4 measured as the turning point on Quark. */
const CONNECTIONS = 4;
const VIDEO = /\.(mp4|mkv|m2ts|ts|mov|m4v|webm|flv|avi|wmv|rmvb|iso)$/i;
/** How many seconds a directory listing and a search result stay cached. */
const LIST_TTL = 300;
const PAGE_SIZE = 100;
const SEARCH_SIZE = 100;
const EPISODE =
  /(第\s*[0-9一二三四五六七八九十百]+\s*[集话話]|(?<=^|[\s._\-[\]()（）])(?:[Ss]\d{1,2}[Ee]\d{1,4}|[Ee][Pp]?\d{1,4})(?=[\s._\-[\]()（）]|$))/;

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

/**
 * Lists every entry of directory `fid` (turning all the pages): [{ fid, name, dir, video, parent }], cached for a few minutes.
 * @returns {Promise<{ fid: string, name: string, dir: boolean, video: boolean, parent: string }[]>}
 */
async function list(fid) {
  const key = `list ${fid}`;
  const hit = cache.get(key);
  if (hit) return JSON.parse(hit);
  const entries = [];
  for (let page = 1; ; page++) {
    const r = await call("/file/sort", {
      query: `&pdir_fid=${fid}&_page=${page}&_size=${PAGE_SIZE}&_fetch_total=1&_fetch_sub_dirs=0&_sort=file_type:asc,file_name:asc`,
    });
    for (const f of r.data?.list ?? []) entries.push(entryOf(f));
    const total = Number(r.metadata?._total ?? 0);
    if (page * PAGE_SIZE >= total || (r.data?.list ?? []).length === 0) break;
  }
  cache.set(key, JSON.stringify(entries), LIST_TTL);
  return entries;
}

/**
 * Searches the whole drive for files and folders whose names contain `keyword` (Quark's own search), cached for a few minutes.
 * @returns {Promise<{ fid: string, name: string, dir: boolean, video: boolean, parent: string }[]>}
 */
async function searchDrive(keyword) {
  const key = `search ${keyword}`;
  const hit = cache.get(key);
  if (hit) return JSON.parse(hit);
  const r = await call("/file/search", {
    query: `&q=${encodeURIComponent(keyword)}&_page=1&_size=${SEARCH_SIZE}&_fetch_total=1&_sort=file_type:desc,updated_at:desc`,
  });
  const entries = (r.data?.list ?? []).map(entryOf);
  cache.set(key, JSON.stringify(entries), LIST_TTL);
  return entries;
}

/** One file or folder of the API (directory listings and search results being the same shape). */
function entryOf(f) {
  const name = unescapeHtml(String(f.file_name ?? ""));
  const dir = f.file === false || f.dir === true;
  return { fid: String(f.fid), name, dir, video: !dir && (f.category === 1 || VIDEO.test(name)), parent: String(f.pdir_fid ?? "") };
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

const episodeMark = (name) => EPISODE.exec(name.replace(VIDEO, ""));

function byEpisode(a, b) {
  const n = (name) => {
    const digits = (episodeMark(name)?.[1] ?? name).match(/\d+/g);
    return digits ? Number(digits[digits.length - 1]) : NaN;
  };
  const [x, y] = [n(a.name), n(b.name)];
  if (!Number.isNaN(x) && !Number.isNaN(y) && x !== y) return x - y;
  return a.name.localeCompare(b.name);
}

const episodeName = (name) => episodeMark(name)?.[1] ?? titleOf(name);

/** The episodes: URLs of fid:<file id> (stable) turned into direct links by this plugin's source.resolve before playback, over 4 connections. */
const episode = (fid, name) => ({ name, url: PLAY + fid, resolve: true, connections: CONNECTIONS });

// ---------------------------------------------------------------- Exports

/** Plugin level: tests the Cookie (by fetching the first page of the drive's root). */
async function validate() {
  await call("/file/sort", { query: "&pdir_fid=0&_page=1&_size=1&_fetch_total=1" });
}

async function search(keyword) {
  const kw = normalize(keyword);
  if (!kw) return { items: [], hasMore: false };
  const entries = await searchDrive(keyword.trim());
  const matches = (title) => normalize(title).includes(kw);
  const folders = entries.filter((e) => e.dir && matches(titleOf(e.name)));
  const taken = new Set(folders.map((e) => e.fid));
  const items = folders.map((e) => ({ id: itemId(e), title: titleOf(e.name), year: yearOf(e.name), kind: "tv", remarks: "文件夹" }));
  for (const e of entries) {
    if (!e.video || taken.has(e.parent)) continue;
    const mark = episodeMark(e.name);
    if (mark) {
      const show = e.name.slice(0, mark.index);
      if (!matches(titleOf(show))) continue;
      taken.add(e.parent);
      items.push({ id: itemId({ dir: true, fid: e.parent, name: show }), title: titleOf(show), year: yearOf(show), kind: "tv", remarks: "分集" });
    } else if (matches(titleOf(e.name))) {
      items.push({ id: itemId(e), title: titleOf(e.name), year: yearOf(e.name), kind: "movie", remarks: "原画" });
    }
  }
  return { items, hasMore: false };
}

async function detail(id) {
  const item = parseId(id);
  if (!item) return null;
  const files = item.dir
    ? (await list(item.fid)).filter((e) => e.video).sort(byEpisode)
    : [{ fid: item.fid, name: item.name, dir: false, video: true, parent: "" }];
  if (files.length === 0) return null;
  return {
    id,
    title: titleOf(item.name),
    year: yearOf(item.name),
    kind: item.dir ? "tv" : "movie",
    lines: [{ name: "原画", episodes: files.map((f) => episode(f.fid, item.dir ? episodeName(f.name) : "正片")) }],
  };
}

async function resolve(url) {
  if (!url.startsWith(PLAY)) return null;
  const fid = url.slice(PLAY.length);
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
export const source = { search, detail, resolve };
