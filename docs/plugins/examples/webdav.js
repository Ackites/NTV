// ==NTVPlugin==
// @id          webdav-example
// @name        WebDAV 示例
// @version     5
// @api         2
// @provides    source
// @description 把 WebDAV 目录里的视频当作播放源：文件名、文件夹名都能认（中英混写、几个版本、分集、季文件夹、蓝光原盘），也能加进片库。AList / OpenList 挂载的夸克、阿里等网盘也是 WebDAV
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

// - external subtitles are paired by the host (media.classify giving every video its subtitles: the same name at the start, by episode number, a Subs / 字幕 folder, and all of them for a lone movie),
// - The library (source.browse): one level at a time, classifying that level's videos and handing the other subdirectories to the host to descend into.

/** Listings are cached for a few seconds: matching queries many videos at once and a library scan lists level after level. */
const LIST_TTL = 300;
const MAX_EXPAND = 5;

/** The directory URL, guaranteed to end with /. */
function root() {
  return config.url.replace(/\/*$/, "/");
}

function auth() {
  return { Authorization: "Basic " + util.base64Encode(config.username + ":" + config.password) };
}

/** The last level of the URL (decoded). */
const nameOf = (url) => decodeURIComponent(url.replace(/\/$/, "").split("/").pop() ?? "");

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
      const full = util.resolveUrl(url, href);
      return { name: path.slice(path.lastIndexOf("/") + 1), href, url: dir ? full.replace(/\/*$/, "/") : full, dir, size };
    })
    .filter((e) => e.url.replace(/\/*$/, "/") !== self);
}

async function list(url) {
  const key = "list " + url;
  const hit = cache.get(key);
  if (hit) return JSON.parse(hit);
  const entries = await listDir(url);
  cache.set(key, JSON.stringify(entries), LIST_TTL);
  return entries;
}

const normalize = (s) => s.toLowerCase().replace(/[\s·:：,，.!！?？'"“”-]/g, "");

/** A video id: [the directory it is in, its identity within it, the directory name used when classifying]; an empty identity means "the whole directory is one work" (a season folder). */
const workId = (dir, key, name) => JSON.stringify([dir, key, name]);

function parseWork(id) {
  try {
    const [dir, key, name] = JSON.parse(id);
    return typeof dir === "string" ? { dir, key: String(key ?? ""), name: String(name ?? "") } : null;
  } catch {
    return null;
  }
}

function remarksOf(w) {
  if (w.disc) return "原盘";
  if (w.folder !== undefined) return "文件夹";
  if (w.kind === "tv") return `${w.lines[0]?.files.length ?? 0} 集`;
  return w.lines.length > 1 ? `${w.lines.length} 个版本` : "视频";
}

function shelve(url, name, entries) {
  const shelf = media.classify(name, entries);
  const items = shelf.works.map((w) => ({
    id: w.folder !== undefined ? workId(entries[w.folder].url, "", w.context ?? w.title) : workId(url, w.key, name),
    title: w.title,
    year: w.year,
    kind: w.kind,
    aliases: w.aliases,
    remarks: remarksOf(w),
  }));
  return { items, folders: shelf.folders.map((i) => entries[i]) };
}

function primary(works) {
  const own = works.filter((w) => w.folder === undefined);
  const shows = own.filter((w) => w.kind === "tv");
  shows.sort((a, b) => (b.lines[0]?.files.length ?? 0) - (a.lines[0]?.files.length ?? 0));
  return shows[0] ?? own[0] ?? null;
}

async function validate() {
  await listDir(root());
  return { url: root() };
}

async function search(keyword) {
  const kw = normalize(keyword);
  if (!kw) return { items: [], hasMore: false };
  /** @param {{ title: string, aliases: string[] }} p */
  const matches = (p) => [p.title, ...p.aliases].some((t) => normalize(t).includes(kw));
  const { items, folders } = shelve(root(), "", await list(root()));
  const found = items.filter(matches);
  for (const f of folders.filter((e) => matches(media.parseName(e.name))).slice(0, MAX_EXPAND)) {
    found.push(...shelve(f.url, f.name, await list(f.url)).items);
  }
  return { items: found, hasMore: false };
}

async function shelveWithSubtitles(dir, name) {
  const entries = await list(dir);
  const shelf = media.classify(name, entries);
  if (shelf.subtitleFolders.length === 0) return { entries, works: shelf.works };
  /** @type {(typeof entries[number] & { folder?: number })[]} */
  const all = [...entries];
  for (const i of shelf.subtitleFolders) {
    for (const e of await list(entries[i].url).catch(() => [])) if (!e.dir) all.push({ ...e, folder: i });
  }
  return { entries: all, works: media.classify(name, all).works };
}

async function detail(id) {
  const ref = parseWork(id);
  if (!ref) return null;
  const { entries, works } = await shelveWithSubtitles(ref.dir, ref.name);
  const work = ref.key ? works.find((w) => w.key === ref.key) : primary(works);
  if (!work) return null;
  const base = { id, title: work.title, year: work.year, kind: work.kind, aliases: work.aliases };
  /** @param {string} url @param {string} name @param {NTV.WorkSubtitle[]} [subtitles] */
  const episode = (url, name, subtitles = []) => ({
    name,
    url,
    playable: true,
    headers: auth(),
    connections: Number(config.connections),
    subtitles: subtitles.map((s) => ({ url: entries[s.index].url, format: s.format, name: s.name, language: s.language })),
  });
  if (work.disc) {
    const main = await discMain(entries);
    return main ? { ...base, lines: [{ name: "原盘", episodes: [episode(main.url, "正片")] }] } : null;
  }
  return {
    ...base,
    lines: work.lines.map((l) => ({
      name: work.lines.length === 1 || !l.name ? "WebDAV" : l.name,
      episodes: l.files.map((f) => episode(entries[f.index].url, f.name, f.subtitles)),
    })),
  };
}

/** The feature of a Blu-ray folder (from the entries already listed): the largest m2ts in BDMV/STREAM; null when it is not a disc. */
async function discMain(entries) {
  const dir = (items, name) => items.find((e) => e.dir && e.name.toUpperCase() === name);
  const bdmv = dir(entries, "BDMV");
  const stream = bdmv && dir(await list(bdmv.url), "STREAM");
  if (!stream) return null;
  const clips = (await list(stream.url)).filter((e) => !e.dir && /\.(m2ts|mts)$/i.test(e.name));
  return clips.sort((a, b) => b.size - a.size)[0] ?? null;
}

/**
 * The library: lists one directory (an empty path is the root, anything else a subdirectory's URL), classifies this level's videos and hands the other subdirectories to the host to descend into.
 * @param {string} path
 */
async function browse(path) {
  const url = path || root();
  const { items, folders } = shelve(url, path ? nameOf(url) : "", await list(url));
  return { items, folders: folders.map((e) => ({ path: e.url, name: e.name })) };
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
