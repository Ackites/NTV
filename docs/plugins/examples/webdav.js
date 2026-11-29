// ==NTVPlugin==
// @id          webdav-example
// @name        WebDAV 示例
// @version     2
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

function titleOf(name) {
  return name.replace(VIDEO, "").replace(/[(（\[【]?(19|20)\d{2}[)）\]】]?/g, "").replace(/[._]/g, " ").trim();
}

function yearOf(name) {
  const m = /(19|20)\d{2}/.exec(name);
  return m ? m[0] : null;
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
export const source = { validate, search, detail };
