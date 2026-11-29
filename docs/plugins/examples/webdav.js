// ==NTVPlugin==
// @id          webdav-example
// @name        WebDAV 示例
// @version     3
// @api         2
// @provides    source
// @description 把 WebDAV 目录里的视频当作播放源：按片名匹配子文件夹（剧集，一个文件一集）或视频文件（电影）。AList / OpenList 挂载的夸克、阿里等网盘也是 WebDAV
// @hosts       *
// @field       url url WebDAV 目录地址（如 https://dav.example.com/dav/影视/）
// @field       username text 用户名
// @field       password secret 密码
// @field       connections select 连接数
// @option      connections 1 1 条
// @option      connections 2 2 条
// @option      connections 4 4 条（网盘挂载，按单条连接限速时）
// @option      connections 8 8 条
// ==/NTVPlugin==

// @ts-check
/// <reference path="../ntv-plugin.d.ts" />


const VIDEO = /\.(mp4|mkv|m3u8|mov|m4v|webm|flv|ts|avi|m2ts|mts|iso)$/i;
const CACHE_MS = 10 * 60 * 1000;
const EPISODE =
  /(第\s*[0-9一二三四五六七八九十百]+\s*[集话話]|(?<=^|[\s._\-[\]()（）])(?:[Ss]\d{1,2}[Ee]\d{1,4}|[Ee][Pp]?\d{1,4})(?=[\s._\-[\]()（）]|$))/;
const SEASON_DIR = /^(?:season|series|s)[\s._-]*0*(\d{1,2})$|^第\s*([0-9一二三四五六七八九十]+)\s*季$/i;
const BROWSE_TTL = 300;

