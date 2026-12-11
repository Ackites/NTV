// ==NTVPlugin==
// @id          quark-example
// @name        夸克网盘
// @name:en     Quark Drive
// @version     10
// @api         2
// @provides    source
// @description 把整个夸克网盘当作播放源：按片名搜全盘（放在哪一层都行），文件名、文件夹名都能认（中英混写、只有年份与画质的文件名、几个版本、季文件夹、蓝光原盘）。原画播放，4 条连接分段并发（夸克按单条连接限速），也可以切到夸克转码的超清、高清、标清（省流量、老设备也解得了），直链到期前自动换新。用夸克 App 扫码登录，也可以粘贴电脑浏览器登录 pan.quark.cn 后请求头里的 Cookie
// @description:en The whole Quark drive as a playback source: searches the drive by title (at any depth) and reads file and folder names (mixed Chinese and English, names with only a year and a quality, several versions, season folders, Blu-ray discs). Plays the original over 4 connections at once (Quark limits each connection), or Quark's Super HD, HD and SD transcodes (less data, easier for old devices), renewing direct links before they expire. Sign in with a QR code from the Quark app, or paste the Cookie of a computer browser signed in to pan.quark.cn
// @hosts       drive.quark.cn drive-pc.quark.cn uop.quark.cn pan.quark.cn
// @setting     COOKIE secret Cookie
// @login       qrcode COOKIE
// ==/NTVPlugin==

// @ts-check

// A complete example of a cloud drive playback source (see "cloud drives" in docs/plugins/source.md and docs/transfer.md), showing:
// - a source resolving its own URLs: the episode URL is the plugin's own notation (fid:<file id>) marked resolve: true, and before playback the host calls
//   source.resolve to turn it into a signed direct link. The link expires (in a few hours) and, expiring during playback or a download, is resolved again by the host (a renewal), so playback never stops;
// - nothing to fill in when adding (no @field): the source is created along with the install and works once the Cookie is set;
// - connections: 4: Quark throttles the sustained throughput of each connection (about 10 Mbps each, while 4 pulling neighbouring ranges reach about 300 Mbps
//   and 8 get throttled), so the host pulls one file over 4 connections in parallel ranges and even a 4K Blu-ray plays smoothly;
// - the episode URL is stable (by file id) and the host uses it as the file's identity: the download cache, resuming and the renewal all go by it, whatever the different direct link;
// - the login state: the Cookie in @setting, signed in by QR code (@login qrcode COOKIE, login.start / login.poll) or pasted by hand; one account per plugin; when the API reissues
//   __puus in a response it is updated and stored (a changed Cookie starting over);
// - API requests retry with a backoff on network errors, 429 and 5xx; a direct link stating an expiry (Expires) has the host renew it beforehand;
// - recognizing films is left to the host (media.parseName / media.classify, sharing rules with the WebDAV and SMB examples): a mixed Chinese and English name splits into a title and an alias,
//   a file name yielding no title ("2026.2160p.WEB-DL.mkv") uses the folder's, a film's several versions become one line each (4K HDR, 4K, 1080P),
//   season folders are seasons and a folder holding BDMV is a Blu-ray; the film id records the directory and its identity there, classified once more to find it back on a detail;
// - searching uses Quark's own full-drive search (/file/search, paged by _page, looking at the first few hundred), whatever level a file sits on; folders whose names match are listed and classified and scattered videos are classified by their folder;
//   the search results and directory listings go into cache for a few minutes, since tapping play searches every source at once;
// - a Blu-ray folder (holding BDMV/STREAM/*.m2ts): the feature is the largest m2ts in STREAM and the player turns the M2TS into a standard TS to read it;
//   an ISO image is a video file on its own (the player reading the UDF filesystem inside);
// - quality: besides the original picture, lines for 超清, 高清 and 标清 (Quark's cloud transcoding for its web player, /file/v2/play on drive-pc.quark.cn;
//   the client's /file/v2/play/project now always reports plf_invalid), with the episode URL written play:<quality>:fid and source.resolve swapping it before playback too;
//   the transcode is HLS (m3u8) needing the login Cookie (412 without) and expiring in 3 hours; the first playback needs Quark to transcode first (21002), taking ten odd seconds;
//   the levels follow the membership (accessable false for what it cannot reach) and a missing level falls back one below; Quark transcodes neither Blu-rays nor ISOs and offers no such lines;
// - the library (source.browse): one directory listed at a time with the films of this level classified and the other subdirectories left for the host to descend into;
// - external subtitles are paired by the host (media.classify giving every video its subtitles: the same name at the start, by episode number, a Subs / 字幕 folder, and all of them for a lone movie),
//   and the subtitle folder is listed on a detail and classified once more. A subtitle file needs a signed direct link too: detail records each video's paired subtitles in cache (a day) and
//   source.resolve swaps the subtitles along with the video URL (one request) for both the original and the transcoded lines, with cache misses simply leaving no subtitles.

