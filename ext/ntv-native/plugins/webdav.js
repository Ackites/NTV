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

// Built-in WebDAV playback source (NAS, AList / OpenList mounts): each directory URL is one
// instance (`@hosts *` because users enter their own server URL).
// - Listing uses PROPFIND (Depth: 1) with Basic auth; the directory's own `<response>` is dropped
//   by comparing decoded paths (servers vary in percent-encoding and casing).
// - Episodes carry auth headers (dropped automatically by the host on cross-origin 302 redirects
//   to cloud-drive CDNs) and configurable parallel `connections` for per-connection throttled mounts.
// - Listings are cached per hashed account key; media grouping and subtitle pairing delegate to
//   `media.classify`, with `BDMV/STREAM` discs picking the largest `.m2ts` and `VIDEO_TS` discs
//   picking the largest DVD title set's `.vob` files.

/** Listing cache TTL (seconds): matching queries many titles at once and library scans walk level by level. */
const LIST_TTL = 300;
/** BFS search budget: max depth, max directories listed, and max matching folders expanded. */
const SEARCH_DEPTH = 3;
const SEARCH_LISTS = 24;
const MAX_EXPAND = 5;
const PROPFIND =
  '<?xml version="1.0"?><d:propfind xmlns:d="DAV:"><d:prop><d:resourcetype/><d:getcontentlength/></d:prop></d:propfind>';
const TRAILING_SLASHES = /\/*$/;
const NORM_RE = /[\s·:：,，.!！?？'"“”-]/g;
const M2TS_RE = /\.(m2ts|mts)$/i;
const VOB_RE = /\.vob$/i;
// DVD main-title VOBs: VTS_XX_1.VOB..VTS_XX_9.VOB (VIDEO_TS.VOB and VTS_XX_0.VOB are menus).
const DVD_VOB_RE = /^(vts_\d{2})_([1-9])\.vob$/i;

const root = () => config.url.trim().replace(TRAILING_SLASHES, "/");

/**
 * Basic auth header for PROPFIND and playback requests (absent when anonymous).
 * @returns {Record<string, string>}
 */
function auth() {
  return config.username
    ? { Authorization: "Basic " + util.base64Encode(`${config.username}:${config.password ?? ""}`) }
    : {};
}

/**
 * Account digest for shared `cache` keys: multiple instances may point at the same WebDAV URL with
 * different credentials/permissions, so cached listings stay isolated without storing raw passwords.
 */
function accountKey() {
  return config.username
    ? util.hash("sha256", `${config.username}\n${config.password ?? ""}`).slice(0, 16)
    : "guest";
}

function decode(s) {
  if (!s.includes("%")) return s;
  try {
    return decodeURIComponent(s);
  } catch {
    return s;
  }
}

