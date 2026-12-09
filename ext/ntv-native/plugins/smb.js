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

// The built-in playback source plugin: every share (or directory inside a share) is one instance with its own account, so several NAS boxes, several shares and several accounts on one box all work at once
// (the host's connection pool opens one connection per "server + account"). It follows the same contract as third-party plugins and runs in the same sandbox.
//
// - Listing: the host's smb.list(url, { username, password }) (ntv-smb, SMB 2/3); an empty user name signs in as a guest; listings stay in cache for a few minutes, separated by account;
// - URLs: smb://host[:port]/share/path with every level of Chinese encoded by the URL rules; the Windows form (\\host\share\dir) becomes smb:// when the connection is tested;
// - An episode's URL is smb://..., with the account in the headers' Authorization: Basic (never in the URL, which would end up in playback history and download records),
//   so the player, downloads and the casting relay read SMB themselves; an external subtitle's URL is smb:// too and is read with the same headers, a guest carrying none;
// - Media recognition and subtitle pairing come from the host (media.classify, the same rules as WebDAV and Quark): one directory level becomes videos and a video id records the directory plus its identity within it,
//   found again by classifying once more in `detail`; subtitle folders (Subs, 字幕) are listed in `detail` and their files classified again with `folder`;
// - Finding videos: directories are listed level by level from the share root (at most 3 levels and 24 directories), folders whose names match are listed and classified (at most 5) and recognized videos whose titles match count too;
// - A Blu-ray folder (BDMV/STREAM/*.m2ts): the feature is the largest m2ts in STREAM;
// - The library (source.browse): one level at a time, classifying that level's videos and handing the other subdirectories to the host to descend into.

/** Listings are cached for a few seconds: matching queries many videos at once and a library scan lists level after level. */
const LIST_TTL = 300;
/** Finding videos: how many levels down, how many directories at most (not counting the matching ones to expand) and how many matching folders to expand at most. */
const SEARCH_DEPTH = 3;
const SEARCH_LISTS = 24;
const MAX_EXPAND = 5;

const TRAILING_SLASHES = /\/*$/;
const TRAILING_SLASHES_PLUS = /\/+$/;
const NORM_RE = /[\s·:：,，.!！?？'"“”-]/g;
const M2TS_RE = /\.(m2ts|mts)$/i;

/** Per-call memoized credentials (each call runs in a fresh context with frozen `config`). */
/** @type {Record<string, string> | null} */
let cachedHeaders = null;
/** @type {string | null} */
let cachedAccountKey = null;

/** The share URL, guaranteed to end with /. */
function root() {
  return normalizeUrl(config.url).replace(TRAILING_SLASHES, "/");
}

/** Normalizes the URL the user wrote into smb://: the Windows \\host\share\dir becomes smb://host/share/dir and the ends are trimmed. */
function normalizeUrl(url) {
  const trimmed = url.trim();
  return trimmed.startsWith("\\\\") ? "smb://" + trimmed.slice(2).replace(/\\/g, "/") : trimmed;
}

/** The account used for listings (undefined for a guest). */
function account() {
  return config.username ? { username: config.username, password: config.password ?? "" } : undefined;
}

/**
 * The episode headers: the account the player reads SMB with, absent for a guest (memoized per call).
 * @returns {Record<string, string>}
 */
function headers() {
  if (!cachedHeaders) {
    cachedHeaders = config.username
      ? { Authorization: "Basic " + util.base64Encode(`${config.username}:${config.password ?? ""}`) }
      : {};
  }
  return cachedHeaders;
}

/** Percent decoding; a malformed escape (a bare % in the URL the user filled in) is left as it is. */
function decode(s) {
  if (!s.includes("%")) return s;
  try {
    return decodeURIComponent(s);
  } catch {
    return s;
  }
}

/** The last level of the URL (decoded). */
const nameOf = (url) => {
  const trimmed = url.replace(TRAILING_SLASHES_PLUS, "");
  return decode(trimmed.slice(trimmed.lastIndexOf("/") + 1));
};

/**
 * Account part of the listing cache key. Instances of one plugin share `cache`, and the same share is often added
 * several times with different accounts (different permissions), so a listing fetched with one account must not be
 * served to another one (or to a guest or wrong-password instance). Stores a digest, never the password.
 */
function accountKey() {
  if (cachedAccountKey === null) {
    cachedAccountKey = config.username
      ? util.hash("sha256", `${config.username}\n${config.password ?? ""}`).slice(0, 16)
      : "guest";
  }
  return cachedAccountKey;
}