const API = "https://drive.quark.cn/1/clouddrive";
/** The API address the web player uses (cloud transcoding lives only here). */
const API_PC = "https://drive-pc.quark.cn/1/clouddrive";
/** The Quark PC client's UA, which alone the direct links accept (the same as OpenList and quarkdrive-webdav). */
const UA =
  "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) quark-cloud-drive/2.5.20 Chrome/100.0.4896.160 Electron/18.3.5.4-b478491100 Safari/537.36 Channel/pckk_other_ch";
const REFERER = "https://pan.quark.cn/";
/** The Origin sent with web player API calls (the same as quarkdrive-webdav). */
const ORIGIN = "https://pan.quark.cn";
/** The QR code sign-in: Quark's web client_id and the login page inside the QR code (captured from the web player and identical to it). */
const LOGIN_API = "https://uop.quark.cn/cas/ajax";
const LOGIN_CLIENT = "532";
const LOGIN_PAGE = "https://su.quark.cn/4_eMHBJ";
/** How many times an API request is tried (a backoff on network errors, 429 and 5xx); once this long (ms) has gone it stops trying, a call taking 30 seconds at most. */
const ATTEMPTS = 3;
const RETRY_BUDGET = 12_000;
/** How episode URLs are written: fid:<file id> for the original picture and play:<quality>:<file id> for a transcode, both stable, with source.resolve recognizing the two prefixes. */
const PLAY = "fid:";
const TRANSCODED = "play:";
/** The transcode levels from low to high (in Quark's notation). */
const RESOLUTIONS = ["low", "normal", "high", "super", "2k", "4k"];
/**
 * The lines offered besides the original picture: their names and the level wanted.
 * @type {{ name: { en: string, zh: string }, resolution: string }[]}
 */
const QUALITY_LINES = [
  { name: { en: "Super HD", zh: "超清" }, resolution: "super" },
  { name: { en: "HD", zh: "高清" }, resolution: "high" },
  { name: { en: "SD", zh: "标清" }, resolution: "normal" },
];
/** How many connections to use: 4 measured as the turning point on Quark. */
const CONNECTIONS = 4;
/** How many seconds a directory listing and a search result stay cached. */
const LIST_TTL = 300;
const PAGE_SIZE = 100;
/** How many entries one page of a search takes. */
const SEARCH_SIZE = 100;
/**
 * How many pages a search may turn at most: with many same-named files (subtitles, screenshots, several versions of an episode) the video may sit beyond the first page;
 * with too broad a keyword (thousands) only the first 500 are looked at, since every playback searches every source and must not turn too many pages.
 */
const SEARCH_PAGES = 5;

// ---------------------------------------------------------------- The login state and requests