const pathOf = (url) => decode(url.replace(/^[a-z][a-z\d+.-]*:\/\/[^/]*/i, "").replace(/[?#].*$/, "")).replace(/\/+$/, "");
const nameOf = (url) => {
  const p = pathOf(url);
  return p.slice(p.lastIndexOf("/") + 1);
};
const normalize = (s) => s.toLowerCase().replace(NORM_RE, "");
const workId = (dir, key, name) => JSON.stringify([dir, key, name]);

function parseWork(id) {
  try {
    const [dir, key, name] = JSON.parse(id);
    return typeof dir === "string" ? { dir, key: String(key ?? ""), name: String(name ?? "") } : null;
  } catch {
    return null;
  }
}

/** @param {NTV.XmlElement} node @param {{ href: string, dir: boolean, sizeText: string | null }} state */
function extractProps(node, state) {
  if (node.tag === "collection") {
    state.dir = true;
  } else if (node.tag === "getcontentlength") {
    if (state.sizeText === null) state.sizeText = node.text;
  } else {
    for (const c of node.children) extractProps(c, state);
  }
}

/** @param {string} url @param {boolean} [useHttpCache] */
async function listDir(url, useHttpCache = false) {
  const r = await http.request({
    method: "PROPFIND",
    url,
    headers: { ...auth(), Depth: "1", "Content-Type": "application/xml" },
    body: PROPFIND,
    ...(useHttpCache ? { cache: LIST_TTL } : {}),
  });
  if (r.status === 401) {
    const challenge = (r.headers["www-authenticate"] ?? "").toLowerCase();
    if (challenge && !challenge.includes("basic")) {
      throw new Error(i18n.pick({ en: "This WebDAV server only takes Digest authentication: turn on Basic authentication on the server", zh: "这个 WebDAV 服务器只接受 Digest 认证，请在服务器上打开 Basic 认证" }));
    }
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
    /** @type {{ href: string, dir: boolean, sizeText: string | null }} */
    const state = { href: "", dir: false, sizeText: null };
    for (const c of n.children) {
      if (c.tag === "href" && !state.href) state.href = c.text;
      else extractProps(c, state);
    }
    if (!state.href) continue;
    const full = util.resolveUrl(url, state.href);
    const path = pathOf(full);
    if (path === self) continue;
    entries.push({
      name: path.slice(path.lastIndexOf("/") + 1),
      url: state.dir ? full.replace(TRAILING_SLASHES, "/") : full,
      dir: state.dir,
      size: Number(state.sizeText ?? 0) || 0,
    });
  }
  return entries;
}

/** @param {string} url */
async function list(url) {
  const key = `list ${accountKey()} ${url}`;
  const hit = cache.get(key);
  if (hit) return /** @type {Awaited<ReturnType<typeof listDir>>} */ (JSON.parse(hit));
  const entries = await listDir(url, true);
  cache.set(key, JSON.stringify(entries), LIST_TTL);
  return entries;
}

function remarksOf(w) {
  if (w.disc) return i18n.pick({ en: "Disc", zh: "原盘" });
  if (w.folder !== undefined) return i18n.pick({ en: "Folder", zh: "文件夹" });
  if (w.kind === "tv") {
    const count = w.lines[0]?.files.length ?? 0;
    return i18n.pick({ en: `${count} episode${count === 1 ? "" : "s"}`, zh: `${count} 集` });
  }
  return w.lines.length > 1
    ? i18n.pick({ en: `${w.lines.length} versions`, zh: `${w.lines.length} 个版本` })
    : i18n.pick({ en: "Video", zh: "视频" });
}

/** @param {NTV.Work} work @param {{ url: string }[]} entries */
function coverUrl(work, entries) {
  const index = /** @type {NTV.Work & { cover?: number }} */ (work).cover;
  // Never embed Basic auth credentials into poster URLs; the host resolves auth dynamically.
  return index !== undefined ? entries[index]?.url : undefined;
}

/** @param {string} url @param {string} name @param {{ name: string, url: string, dir: boolean, size: number }[]} entries */
function shelve(url, name, entries) {
  const shelf = media.classify(name, entries);
  const items = shelf.works.map((w) => ({
    id: w.folder !== undefined ? workId(entries[w.folder].url, "", w.context ?? w.title) : workId(url, w.key, name),
    title: w.title,
    year: w.year,
    kind: w.kind,
    aliases: w.aliases,
    poster: coverUrl(w, entries),
    remarks: remarksOf(w),
  }));
  return { items, folders: shelf.folders.map((i) => entries[i]) };
}

function primary(works) {
  const own = works.filter((w) => w.folder === undefined);
  const shows = own.filter((w) => w.kind === "tv").sort((a, b) => (b.lines[0]?.files.length ?? 0) - (a.lines[0]?.files.length ?? 0));
  return shows[0] ?? own[0] ?? null;
}

async function validate() {
  if (!/^https?:\/\//i.test(config.url.trim())) {
    throw new Error(i18n.pick({ en: "The address should start with http:// or https://", zh: "地址应以 http:// 或 https:// 开头" }));
  }
  await listDir(root(), false);
  return { url: root() };
}

/** @param {string} keyword */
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
          // Root failure surfaces to the caller; unreachable nested directories are skipped.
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
    hits.slice(0, MAX_EXPAND).map((f) => list(f.url).then((entries) => shelve(f.url, f.name, entries).items, () => [])),
  );
  expanded.forEach(add);
  return { items: [...found.values()], hasMore: false };
}

/** @param {string} dir @param {string} name */
async function shelveWithSubtitles(dir, name) {
  const entries = await list(dir);
  const shelf = media.classify(name, entries);
  if (shelf.subtitleFolders.length === 0) return { entries, works: shelf.works };
  const subLists = await Promise.all(shelf.subtitleFolders.map((i) => list(entries[i].url).catch(() => [])));
  /** @type {(typeof entries[number] & { folder?: number })[]} */
  const all = [...entries];
  shelf.subtitleFolders.forEach((folder, k) => {
    for (const e of subLists[k]) if (!e.dir) all.push({ ...e, folder });
  });
  return { entries: all, works: media.classify(name, all).works };
}

async function discFiles(entries) {
  const dir = (items, name) => items.find((e) => e.dir && e.name.toUpperCase() === name);
  const bdmv = dir(entries, "BDMV");
  if (bdmv) {
    const stream = dir(await list(bdmv.url), "STREAM");
    if (!stream) return [];
    const main = (await list(stream.url)).filter((e) => !e.dir && M2TS_RE.test(e.name)).sort((a, b) => b.size - a.size)[0];
    return main ? [main] : [];
  }
  const videoTs = dir(entries, "VIDEO_TS");
  if (!videoTs) return [];
  const vobs = (await list(videoTs.url)).filter((e) => !e.dir && VOB_RE.test(e.name));
  /** @type {Map<string, { total: number, parts: { part: number, entry: typeof vobs[number] }[] }>} */
  const sets = new Map();
  for (const entry of vobs) {
    const m = DVD_VOB_RE.exec(entry.name);
    if (!m) continue;
    const key = m[1].toUpperCase();
    const group = sets.get(key) ?? { total: 0, parts: [] };
    group.total += entry.size;
    group.parts.push({ part: Number(m[2]), entry });
    sets.set(key, group);
  }
  if (sets.size > 0) {
    const best = [...sets.values()].sort((a, b) => b.total - a.total)[0];
    return best.parts.sort((a, b) => a.part - b.part).map((p) => p.entry);
  }
  const fallback = vobs.sort((a, b) => b.size - a.size)[0];
  return fallback ? [fallback] : [];
}

async function detail(id) {
  const ref = parseWork(id);
  if (!ref) return null;
  const { entries, works } = await shelveWithSubtitles(ref.dir, ref.name);
  const work = ref.key ? works.find((w) => w.key === ref.key) : primary(works);
  if (!work) return null;
  const base = {
    id,
    title: work.title,
    year: work.year,
    kind: work.kind,
    aliases: work.aliases,
    poster: coverUrl(work, entries),
  };
  const epHeaders = auth();
  const epConnections = Number(config.connections) || 1;
  /** @param {string} url @param {string} name @param {NTV.WorkSubtitle[]} [subtitles] */
  const episode = (url, name, subtitles = []) => ({
    name,
    url,
    // Cloud-drive WebDAV mounts do not always carry a media file extension, so mark directly playable.
    playable: true,
    headers: epHeaders,
    connections: epConnections,
    subtitles: subtitles.map((s) => ({ url: entries[s.index].url, format: s.format, name: s.name, language: s.language })),
  });
  if (work.disc) {
    const files = await discFiles(entries);
    if (files.length === 0) return null;
    const episodes =
      files.length === 1
        ? [episode(files[0].url, i18n.pick({ en: "Feature", zh: "正片" }))]
        : files.map((f, i) => episode(f.url, i18n.pick({ en: `Part ${i + 1}`, zh: `第${i + 1}部分` })));
    return { ...base, lines: [{ name: i18n.pick({ en: "Disc", zh: "原盘" }), episodes }] };
  }
  return {
    ...base,
    lines: work.lines.map((l) => ({
      name: work.lines.length === 1 || !l.name ? "WebDAV" : l.name,
      episodes: l.files.map((f) => episode(entries[f.index].url, f.name, f.subtitles)),
    })),
  };
}

/** @param {string} path */
async function browse(path) {
  const url = path || root();
  const { items, folders } = shelve(url, path ? nameOf(url) : "", await list(url));
  return { items, folders: folders.map((e) => ({ path: e.url, name: e.name })) };
}

/** @type {NTV.Source} */
export const source = { validate, search, detail, browse };
