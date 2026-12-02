// ==NTVPlugin==
// @id          webdav
// @name        WebDAV
// @version     3
// @api         2
// @provides    source
// @description NAS、AList / OpenList 挂载的网盘等 WebDAV 目录；每个目录添加为一个播放源，可加进片库
// @description:en WebDAV directories of a NAS or of cloud drives mounted with AList / OpenList; each directory is added as a playback source and can join the library
// @hosts       *
// @field       url url 目录地址（如 https://dav.example.com/dav/影视/）
// @field:en    url Directory address (such as https://dav.example.com/dav/Movies/)
// @field       username text? 用户名（不用登录的留空）
// @field:en    username User name (empty without a sign-in)
// @field       password secret? 密码
// @field:en    password Password
// @field       connections select 连接数
// @field:en    connections Connections
// @option      connections 1 1 条
// @option      connections 2 2 条
// @option      connections 4 4 条
// @option      connections 8 8 条
// @option:en   connections 1 1 connection
// @option:en   connections 2 2 connections
// @option:en   connections 4 4 connections
// @option:en   connections 8 8 connections
// ==/NTVPlugin==

// The built-in playback source plugin: every WebDAV directory is one instance (the URL is filled in by the user, hence @hosts *), following the same contract as third-party plugins in the same sandbox.
//
// - Listing: PROPFIND (Depth: 1) with Basic auth and util.parseXml reading the 207 Multi-Status; the directory itself is in the listing and is dropped by its decoded path
//   (servers encode the href differently: some encode Chinese, some do not, and the case differs too); listings stay in cache for a few minutes, separated by account;
// - Authentication: an empty user name sends no auth header (public WebDAV); a server that only accepts Digest is reported clearly (the host only sends Basic);
// - Media recognition and subtitle pairing come from the host (media.classify, the same rules as SMB and Quark): one directory level becomes videos and a video id records the directory plus its identity within it,
//   found again by classifying once more in `detail`; subtitle folders (Subs, 字幕) are listed in `detail` and their files classified again with `folder`;
// - Finding videos: storage has no search API, so it can only list directories: level by level from the root (at most 3 levels and 24 directories, listed concurrently within a level),
//   folders whose names match are listed and classified (at most 5) and recognized videos whose titles match count too; that is how category folders ("电影", "剧集") are found as well;
// - An episode carries the auth headers (used by the player, downloads and subtitles) and the connection count: a cloud drive mounted through OpenList or AList usually throttles per connection, so choosing 4 makes the host fetch ranges concurrently;
//   such a mount often 302s a file to the cloud drive's direct link and the host drops the auth headers when the hop goes to another site;
// - A Blu-ray folder (BDMV/STREAM/*.m2ts): the feature is the largest m2ts in STREAM (PROPFIND asks for the size anyway); an ISO image is simply a video file;
// - The library (source.browse): one level at a time, classifying that level's videos and handing the other subdirectories to the host to descend into.

/** Listings are cached for a few seconds: matching queries many videos at once and a library scan lists level after level. */
const LIST_TTL = 300;
/** Finding videos: how many levels down, how many directories at most (not counting the matching ones to expand) and how many matching folders to expand at most. */
const SEARCH_DEPTH = 3;
const SEARCH_LISTS = 24;
const MAX_EXPAND = 5;
const PROPFIND =
  '<?xml version="1.0"?><d:propfind xmlns:d="DAV:"><d:prop><d:resourcetype/><d:getcontentlength/></d:prop></d:propfind>';