/** The directory URL, guaranteed to end with /. */
function root() {
  return config.url.replace(/\/*$/, "/");
}

function auth() {
  return { Authorization: "Basic " + util.base64Encode(config.username + ":" + config.password) };
}

async function listDir(url) {
  const r = await http.request({
    method: "PROPFIND",
    url,
    headers: { ...auth(), Depth: "1", "Content-Type": "application/xml" },
    body: '<?xml version="1.0"?><d:propfind xmlns:d="DAV:"><d:prop><d:resourcetype/><d:getcontentlength/></d:prop></d:propfind>',
  });
  if (r.status === 401) throw new Error("用户名或密码不对");
  if (r.status !== 207) throw new Error(`WebDAV 返回 HTTP ${r.status}`);
  const self = util.resolveUrl(url, "").replace(/\/*$/, "/");
  return util
    .parseXml(r.body)
    .children.filter((n) => n.tag === "response")
    .map((n) => {
      const href = child(n, "href").text;
      const dir = !!find(n, "collection");
      const path = decodeURIComponent(href.replace(/\/$/, ""));
      const size = Number(find(n, "getcontentlength")?.text ?? 0) || 0;
      return { name: path.slice(path.lastIndexOf("/") + 1), href, url: util.resolveUrl(url, href), dir, size };
    })
    .filter((e) => e.url.replace(/\/*$/, "/") !== self);
}

async function rootEntries() {
  const key = "root:" + root();
  const cached = storage.get(key);
  if (cached) {
    const { at, entries } = JSON.parse(cached);
    if (Date.now() - at < CACHE_MS) return entries;
  }
  const entries = await listDir(root());
  storage.set(key, JSON.stringify({ at: Date.now(), entries }));
  return entries;
}

const YEAR = /[(（\[【]((?:19|20)\d{2})[)）\]】]|(?:^|[.\s_])((?:19|20)\d{2})(?=[.\s_]|$)/;

function titleOf(name) {
  return name
    .replace(VIDEO, "")
    .replace(new RegExp(YEAR.source, "g"), " ")
    .replace(/[._]/g, " ")
    .replace(/\s+/g, " ")
    .trim();
}

function yearOf(name) {
  const m = YEAR.exec(name.replace(VIDEO, ""));
  return m ? (m[1] ?? m[2]) : null;
}

const normalize = (s) => s.toLowerCase().replace(/\s+/g, "");

async function validate() {
  await listDir(root());
  return { url: root() };
}

async function search(keyword) {
  const kw = normalize(keyword);
  const items = (await rootEntries())
    .filter((e) => (e.dir || VIDEO.test(e.name)) && normalize(titleOf(e.name)).includes(kw))
    .map((e) => ({ id: e.url, title: titleOf(e.name), year: yearOf(e.name), remarks: e.dir ? "文件夹" : "视频" }));
  return { items, hasMore: false };
}

async function detail(id) {
  const name = decodeURIComponent(id.replace(/\/$/, "").split("/").pop());
  const isDir = id.endsWith("/");
  const entries = isDir ? await listDir(id) : [];
  let files = isDir
    ? entries.filter((e) => !e.dir && VIDEO.test(e.name)).sort((a, b) => a.name.localeCompare(b.name, "zh"))
    : [{ name, url: id }];
  if (isDir && files.length === 0) {
    const main = await discMain(entries);
    if (main) files = [{ name: "正片", url: main.url }];
  }
  if (files.length === 0) return null;
  return {
    id,
    title: titleOf(name),
    year: yearOf(name),
    lines: [
      {
        name: "WebDAV",
        episodes: files.map((f) => ({
          name: titleOf(f.name),
          url: f.url,
          playable: true,
          headers: auth(),
          connections: Number(config.connections),
        })),
      },
    ],
  };
}

/** The feature of a Blu-ray folder (from the entries already listed): the largest m2ts in BDMV/STREAM; null when it is not a disc. */
async function discMain(entries) {
  const dir = (list, name) => list.find((e) => e.dir && e.name.toUpperCase() === name);
  const bdmv = dir(entries, "BDMV");
  const stream = bdmv && dir(await listDir(bdmv.url), "STREAM");
  if (!stream) return null;
  const clips = (await listDir(stream.url)).filter((e) => !e.dir && /\.(m2ts|mts)$/i.test(e.name));
  return clips.sort((a, b) => b.size - a.size)[0] ?? null;
}

async function browse(path) {
  const url = path || root();
  const name = path ? decodeURIComponent(url.replace(/\/$/, "").split("/").pop() ?? "") : "";
  const key = "browse " + url;
  const hit = cache.get(key);
  const entries = hit ? JSON.parse(hit) : await listDir(url);
  if (!hit) cache.set(key, JSON.stringify(entries), BROWSE_TTL);
  const dirUrl = url.replace(/\/*$/, "/");
  if (name && entries.some((e) => e.dir && e.name.toUpperCase() === "BDMV")) {
    return { items: [{ id: dirUrl, title: titleOf(name), year: yearOf(name), kind: "movie", remarks: "原盘" }] };
  }
  const videos = entries.filter((e) => !e.dir && VIDEO.test(e.name));
  const items = [];
  const shows = new Set();
  for (const e of videos) {
    const mark = EPISODE.exec(e.name.replace(VIDEO, ""));
    if (mark) {
      const show = titleOf(e.name.slice(0, mark.index).replace(/[\s._-]+$/, "")) || titleOf(name);
      if (!show || shows.has(normalize(show))) continue;
      shows.add(normalize(show));
      items.push({ id: dirUrl, title: show, year: yearOf(e.name.slice(0, mark.index)) ?? yearOf(name), kind: "tv", remarks: "分集" });
    } else {
      const named = name && videos.length === 1 && yearOf(name) ? name : e.name;
      items.push({ id: e.url, title: titleOf(named), year: yearOf(named), kind: "movie", remarks: "视频" });
    }
  }
  const folders = [];
  for (const e of entries.filter((d) => d.dir)) {
    const season = name ? SEASON_DIR.exec(e.name.trim()) : null;
    if (season) {
      const title = `${titleOf(name)} ${season[1] ? `第${Number(season[1])}季` : `第${season[2]}季`}`;
      items.push({ id: e.url.replace(/\/*$/, "/"), title, year: yearOf(name), kind: "tv", remarks: "文件夹" });
    } else {
      folders.push({ path: e.url.replace(/\/*$/, "/"), name: e.name });
    }
  }
  return { folders, items };
}

function child(node, tag) {
  return node.children.find((c) => c.tag === tag) || { text: "", children: [] };
}

function find(node, tag) {
  if (node.tag === tag) return node;
  for (const c of node.children) {
    const hit = find(c, tag);
    if (hit) return hit;
  }
  return null;
}

/** @type {NTV.Source} */
export const source = { validate, search, detail, browse };
