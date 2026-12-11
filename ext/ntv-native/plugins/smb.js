// ==NTVPlugin==
// @id          smb
// @name        SMB 共享
// @name:en     SMB shares
// @version     3
// @api         2
// @provides    source
// @description 局域网里的 Windows 共享文件夹、NAS（SMB 2/3）；每个共享添加为一个播放源，可加进片库
// @description:en Windows shared folders and NAS boxes on the local network (SMB 2/3); each share is added as a playback source and can join the library
// @hosts       *
// @field       url text 共享地址（如 smb://192.168.1.10/影视，可以带子目录）
// @field:en    url Share address (such as smb://192.168.1.10/Movies, a subdirectory allowed)
// @field       username text? 用户名（访客留空）
// @field:en    username User name (empty for a guest)
// @field       password secret? 密码
// @field:en    password Password
// ==/NTVPlugin==

// Built-in SMB 2/3 playback source: each share (or subdirectory) is one instance with its own
// account (the host pools one connection per server + account).
// - Episode and sidecar subtitle URLs are `smb://...` with credentials carried in `Authorization:
//   Basic` headers — never embedded in URLs, which are stored in playback history and download DBs.
// - Directory listings are cached by hashed account key so different accounts on the same share
//   cannot see each other's permissions or listings.
// - Media grouping and subtitle pairing delegate to `media.classify`; Blu-ray folders (`BDMV/STREAM`)
//   resolve to the largest `.m2ts` file and DVD folders (`VIDEO_TS`) resolve to the main title set's `.vob` files.

/** Listing cache TTL (seconds): matching queries many titles at once and library scans walk level by level. */
const LIST_TTL = 300;
/** BFS search budget: max depth, max directories listed, and max matching folders expanded. */
const SEARCH_DEPTH = 3;
const SEARCH_LISTS = 24;
const MAX_EXPAND = 5;
const TRAILING_SLASHES = /\/*$/;
const NORM_RE = /[\s·:：,，.!！?？'"“”-]/g;
const M2TS_RE = /\.(m2ts|mts)$/i;
const VOB_RE = /\.vob$/i;
// DVD main-title VOBs: VTS_XX_1.VOB..VTS_XX_9.VOB (VIDEO_TS.VOB and VTS_XX_0.VOB are menus).
const DVD_VOB_RE = /^(vts_\d{2})_([1-9])\.vob$/i;

function normalizeUrl(url) {
  const trimmed = url.trim();
  return trimmed.startsWith("\\\\") ? "smb://" + trimmed.slice(2).replace(/\\/g, "/") : trimmed;
}

const root = () => normalizeUrl(config.url).replace(TRAILING_SLASHES, "/");
const account = () => (config.username ? { username: config.username, password: config.password ?? "" } : undefined);

/**
 * Episode headers carrying Basic auth for the player, downloader, and casting relay (never put in
 * the URL so credentials stay out of playback history and download records); empty for guests.
 * @returns {Record<string, string>}
 */
function headers() {
  return config.username
    ? { Authorization: "Basic " + util.base64Encode(`${config.username}:${config.password ?? ""}`) }
    : {};
}

/**
 * Account digest for shared `cache` keys: multiple instances of this plugin can point at the same
 * share with different accounts/permissions, so listings must stay isolated without storing passwords.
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

const nameOf = (url) => {
  const trimmed = url.replace(/\/+$/, "");
  return decode(trimmed.slice(trimmed.lastIndexOf("/") + 1));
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

/**
 * @param {string} url
 * @returns {Promise<{ name: string, dir: boolean, size: number, url: string }[]>}
 */
async function list(url) {
  const key = `list ${accountKey()} ${url}`;
  const hit = cache.get(key);
  if (hit) return JSON.parse(hit);
  const base = url.replace(TRAILING_SLASHES, "/");
  const entries = (await smb.list(url, account())).map((e) => ({
    name: e.name,
    dir: e.dir,
    size: e.size,
    url: base + encodeURIComponent(e.name) + (e.dir ? "/" : ""),
  }));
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
  // Never embed SMB credentials into poster URLs; the host resolves credentials dynamically.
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
  if (!/^smb:\/\/[^/]+\/[^/]+/i.test(normalizeUrl(config.url))) {
    throw new Error(i18n.pick({ en: "The address should be smb://host/share", zh: "地址应为 smb://主机/共享名" }));
  }
  await smb.list(root(), account());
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
  const epHeaders = headers();
  /** @param {{ url: string }} file @param {string} name @param {NTV.WorkSubtitle[]} [subtitles] */
  const episode = (file, name, subtitles = []) => ({
    name,
    url: file.url,
    // Mark explicitly: `smb://` streams (and disc `.m2ts`) are always played directly by the player.
    playable: true,
    headers: epHeaders,
    subtitles: subtitles.map((s) => ({ url: entries[s.index].url, format: s.format, name: s.name, language: s.language })),
  });
  if (work.disc) {
    const files = await discFiles(entries);
    if (files.length === 0) return null;
    const episodes =
      files.length === 1
        ? [episode(files[0], i18n.pick({ en: "Feature", zh: "正片" }))]
        : files.map((f, i) => episode(f, i18n.pick({ en: `Part ${i + 1}`, zh: `第${i + 1}部分` })));
    return { ...base, lines: [{ name: i18n.pick({ en: "Disc", zh: "原盘" }), episodes }] };
  }
  return {
    ...base,
    lines: work.lines.map((l) => ({
      name: work.lines.length === 1 || !l.name ? "SMB" : l.name,
      episodes: l.files.map((f) => episode(entries[f.index], f.name, f.subtitles)),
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
