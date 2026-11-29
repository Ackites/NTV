// ==NTVPlugin==
// @id          smb-example
// @name        SMB 共享
// @version     1
// @api         2
// @provides    source
// @description 把局域网里的 SMB 共享（Windows 共享文件夹、NAS）当作播放源：按片名匹配子文件夹（剧集，一个文件一集）或视频文件（电影），也能加进片库。支持 SMB 2/3，不支持 SMB1
// @hosts       *
// @field       url url 共享地址（如 smb://192.168.1.10/影视，可以带子目录）
// @field       username text? 用户名（访客留空）
// @field       password secret? 密码
// ==/NTVPlugin==

// @ts-check
/// <reference path="../ntv-plugin.d.ts" />

// - A Blu-ray folder (BDMV/STREAM/*.m2ts): the feature is the largest m2ts in STREAM;

const VIDEO = /\.(mp4|mkv|mov|m4v|webm|flv|ts|avi|m2ts|mts|iso)$/i;
const SUBTITLE = /\.(srt|ass|ssa|vtt)$/i;
/** Listings are cached for a few seconds: matching queries many videos at once and a library scan lists level after level. */
const LIST_TTL = 300;
const EPISODE =
  /(第\s*[0-9一二三四五六七八九十百]+\s*[集话話]|(?<=^|[\s._\-[\]()（）])(?:[Ss]\d{1,2}[Ee]\d{1,4}|[Ee][Pp]?\d{1,4})(?=[\s._\-[\]()（）]|$))/;
const SEASON_DIR = /^(?:season|series|s)[\s._-]*0*(\d{1,2})$|^第\s*([0-9一二三四五六七八九十]+)\s*季$/i;
const YEAR = /[(（\[【]((?:19|20)\d{2})[)）\]】]|(?:^|[.\s_])((?:19|20)\d{2})(?=[.\s_]|$)/;

/** The share URL, guaranteed to end with /. */
function root() {
  return config.url.trim().replace(/\/*$/, "/");
}

/** The account used for listings (undefined for a guest). */
function account() {
  return config.username ? { username: config.username, password: config.password ?? "" } : undefined;
}

function headers() {
  return config.username ? { Authorization: "Basic " + util.base64Encode(config.username + ":" + (config.password ?? "")) } : {};
}

/** The URL of one entry in a directory: a directory ends with /. */
const join = (dir, e) => dir.replace(/\/*$/, "/") + encodeURIComponent(e.name) + (e.dir ? "/" : "");

/** The last level of the URL (decoded). */
const nameOf = (url) => decodeURIComponent(url.replace(/\/$/, "").split("/").pop() ?? "");

async function list(url) {
  const key = "list " + url;
  const hit = cache.get(key);
  if (hit) return JSON.parse(hit);
  const entries = (await smb.list(url, account())).map((e) => ({ ...e, url: join(url, e) }));
  cache.set(key, JSON.stringify(entries), LIST_TTL);
  return entries;
}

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

const episodeMark = (name) => EPISODE.exec(name.replace(VIDEO, ""));

function byEpisode(a, b) {
  const n = (name) => {
    const digits = (episodeMark(name)?.[1] ?? name).match(/\d+/g);
    return digits ? Number(digits[digits.length - 1]) : NaN;
  };
  const [x, y] = [n(a.name), n(b.name)];
  if (!Number.isNaN(x) && !Number.isNaN(y) && x !== y) return x - y;
  return a.name.localeCompare(b.name, "zh");
}

async function validate() {
  if (!/^smb:\/\/[^/]+\/[^/]+/i.test(config.url.trim())) throw new Error("地址应为 smb://主机/共享名");
  await smb.list(root(), account());
  return { url: root() };
}

async function search(keyword) {
  const kw = normalize(keyword);
  const items = (await list(root()))
    .filter((e) => (e.dir || VIDEO.test(e.name)) && normalize(titleOf(e.name)).includes(kw))
    .map((e) => ({ id: e.url, title: titleOf(e.name), year: yearOf(e.name), remarks: e.dir ? "文件夹" : "视频" }));
  return { items, hasMore: false };
}

function subtitlesOf(video, entries) {
  const base = video.name.replace(VIDEO, "");
  return entries
    .filter((e) => !e.dir && SUBTITLE.test(e.name) && e.name.startsWith(base))
    .map((e) => {
      const label = e.name.slice(base.length).replace(SUBTITLE, "").replace(/^[._\s-]+/, "");
      return label ? { url: e.url, name: label } : { url: e.url };
    });
}

async function detail(id) {
  const isDir = id.endsWith("/");
  const name = nameOf(id);
  const parent = isDir ? id : id.slice(0, id.lastIndexOf("/") + 1);
  const entries = await list(parent);
  let files = isDir ? entries.filter((e) => !e.dir && VIDEO.test(e.name)).sort(byEpisode) : entries.filter((e) => e.url === id);
  if (!isDir && files.length === 0) files = [{ name, url: id, dir: false, size: 0 }];
  if (isDir && files.length === 0) {
    const main = await discMain(entries);
    if (main) files = [{ ...main, name: "正片" }];
  }
  if (files.length === 0) return null;
  return {
    id,
    title: titleOf(name),
    year: yearOf(name),
    kind: isDir && files.length > 1 ? "tv" : "movie",
    lines: [
      {
        name: "SMB",
        episodes: files.map((f) => ({
          name: isDir ? (episodeMark(f.name)?.[1] ?? titleOf(f.name)) : "正片",
          url: f.url,
          playable: true,
          headers: headers(),
          subtitles: subtitlesOf(f, entries),
        })),
      },
    ],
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

async function browse(path) {
  const url = path || root();
  const name = path ? nameOf(url) : "";
  const entries = await list(url);
  if (name && entries.some((e) => e.dir && e.name.toUpperCase() === "BDMV")) {
    return { items: [{ id: url, title: titleOf(name), year: yearOf(name), kind: "movie", remarks: "原盘" }] };
  }
  const videos = entries.filter((e) => !e.dir && VIDEO.test(e.name));
  const items = [];
  const shows = new Set();
  for (const e of videos) {
    const mark = episodeMark(e.name);
    if (mark) {
      const show = titleOf(e.name.slice(0, mark.index).replace(/[\s._-]+$/, "")) || titleOf(name);
      if (!show || shows.has(normalize(show))) continue;
      shows.add(normalize(show));
      items.push({ id: url, title: show, year: yearOf(e.name.slice(0, mark.index)) ?? yearOf(name), kind: "tv", remarks: "分集" });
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
      items.push({ id: e.url, title, year: yearOf(name), kind: "tv", remarks: "文件夹" });
    } else {
      folders.push({ path: e.url, name: e.name });
    }
  }
  return { folders, items };
}

/** @type {NTV.Source} */
export const source = { validate, search, detail, browse };