/**
 * Lists a directory: [{ name, dir, size, url }], cached for a few minutes (separated by account).
 * @param {string} url
 * @returns {Promise<{ name: string, dir: boolean, size: number, url: string }[]>}
 */
async function list(url) {
  const key = `list ${accountKey()} ${url}`;
  const hit = cache.get(key);
  if (hit) return JSON.parse(hit);
  const raw = await smb.list(url, account());
  const base = url.replace(TRAILING_SLASHES, "/");
  /** @type {{ name: string, dir: boolean, size: number, url: string }[]} */
  const entries = new Array(raw.length);
  for (let i = 0; i < raw.length; i++) {
    const e = raw[i];
    entries[i] = {
      name: e.name,
      dir: e.dir,
      size: e.size,
      url: base + encodeURIComponent(e.name) + (e.dir ? "/" : ""),
    };
  }
  cache.set(key, JSON.stringify(entries), LIST_TTL);
  return entries;
}

const normalize = (s) => s.toLowerCase().replace(NORM_RE, "");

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

/** Tests the connection: lists the share root once; the URL is normalized into the smb://.../ form. */
async function validate() {
  if (!/^smb:\/\/[^/]+\/[^/]+/i.test(normalizeUrl(config.url))) throw new Error(i18n.pick({ en: "The address should be smb://host/share", zh: "地址应为 smb://主机/共享名" }));
  await smb.list(root(), account());
  return { url: root() };
}

/**
 * Finding videos: directories are listed level by level from the share root and the videos recognized on this level count when their titles match; a matching folder is listed and classified, everything recognized inside counts
 * and is not descended into; the other folders are descended into within the budget. A root that cannot be listed is an error while a lower level that cannot be is skipped.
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
  // List all subtitle folders concurrently instead of serially.
  const subLists = await Promise.all(
    shelf.subtitleFolders.map((i) => list(entries[i].url).catch(() => [])),
  );
  /** @type {(typeof entries[number] & { folder?: number })[]} */
  const all = [...entries];
  for (let k = 0; k < shelf.subtitleFolders.length; k++) {
    const folder = shelf.subtitleFolders[k];
    for (const e of subLists[k]) if (!e.dir) all.push({ ...e, folder });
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
  const epHeaders = headers();
  // smb:// is not http and the host does not judge playability by extension, so it is told explicitly (a disc's m2ts too)
  /** @param {{ url: string }} file @param {string} name @param {NTV.WorkSubtitle[]} [subtitles] */
  const episode = (file, name, subtitles = []) => ({
    name,
    url: file.url,
    playable: true,
    headers: epHeaders,
    subtitles: subtitles.map((s) => ({ url: entries[s.index].url, format: s.format, name: s.name, language: s.language })),
  });
  if (work.disc) {
    const main = await discMain(entries);
    return main ? { ...base, lines: [{ name: i18n.pick({ en: "Disc", zh: "原盘" }), episodes: [episode(main, i18n.pick({ en: "Feature", zh: "正片" }))] }] } : null;
  }
  return {
    ...base,
    lines: work.lines.map((l) => ({
      name: work.lines.length === 1 || !l.name ? "SMB" : l.name,
      episodes: l.files.map((f) => episode(entries[f.index], f.name, f.subtitles)),
    })),
  };
}

/** The feature of a Blu-ray folder (from the entries already listed): the largest m2ts in BDMV/STREAM; null when it is not a disc. */
async function discMain(entries) {
  const dir = (items, name) => items.find((e) => e.dir && e.name.toUpperCase() === name);
  const bdmv = dir(entries, "BDMV");
  const stream = bdmv && dir(await list(bdmv.url), "STREAM");
  if (!stream) return null;
  const clips = (await list(stream.url)).filter((e) => !e.dir && M2TS_RE.test(e.name));
  return clips.sort((a, b) => b.size - a.size)[0] ?? null;
}

/**
 * The library: lists one directory (an empty path is the share URL itself, anything else a subdirectory's URL), classifies this level's videos and hands the other subdirectories to the host to descend into.
 * @param {string} path
 */
async function browse(path) {
  const url = path || root();
  const { items, folders } = shelve(url, path ? nameOf(url) : "", await list(url));
  return { items, folders: folders.map((e) => ({ path: e.url, name: e.name })) };
}

/** @type {NTV.Source} */
export const source = { validate, search, detail, browse };