/** The directory URL, guaranteed to end with /. */
function root() {
  return config.url.trim().replace(/\/*$/, "/");
}

/**
 * The auth header: absent when no user name is filled in.
 * @returns {Record<string, string>}
 */
function auth() {
  return config.username ? { Authorization: "Basic " + util.base64Encode(`${config.username}:${config.password ?? ""}`) } : {};
}

/** Percent decoding; a malformed escape (a bare % in a file name) is left as it is so the whole directory is not lost. */
function decode(s) {
  try {
    return decodeURIComponent(s);
  } catch {
    return s;
  }
}

/** The path of a URL (decoded, without the trailing /): used to tell whether two URLs are the same directory. */
const pathOf = (url) => decode(url.replace(/^[a-z][a-z\d+.-]*:\/\/[^/]*/i, "").replace(/[?#].*$/, "")).replace(/\/+$/, "");

/** The last level of the URL (decoded). */
const nameOf = (url) => pathOf(url).split("/").pop() ?? "";

/**
 * Lists a directory (Depth: 1): [{ name, url, dir, size }] without the directory itself; a directory's URL ends with /.
 * @param {string} url
 */
async function listDir(url) {
  const r = await http.request({
    method: "PROPFIND",
    url,
    headers: { ...auth(), Depth: "1", "Content-Type": "application/xml" },
    body: PROPFIND,
  });
  if (r.status === 401) {
    const challenge = (r.headers["www-authenticate"] ?? "").toLowerCase();
    if (challenge && !challenge.includes("basic")) throw new Error(i18n.pick({ en: "This WebDAV server only takes Digest authentication: turn on Basic authentication on the server", zh: "这个 WebDAV 服务器只接受 Digest 认证，请在服务器上打开 Basic 认证" }));
    throw new Error(
      config.username
        ? i18n.pick({ en: "Wrong user name or password", zh: "用户名或密码不对" })
        : i18n.pick({ en: "This WebDAV directory needs a sign-in: fill in the user name and password", zh: "这个 WebDAV 目录要登录，请填写用户名与密码" }),
    );
  }
  if (r.status === 403) throw new Error(i18n.pick({ en: "No permission for this directory", zh: "没有权限访问这个目录" }));
  if (r.status === 404) throw new Error(i18n.pick({ en: "The WebDAV server has no such directory", zh: "WebDAV 上找不到这个目录" }));
  if (r.status === 405 || r.status === 501) throw new Error(i18n.pick({ en: "This address is not a WebDAV directory", zh: "这个地址不是 WebDAV 目录" }));
  if (r.status !== 207) throw new Error(i18n.pick({ en: `WebDAV returned HTTP ${r.status}`, zh: `WebDAV 返回 HTTP ${r.status}` }));
  const self = pathOf(url);
  /** @type {{ name: string, url: string, dir: boolean, size: number }[]} */
  const entries = [];
  for (const n of util.parseXml(r.body).children) {
    if (n.tag !== "response") continue;
    const href = child(n, "href").text;
    if (!href) continue;
    const full = util.resolveUrl(url, href);
    const path = pathOf(full);
    if (path === self) continue;
    const dir = !!find(n, "collection");
    const size = Number(find(n, "getcontentlength")?.text ?? 0) || 0;
    entries.push({ name: path.slice(path.lastIndexOf("/") + 1), url: dir ? full.replace(/\/*$/, "/") : full, dir, size });
  }
  return entries;
}

/**
 * Account part of the listing cache key. Instances of one plugin share `cache`, and the same address may be added
 * several times with different accounts (different permissions), so a listing fetched with one account must not be
 * served to another one (or to an instance with no or wrong credentials). Stores a digest, never the password.
 */
function accountKey() {
  return config.username ? util.hash("sha256", `${config.username}\n${config.password ?? ""}`).slice(0, 16) : "guest";
}

/**
 * Lists a directory, cached for a few minutes (separated by account).
 * @param {string} url
 */
async function list(url) {
  const key = `list ${accountKey()} ${url}`;
  const hit = cache.get(key);
  if (hit) return /** @type {Awaited<ReturnType<typeof listDir>>} */ (JSON.parse(hit));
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

/** The note in a listing: a disc, a season folder, the episode count, the number of versions. */
function remarksOf(w) {
  if (w.disc) return i18n.pick({ en: "Disc", zh: "原盘" });
  if (w.folder !== undefined) return i18n.pick({ en: "Folder", zh: "文件夹" });
  if (w.kind === "tv") {
    const count = w.lines[0]?.files.length ?? 0;
    return i18n.pick({ en: `${count} episode${count === 1 ? "" : "s"}`, zh: `${count} 集` });
  }
  return w.lines.length > 1 ? i18n.pick({ en: `${w.lines.length} versions`, zh: `${w.lines.length} 个版本` }) : i18n.pick({ en: "Video", zh: "视频" });
}

/**
 * Classifies one directory level (the host's media.classify) → the recognized videos and the subdirectories to descend into.
 * @param {string} url
 * @param {string} name
 * @param {{ name: string, url: string, dir: boolean, size: number }[]} entries
 */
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

/** When the detail URL carries no identity (a season folder): the show with the most episodes, or the first work when there is no show. */
function primary(works) {
  const own = works.filter((w) => w.folder === undefined);
  const shows = own.filter((w) => w.kind === "tv");
  shows.sort((a, b) => (b.lines[0]?.files.length ?? 0) - (a.lines[0]?.files.length ?? 0));
  return shows[0] ?? own[0] ?? null;
}

/** Tests the connection: lists the directory once; the URL is normalized to end with /. */
async function validate() {
  if (!/^https?:\/\//i.test(config.url.trim())) throw new Error(i18n.pick({ en: "The address should start with http:// or https://", zh: "地址应以 http:// 或 https:// 开头" }));
  await listDir(root());
  return { url: root() };
}

/**
 * Finding videos: level by level from the root (concurrently within a level) and the videos recognized on this level count when their titles match; a matching folder is listed and classified,
 * everything recognized inside counts (the seasons of a series folder, the versions in a movie folder) and it is not descended into; the other folders are descended into within the budget.
 * A root that cannot be listed is an error while a lower level that cannot be is skipped.
 * @param {string} keyword
 */
async function search(keyword) {
  const kw = normalize(keyword);
  if (!kw) return { items: [], hasMore: false };
  /** @param {{ title: string, aliases: string[] }} p */
  const matches = (p) => [p.title, ...p.aliases].some((t) => normalize(t).includes(kw));
  /** @type {Map<string, any>} */
  const found = new Map();
  const add = (items) => items.forEach((i) => found.has(i.id) || found.set(i.id, i));
  /** @type {{ url: string, name: string }[]} */
  const hits = [];
  let level = [{ url: root(), name: "" }];
  let budget = SEARCH_LISTS;
  for (let depth = 0; depth < SEARCH_DEPTH && level.length > 0 && budget > 0; depth++) {
    const batch = level.slice(0, budget);
    budget -= batch.length;
    const pages = await Promise.all(
      batch.map((dir) =>
        list(dir.url).then(
          (entries) => shelve(dir.url, dir.name, entries),
          (e) => {
            if (depth === 0) throw e;
            return null;
          },
        ),
      ),
    );
    level = [];
    for (const page of pages) {
      if (!page) continue;
      add(page.items.filter(matches));
      for (const f of page.folders) (matches(media.parseName(f.name)) ? hits : level).push(f);
    }
  }
  const expanded = await Promise.all(
    hits.slice(0, MAX_EXPAND).map((f) =>
      list(f.url).then(
        (entries) => shelve(f.url, f.name, entries).items,
        () => [],
      ),
    ),
  );
  expanded.forEach(add);
  return { items: [...found.values()], hasMore: false };
}

/**
 * The classification used by `detail`: when the directory holds a subtitle folder (Subs, 字幕) it is listed too and its files are classified once more with folder (the subtitle folder's index)
 * so the host pairs their subtitles with the videos as well. A subtitle folder that cannot be listed is let go (it only costs a few subtitles).
 * @param {string} dir
 * @param {string} name
 */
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
  // A file on a cloud drive mount does not always carry a .mp4-style extension to judge by, so the host is told it is directly playable
  /** @param {string} url @param {string} name @param {NTV.WorkSubtitle[]} [subtitles] */
  const episode = (url, name, subtitles = []) => ({
    name,
    url,
    playable: true,
    headers: auth(),
    connections: Number(config.connections) || 1,
    subtitles: subtitles.map((s) => ({ url: entries[s.index].url, format: s.format, name: s.name, language: s.language })),
  });
  if (work.disc) {
    const main = await discMain(entries);
    return main ? { ...base, lines: [{ name: i18n.pick({ en: "Disc", zh: "原盘" }), episodes: [episode(main.url, i18n.pick({ en: "Feature", zh: "正片" }))] }] } : null;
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