/** The Cookie in use: the stored one when the API reissued __puus, and a new one once the user changes the setting's Cookie. */
function cookie() {
  if (!config.COOKIE) throw new Error(i18n.pick({ en: "Fill in the Cookie under Mine → Plugins → Quark Drive first", zh: "请先在“我的 → 插件 → 夸克网盘”中填写 Cookie" }));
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

/**
 * Calls the Quark API: `path` such as "/file/sort", `query` appended after pr=ucpro&fr=pc, `body` the JSON request body and `base` the API address (API by default).
 * An API error throws its description, carrying Quark's error code (`code`).
 * @param {string} path
 * @param {{ method?: string, query?: string, body?: unknown, base?: string }} [options]
 */
async function call(path, { method = "GET", query = "", body, base = API } = {}) {
  const r = await requestWithRetry({
    method,
    url: `${base}${path}?pr=ucpro&fr=pc${query}`,
    headers: {
      Cookie: cookie(),
      Referer: REFERER,
      Origin: ORIGIN,
      "User-Agent": UA,
      Accept: "application/json, text/plain, */*",
      ...(body === undefined ? {} : { "Content-Type": "application/json" }),
    },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  keepCookie(r.setCookie);
  if (r.status === 401) throw new Error(i18n.pick({ en: "The Cookie has expired: copy it again", zh: "Cookie 已失效，请重新复制" }));
  /** @type {{ status?: number, code?: number, message?: string, data?: any, metadata?: any }} */
  let data;
  try {
    data = util.parseJson(r.body);
  } catch {
    throw new Error(i18n.pick({ en: `Quark returned HTTP ${r.status}`, zh: `夸克返回 HTTP ${r.status}` }));
  }
  if ((data.status ?? r.status) >= 400 || (data.code ?? 0) !== 0) {
    throw Object.assign(new Error(data.message || i18n.pick({ en: `Quark returned HTTP ${r.status}`, zh: `夸克返回 HTTP ${r.status}` })), { code: Number(data.code ?? 0) });
  }
  return data;
}

/**
 * Sends a request, retrying with a backoff on network errors, 429 and 5xx (500 ms and 1 s), up to ATTEMPTS times and no more once RETRY_BUDGET has gone.
 * A call the app stopped (code CANCELLED or DEADLINE) is not retried.
 * @param {Parameters<typeof http.request>[0]} options
 */
async function requestWithRetry(options) {
  const began = Date.now();
  for (let attempt = 1; ; attempt++) {
    const last = attempt >= ATTEMPTS || Date.now() - began > RETRY_BUDGET;
    try {
      const r = await http.request(options);
      if ((r.status === 429 || r.status >= 500) && !last) {
        await util.sleep(500 * attempt);
        continue;
      }
      return r;
    } catch (e) {
      if (last || e?.code === "CANCELLED" || e?.code === "DEADLINE") throw e;
      await util.sleep(500 * attempt);
    }
  }
}

// ---------------------------------------------------------------- Directories

/**
 * Lists every entry of directory `fid` (turning all the pages): [{ fid, name, dir, video, parent }], cached for a few minutes.
 * @returns {Promise<{ fid: string, name: string, dir: boolean, video: boolean, parent: string, size: number }[]>}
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
 * @returns {Promise<{ fid: string, name: string, dir: boolean, video: boolean, parent: string, size: number }[]>}
 */
async function searchDrive(keyword) {
  const key = `search ${keyword}`;
  const hit = cache.get(key);
  if (hit) return JSON.parse(hit);
  const entries = [];
  for (let page = 1; page <= SEARCH_PAGES; page++) {
    const r = await call("/file/search", {
      query: `&q=${encodeURIComponent(keyword)}&_page=${page}&_size=${SEARCH_SIZE}&_fetch_total=1&_sort=file_type:desc,updated_at:desc`,
    });
    const found = r.data?.list ?? [];
    for (const f of found) entries.push(entryOf(f));
    const total = Number(r.metadata?._total ?? 0);
    if (found.length < SEARCH_SIZE || page * SEARCH_SIZE >= total) break;
  }
  cache.set(key, JSON.stringify(entries), LIST_TTL);
  return entries;
}

/** One file or folder of the API (directory listings and search results being the same shape). */
function entryOf(f) {
  const name = unescapeHtml(String(f.file_name ?? "")).trim();
  const dir = f.file === false || f.dir === true;
  return {
    fid: String(f.fid),
    name,
    dir,
    video: !dir && (f.category === 1 || media.parseName(name).video),
    parent: String(f.pdir_fid ?? ""),
    size: Number(f.size ?? 0),
  };
}

/** Quark escapes & < > and the like inside the file names it returns. */
function unescapeHtml(s) {
  return s
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&quot;/g, '"')
    .replace(/&#39;/g, "'")
    .replace(/&amp;/g, "&");
}

const normalize = (s) => s.toLowerCase().replace(/[\s·:：,，.!！?？'"“”-]/g, "");

// ---------------------------------------------------------------- Films

/** How library directory paths are written: d/<folder id>/<name>, the name being the context used when classifying. */
const folderPath = (fid, name) => `d/${fid}/${name}`;

function parseFolder(path) {
  const m = /^d\/([^/]+)\/(.*)$/s.exec(String(path));
  return m ? { fid: m[1], name: m[2] } : null;
}

/**
 * A film id: w/<directory id>/<the film's identity in that directory>/<the directory name used when classifying>. A detail lists that directory, classifies it again under the same name and finds the film by its identity;
 * an empty identity marks a season folder and the like, where the whole directory is one film.
 */
const workId = (fid, key, name) => `w/${fid}/${key}/${name}`;

function parseWork(id) {
  const m = /^w\/([^/]+)\/([^/]*)\/(.*)$/s.exec(String(id));
  return m ? { fid: m[1], key: m[2], name: m[3] } : null;
}

/** The note in a list: a Blu-ray, a season folder, how many episodes, how many versions. */
function remarksOf(w) {
  if (w.disc) return i18n.pick({ en: "Disc", zh: "原盘" });
  if (w.folder !== undefined) return i18n.pick({ en: "Folder", zh: "文件夹" });
  if (w.kind === "tv") {
    const count = w.lines[0]?.files.length ?? 0;
    return i18n.pick({ en: `${count} episode${count === 1 ? "" : "s"}`, zh: `${count} 集` });
  }
  return w.lines.length > 1 ? i18n.pick({ en: `${w.lines.length} versions`, zh: `${w.lines.length} 个版本` }) : i18n.pick({ en: "Original", zh: "原画" });
}

/**
 * Sidecar cover reference (`fid:<id>`, credential-free): the host resolves it via `source.resolve` at fetch time.
 * @param {NTV.Work} work
 * @param {{ fid: string }[]} entries
 */
function coverUrl(work, entries) {
  const index = /** @type {NTV.Work & { cover?: number }} */ (work).cover;
  const fid = index !== undefined ? entries[index]?.fid : undefined;
  return fid ? PLAY + fid : undefined;
}

/**
 * Classifying one directory (the host's media.classify, sharing rules with the other storage plugins) → the films recognized and the subdirectories to descend into.
 * @param {string} fid the directory id
 * @param {string} name the directory's name (an empty string for the root)
 * @param {{ fid: string, name: string, dir: boolean, size: number }[]} entries
 */
function shelve(fid, name, entries) {
  const shelf = media.classify(name, entries);
  const items = shelf.works.map((w) => ({
    id: w.folder !== undefined ? workId(entries[w.folder].fid, "", w.context ?? w.title) : workId(fid, w.key, name),
    title: w.title,
    year: w.year,
    kind: w.kind,
    aliases: w.aliases,
    poster: coverUrl(w, entries),
    remarks: remarksOf(w),
  }));
  return { items, folders: shelf.folders.map((i) => entries[i]) };
}

/** When the detail URL states no identity (a season folder): the series with the most episodes, or the first film without a series. */
function primary(works) {
  const own = works.filter((w) => w.folder === undefined);
  const shows = own.filter((w) => w.kind === "tv");
  shows.sort((a, b) => (b.lines[0]?.files.length ?? 0) - (a.lines[0]?.files.length ?? 0));
  return shows[0] ?? own[0] ?? null;
}

/**
 * The classification used by a detail: when the directory holds a subtitle folder (Subs, 字幕) it is listed too and its files, carrying folder (the subtitle folder's index),
 * are classified once more so the host pairs those subtitles with the videos. A subtitle folder that cannot be listed simply costs a few subtitles.
 * @param {string} fid
 * @param {string} name
 */
async function shelveWithSubtitles(fid, name) {
  const entries = await list(fid);
  const shelf = media.classify(name, entries);
  if (shelf.subtitleFolders.length === 0) return { entries, works: shelf.works };
  /** @type {(typeof entries[number] & { folder?: number })[]} */
  const all = [...entries];
  for (const i of shelf.subtitleFolders) {
    for (const e of await list(entries[i].fid).catch(() => [])) if (!e.dir) all.push({ ...e, folder: i });
  }
  return { entries: all, works: media.classify(name, all).works };
}

/** How long (seconds, a day at most) a video's paired subtitles stay in cache, which resolve reads by the video's fid during playback and renewal. */
const SUBTITLE_TTL = 86_400;

/**
 * Records a video's paired subtitles (their fids, names, languages and formats) for resolve.
 * @param {string} fid the video's fid
 * @param {NTV.WorkSubtitle[]} subtitles
 * @param {{ fid: string }[]} entries
 */
function rememberSubtitles(fid, subtitles, entries) {
  const key = `subtitles ${fid}`;
  if (subtitles.length === 0) return cache.remove(key);
  const list = subtitles.map((s) => ({ fid: entries[s.index].fid, format: s.format, name: s.name, language: s.language }));
  cache.set(key, JSON.stringify(list), SUBTITLE_TTL);
}

/**
 * Turns a video's external subtitles into signed direct links (one request for all of them), empty when nothing was recorded or the fetch fails (which never breaks playback).
 * A direct link carries no extension, so the format is the one the host recognized.
 * @param {string} fid the video's fid
 * @returns {Promise<NTV.Subtitle[]>}
 */
async function subtitlesOf(fid) {
  const hit = cache.get(`subtitles ${fid}`);
  if (!hit) return [];
  /** @type {{ fid: string, format: NTV.WorkSubtitle["format"], name?: string, language?: string }[]} */
  const subtitles = JSON.parse(hit);
  try {
    const r = await call("/file/download", { method: "POST", body: { fids: subtitles.map((s) => s.fid) } });
    /** @type {Map<string, string>} */
    const links = new Map((r.data ?? []).map((d) => [String(d.fid), String(d.download_url ?? "")]));
    return subtitles
      .filter((s) => links.get(s.fid))
      .map((s) => ({ url: /** @type {string} */ (links.get(s.fid)), format: s.format, name: s.name, language: s.language }));
  } catch {
    return [];
  }
}

/** The episodes: URLs of fid:<file id> (stable) turned into direct links by this plugin's source.resolve before playback, over 4 connections. */
const episode = (fid, name) => ({ name, url: PLAY + fid, resolve: true, connections: CONNECTIONS });

/** The transcoded episodes: play:<quality>:<file id>, a transcode mostly being HLS (many short requests) and taking no multiple connections. */
const transcodedEpisode = (resolution, fid, name) => ({ name, url: `${TRANSCODED}${resolution}:${fid}`, resolve: true });

// ---------------------------------------------------------------- Exports

/** Plugin level: tests the Cookie (by fetching the first page of the drive's root). */
async function validate() {
  await call("/file/sort", { query: "&pdir_fid=0&_page=1&_size=1&_fetch_total=1" });
}

/** How many matching folders a search may list (one request each, cached); the rest are not listed and count as one film. */
const MAX_EXPAND = 5;

/**
 * Turns a full-drive search (Quark's own, whatever level the files sit on) into films:
 * - folders whose names match are listed and classified, everything recognized inside counting (the seasons of a series folder, the versions of a movie folder);
 * - scattered videos (whose folder did not match) are classified grouped by their folder (the episodes of one folder making one series), taking only the ones whose titles match.
 */
async function search(keyword) {
  const kw = normalize(keyword);
  if (!kw) return { items: [], hasMore: false };
  const entries = await searchDrive(keyword.trim());
  /** @param {{ title: string, aliases: string[] }} p */
  const matches = (p) => [p.title, ...p.aliases].some((t) => normalize(t).includes(kw));
  /** @type {any[]} */
  const items = [];
  const folders = entries.filter((e) => e.dir && matches(media.parseName(e.name)));
  const taken = new Set(folders.map((e) => e.fid));
  for (const [i, f] of folders.entries()) {
    if (i < MAX_EXPAND) {
      items.push(...shelve(f.fid, f.name, await list(f.fid)).items);
    } else {
      const p = media.parseName(f.name);
      items.push({ id: workId(f.fid, "", f.name), title: p.title, year: p.year, aliases: p.aliases, remarks: i18n.pick({ en: "Folder", zh: "文件夹" }) });
    }
  }
  /** @type {Map<string, typeof entries>} the containing folder → the scattered videos */
  const loose = new Map();
  for (const e of entries) {
    if (!e.video || taken.has(e.parent)) continue;
    loose.set(e.parent, [...(loose.get(e.parent) ?? []), e]);
  }
  for (const [parent, files] of loose) {
    items.push(...shelve(parent, "", files).items.filter(matches));
  }
  return { items, hasMore: false };
}

async function detail(id) {
  const ref = parseWork(id);
  if (!ref) return null;
  const { entries, works } = await shelveWithSubtitles(ref.fid, ref.name);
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
  if (work.disc) {
    const main = await discMain(ref.fid);
    return main ? { ...base, lines: [{ name: i18n.pick({ en: "Disc", zh: "原盘" }), episodes: [episode(main.fid, i18n.pick({ en: "Feature", zh: "正片" }))] }] } : null;
  }
  const lines = work.lines.map((l) => ({
    name: work.lines.length === 1 || !l.name ? i18n.pick({ en: "Original", zh: "原画" }) : l.name,
    episodes: l.files.map((f) => episode(entries[f.index].fid, f.name)),
  }));
  for (const f of work.lines.flatMap((l) => l.files)) rememberSubtitles(entries[f.index].fid, f.subtitles, entries);
  // The transcoded lines follow the first version (Quark transcodes no ISO)
  const transcodable = (work.lines[0]?.files ?? []).filter((f) => !/\.iso$/i.test(entries[f.index].name));
  if (transcodable.length > 0) {
    for (const q of QUALITY_LINES) {
      lines.push({ name: i18n.pick(q.name), episodes: transcodable.map((f) => transcodedEpisode(q.resolution, entries[f.index].fid, f.name)) });
    }
  }
  return { ...base, lines };
}

/** The feature of a Blu-ray folder: the largest m2ts in BDMV/STREAM, null when it is not a Blu-ray. */
async function discMain(fid) {
  const dir = (entries, name) => entries.find((e) => e.dir && e.name.toUpperCase() === name);
  const bdmv = dir(await list(fid), "BDMV");
  const stream = bdmv && dir(await list(bdmv.fid), "STREAM");
  if (!stream) return null;
  const clips = (await list(stream.fid)).filter((e) => !e.dir && /\.(m2ts|mts)$/i.test(e.name));
  return clips.sort((a, b) => b.size - a.size)[0] ?? null;
}

/**
 * The library: lists one directory (an empty path for the root and d/fid/name otherwise) and classifies its films (media.classify),
 * leaving the other subdirectories for the host to descend into.
 * @param {string} path
 */
async function browse(path) {
  const here = path ? parseFolder(path) : { fid: "0", name: "" };
  if (!here) return null;
  const { items, folders } = shelve(here.fid, here.name, await list(here.fid));
  return { items, folders: folders.map((e) => ({ path: folderPath(e.fid, e.name), name: e.name })) };
}

/** An episode URL (fid:<file id>) → a signed direct link: with the Cookie, the PC client's UA and the Referer, over 4 connections, and the paired subtitles resolved too. The host resolves again on an expiry. */
async function resolve(url) {
  if (url.startsWith(TRANSCODED)) return resolveTranscoded(url.slice(TRANSCODED.length));
  if (!url.startsWith(PLAY)) return null;
  const fid = url.slice(PLAY.length);
  // Fetched along with the video's direct link (subtitlesOf catching its own errors so playback never fails)
  const subtitles = subtitlesOf(fid);
  const r = await call("/file/download", { method: "POST", body: { fids: [fid] } }).catch((e) => {
    // Quark caps direct links by file size (about 100 MB and above without a membership)
    if (e.code === 23018) throw new Error(i18n.pick({ en: "Quark limits the original direct link of this large file: switch to the Super HD or HD line", zh: "夸克限制了这个大文件的原画直链，请切到超清、高清线路" }));
    throw e;
  });
  const link = r.data?.[0]?.download_url;
  if (!link) throw new Error(i18n.pick({ en: "Quark gave no download address (the file may be deleted or blocked)", zh: "夸克没有给出下载地址（文件可能已删除或违规）" }));
  return {
    url: link,
    headers: { Cookie: cookie(), Referer: REFERER, "User-Agent": UA },
    connections: CONNECTIONS,
    expiresAt: expiresOf(link),
    subtitles: await subtitles,
  };
}

/** How long (ms) to wait before asking again while transcoding (21002), about 15 seconds in all, a call taking 30 seconds at most. */
const TRANSCODE_WAITS = [1000, 2000, 3000, 4000, 5000];

/** Quark's playback API error codes → the reasons shown to the user. */
/** @type {Record<number, { en: string, zh: string }>} */
const PLAY_ERRORS = {
  21001: { en: "Quark cannot find this video", zh: "夸克找不到这个视频" },
  21002: { en: "Quark is still transcoding this video: try again later, or play the original", zh: "夸克还在转码这个视频，请稍后再试，或先用原画" },
  21003: { en: "Quark cannot play this video online: play the original", zh: "夸克不能在线播放这个视频，请用原画" },
  21005: { en: "This file is not a video", zh: "这个文件不是视频" },
  21112: { en: "Quark cannot play this video online: play the original", zh: "夸克不能在线播放这个视频，请用原画" },
  22001: { en: "Quark cannot play this video online (a flagged file)", zh: "夸克不能在线播放这个视频（风险文件）" },
};

/**
 * The transcoded URL ("quality:file id"): the Quark web player's API (/file/v2/play) gives the levels this account can watch and the one wanted is taken;
 * a missing one falls back a level below and then searches upwards. The first playback needs Quark to transcode first (21002), so it asks again after a while.
 * The transcode is HLS whose m3u8 and segments both need the login Cookie (412 without), the URL expiring in 3 hours (as auth_key states).
 * @param {string} spec
 */
async function resolveTranscoded(spec) {
  const at = spec.indexOf(":");
  if (at < 0) return null;
  const [want, fid] = [spec.slice(0, at), spec.slice(at + 1)];
  const subtitles = subtitlesOf(fid);
  const r = await playInfo(fid);
  /** @type {Map<string, string>} the quality → the URL */
  const ready = new Map();
  for (const v of r.data?.video_list ?? []) {
    const link = v.video_info?.url;
    // A members-only level has accessable false and an unfinished one has trans_status other than success
    if (!link || v.accessable === false || (v.trans_status && v.trans_status !== "success")) continue;
    ready.set(String(v.resolution ?? v.video_info?.resolution ?? ""), link);
  }
  const rank = RESOLUTIONS.indexOf(want);
  const order = [...RESOLUTIONS.slice(0, rank + 1).reverse(), ...RESOLUTIONS.slice(rank + 1)];
  const link = order.map((q) => ready.get(q)).find(Boolean);
  if (!link) throw new Error(i18n.pick({ en: "This account has no transcoded quality to play online: play the original", zh: "这个账号没有可以在线播放的转码清晰度，请用原画" }));
  return { url: link, headers: { Cookie: cookie(), Referer: REFERER, "User-Agent": UA }, expiresAt: authExpiry(link), subtitles: await subtitles };
}

/** Asks Quark for this video's transcode, waiting and asking again while it runs (21002) and turning any other error into a reason in the app's language. */
async function playInfo(fid) {
  for (let i = 0; ; i++) {
    try {
      return await call("/file/v2/play", {
        method: "POST",
        base: API_PC,
        query: "&uc_param_str=",
        body: { fid, resolutions: RESOLUTIONS.join(","), supports: "fmp4,m3u8" },
      });
    } catch (e) {
      if (e.code === 21002 && i < TRANSCODE_WAITS.length) {
        await util.sleep(TRANSCODE_WAITS[i]);
        continue;
      }
      const reason = PLAY_ERRORS[e.code];
      throw reason ? new Error(i18n.pick(reason)) : e;
    }
  }
}

/** The transcoded URL's expiry: auth_key=<expiry seconds>-<random>-<valid seconds>-<signature> turned into milliseconds, left out when unrecognized. */
function authExpiry(link) {
  const m = /[?&]auth_key=(\d+)-/.exec(link);
  return m ? Number(m[1]) * 1000 : undefined;
}

/** The direct link's expiry: the Expires (seconds) of an OSS signed URL turned into milliseconds, left out without one (the host waiting for the real expiry). */
function expiresOf(link) {
  const m = /[?&]Expires=(\d+)/.exec(link);
  return m ? Number(m[1]) * 1000 : undefined;
}

// ---------------------------------------------------------------- The QR code sign-in

/** A random request_id (the web player uses a UUID). */
function requestId() {
  const h = crypto.randomBytes(16);
  return `${h.slice(0, 8)}-${h.slice(8, 12)}-${h.slice(12, 16)}-${h.slice(16, 20)}-${h.slice(20)}`;
}

/** Fetches the QR code sign-in's token, the QR code being the login page address the Quark app accepts; polling reuses the same request_id (as the web player does). */
async function loginStart() {
  const rid = requestId();
  const data = JSON.parse(await http.get(`${LOGIN_API}/getTokenForQrcodeLogin?client_id=${LOGIN_CLIENT}&v=1.2&request_id=${rid}`));
  const token = data.data?.members?.token;
  if (data.status !== 2000000 || !token) throw new Error(data.message || i18n.pick({ en: "Cannot get the sign-in QR code", zh: "取不到登录二维码" }));
  const query = `token=${encodeURIComponent(token)}&client_id=${LOGIN_CLIENT}&ssb=weblogin&uc_param_str=&uc_biz_str=${encodeURIComponent("S:custom|OPT:SAREA@0|OPT:IMMERSIVE@1|OPT:BACK_BTN_STYLE@0")}`;
  return { qrcode: `${LOGIN_PAGE}?${query}`, session: `${rid} ${token}` };
}

/**
 * Polls the scan result: 50004001 still waits and 50004002 to 50004004 mean the QR code expired; a confirmation yields a service_ticket
 * which is used to reach pan.quark.cn/account/info, the response (and its redirects) setting the login Cookie.
 * @param {string} session
 * @returns {Promise<{ status: "waiting" | "scanned" | "expired" | "done", values?: { COOKIE: string } }>}
 */
async function loginPoll(session) {
  const [rid, token] = String(session).split(" ");
  const data = JSON.parse(
    await http.get(`${LOGIN_API}/getServiceTicketByQrcodeToken?client_id=${LOGIN_CLIENT}&v=1.2&request_id=${rid}&token=${encodeURIComponent(token)}`),
  );
  const ticket = data.data?.members?.service_ticket;
  if (data.status === 2000000 && ticket) return { status: "done", values: { COOKIE: await cookieOfTicket(ticket) } };
  if ([50004002, 50004003, 50004004].includes(data.status)) return { status: "expired" };
  return { status: "waiting" };
}

/** Exchanges the service_ticket for the login Cookie, collecting Set-Cookie hop by hop (the host not following redirects automatically, since the intermediate hops set some too). */
async function cookieOfTicket(ticket) {
  /** @type {Map<string, string>} */
  const jar = new Map();
  let url = `https://pan.quark.cn/account/info?st=${encodeURIComponent(ticket)}&lw=scan`;
  for (let hop = 0; hop < 5 && url; hop++) {
    const header = [...jar].map(([k, v]) => `${k}=${v}`).join("; ");
    const r = await http.request({
      url,
      redirect: "manual",
      headers: { Referer: REFERER, Origin: ORIGIN, "User-Agent": UA, ...(header ? { Cookie: header } : {}) },
    });
    for (const c of r.setCookie) {
      const pair = c.split(";")[0].trim();
      const eq = pair.indexOf("=");
      if (eq > 0) jar.set(pair.slice(0, eq), pair.slice(eq + 1));
    }
    url = r.status >= 300 && r.status < 400 && r.headers.location ? util.resolveUrl(url, r.headers.location) : "";
  }
  if (!jar.has("__pus")) throw new Error(i18n.pick({ en: "Scanned, but no sign-in Cookie came back", zh: "扫码成功了，但没拿到登录 Cookie" }));
  return [...jar].map(([k, v]) => `${k}=${v}`).join("; ");
}

export { validate };

/** @type {NTV.Login} */
export const login = { start: loginStart, poll: loginPoll };

/** @type {NTV.Source} */
export const source = { search, detail, resolve, browse };
