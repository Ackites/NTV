// ==NTVPlugin==
// @id          maccms
// @name        苹果 CMS
// @name:en     Apple CMS
// @version     8
// @api         2
// @provides    source
// @description 苹果 CMS 采集接口（V10 / V8，JSON / XML / 海洋 xmlsea，UTF-8 / GBK；兼容海洋、飞飞、马克斯、赞片、赤兔等 CMS 资源站）；每个资源站添加为一个播放源
// @description:en The Apple CMS (MacCMS) collection API (V10 / V8, JSON / XML / Ocean xmlsea, UTF-8 / GBK; also Ocean, Feifei, Max, Zanpian, Chitu and other CMS sites); each site is added as a playback source
// @hosts       *
// @field       api url 接口地址
// @field:en    api API address
// ==/NTVPlugin==

// The built-in playback source plugin: every resource site is one instance and the instance config item api is its API URL (filled in by the user, hence @hosts *).
// It follows the same contract as third-party plugins and runs in the same sandbox; the host's http decodes GBK and util.parseJson keeps snowflake ids precise.
//
// Compatibility (measured on the 15 resource sites and 41 API URLs listed by the resource site community; the real samples are in ext/ntv-native/tests/fixtures/maccms):
// - The response format is recognized from the content (the at/xml and at/xmlsea in a URL still return JSON on some sites): JSON, XML and Ocean CMS's xmlsea;
// - Detail and search use V10's ac=detail first; when the API does not take it (old V8, MaxCMS and the like only have ac=videolist, answering with a web page, non-API content or an HTTP error)
//   ac=videolist is tried once more; network failures, timeouts and errors the API states explicitly are not retried;
// - Testing the connection checks the category list and also tries a search by title: a few sites (Maotai, Yingju) explicitly forbid keyword search, cannot find videos and are refused when added;
// - Play strings: lines are separated by $$$, episodes by # and the name and URL by $; Ocean CMS appends the line name (name$url$line) and a name may hold a $ itself;
//   a scheme-less //host/... is completed to https. Whether it is directly playable, playable lines coming first and filling in a missing episode name are the host's job by the contract.

/** The keyword used when testing the connection: a common one that most sites can find results for. */
const SEARCH_PROBE = "爱";

/** The separator between lines. */
const LINE_SEPARATOR = "$$$";

/**
 * Search results (`ac=detail`) already carry every video's lines, so they stay in the memory cache this long (seconds) and the `detail` right after uses them
 * instead of requesting again (saving one round trip per candidate when play is tapped). Keyed by API URL, so the resource sites of one plugin never mix.
 */
const DETAIL_TTL = 600;
const detailKey = (api, id) => `detail ${api} ${id}`;
/** Sites that reject `ac=detail` and require `ac=videolist` (V8, MaxCMS) stay remembered to skip a wasted round trip. */
const V8_TTL = 3600;
const v8Key = (api) => `v8 ${api}`;
const INT_RE = /^-?\d+$/;
const DOUBAN_ID_RE = /^[1-9]\d*$/;
const ENCODE_SPACE_RE = /%20/g;

// ---------- The API URL ----------

/**
 * Normalizes the API URL: the query string and fragment are dropped, so is /at/<format>/ in the path, while /from/<line>/ is kept (the user deliberately taking one source),
 * and the scheme and trailing slash are completed. Common forms: .../provide/vod/, .../provide/vod, .../provide/vod/?ac=list, .../provide/vod/at/xml/, no scheme.
 */
function normalizeEndpoint(input) {
  let rest = String(input ?? "").trim();
  if (!rest) throw new Error(i18n.pick({ en: "The API address is empty", zh: "接口地址为空" }));
  // The query string (ac, at and so on) and the fragment are decided per request and are not part of the base URL
  rest = rest.split(/[?#]/)[0];
  let scheme = "http";
  const sep = rest.indexOf("://");
  if (sep >= 0) {
    scheme = rest.slice(0, sep).toLowerCase();
    rest = rest.slice(sep + 3);
  }
  if (scheme !== "http" && scheme !== "https") throw new Error(i18n.pick({ en: "The API address must start with http:// or https://", zh: "接口地址必须以 http:// 或 https:// 开头" }));
  const slash = rest.indexOf("/");
  const host = slash >= 0 ? rest.slice(0, slash) : rest;
  const path = slash >= 0 ? rest.slice(slash + 1) : "";
  if (!host || /\s/.test(host)) throw new Error(i18n.pick({ en: "The API address has no host", zh: "接口地址缺少域名" }));
  const segments = path.split("/").filter(Boolean);
  // The response format is recognized from the content, so any format declared in the URL is dropped
  const at = segments.findIndex((s) => s.toLowerCase() === "at");
  if (at >= 0 && at + 1 < segments.length) segments.splice(at, 2);
  return `${scheme}://${host}/${segments.map((s) => `${s}/`).join("")}`;
}

/** Appends query parameters to the base URL (application/x-www-form-urlencoded: a space becomes +). */
function endpointUrl(base, params) {
  const encode = (s) => encodeURIComponent(s).replace(ENCODE_SPACE_RE, "+");
  return `${base}?${params.map(([k, v]) => `${encode(k)}=${encode(v)}`).join("&")}`;
}

// ---------- Parsing responses ----------

/** A parse failure: kind is unrecognized (not an API response), malformed (broken format), api (the API returned an error) or status (an HTTP error). */
function failure(kind, message, detail) {
  return Object.assign(new Error(message), { kind, detail });
}

/** Looks like the API does not take this ac (ac=videolist may work): a web page, non-API content, a broken format, or an HTTP 4xx or 5xx. */
const unsupported = (e) => e.kind === "status" || e.kind === "unrecognized" || e.kind === "malformed";

/** A short piece from the start of the response, for error messages. */
function head(body) {
  const chars = Array.from(body.slice(0, 80));
  return chars.length > 40 ? `${chars.slice(0, 40).join("")}…` : body;
}

/** Parses one API response, detecting JSON or XML from the content → { page, pageCount, items }. */
function parse(rawText) {
  // Fast path: avoid copying 250KB+ JSON/XML payloads when there is no leading BOM or whitespace.
  let startIdx = rawText.charCodeAt(0) === 0xfeff ? 1 : 0;
  while (startIdx < rawText.length && isAsciiWs(rawText.charCodeAt(startIdx))) startIdx++;
  const body =
    startIdx === 0
      ? rawText.charCodeAt(0) > 127
        ? rawText.trimStart()
        : rawText
      : rawText.slice(startIdx).trimStart();
  const unrecognized = () => failure("unrecognized", i18n.pick({ en: `Not an Apple CMS API response: ${head(body)}`, zh: `不是苹果 CMS 接口的响应：${head(body)}` }));
  if (body.startsWith("{")) return parseJsonResponse(body);
  if (body.startsWith("<")) {
    // A web page (a site's home page, a firewall check page, a 404 page) is not an API response and is not treated as broken XML
    const start = body.slice(0, 64).toLowerCase();
    if (start.startsWith("<!doctype html") || start.startsWith("<html")) throw unrecognized();
    return parseXmlResponse(body, unrecognized);
  }
  throw unrecognized();
}

/** A string or a number, trimmed; an empty string counts as missing. */
function text(value) {
  if (typeof value === "number") return String(value);
  if (typeof value !== "string") return null;
  const s = value.trim();
  return s || null;
}

/** A non-negative integer (a number or a numeric string). */
function integer(value) {
  if (typeof value === "number") return Number.isInteger(value) ? value : null;
  const s = text(value);
  return s !== null && INT_RE.test(s) ? Number(s) : null;
}

/** JSON: { code, msg, page, pagecount, limit, total, list }; the field types differ between sites, so every field is read leniently. */
function parseJsonResponse(body) {
  let root;
  try {
    root = util.parseJson(body);
  } catch (e) {
    throw failure("malformed", i18n.pick({ en: `Malformed response: ${e.message}`, zh: `响应格式错误：${e.message}` }));
  }
  const code = integer(root.code);
  if (code !== null && code !== 1) {
    const message = text(root.msg) ?? `code ${code}`;
    throw failure("api", i18n.pick({ en: `The site returned an error: ${message}`, zh: `资源站返回错误：${message}` }), message);
  }
  const items = [];
  if (Array.isArray(root.list)) {
    for (const entry of root.list) {
      const item = jsonVod(entry);
      if (item) items.push(item);
    }
  }
  return { page: integer(root.page) ?? 1, pageCount: integer(root.pagecount) ?? 1, items };
}

function jsonVod(v) {
  if (!v || typeof v !== "object") return null;
  const urls = text(v.vod_play_url);
  return vod({
    id: text(v.vod_id),
    title: text(v.vod_name),
    poster: text(v.vod_pic),
    remarks: text(v.vod_remarks),
    year: text(v.vod_year),
    category: text(v.type_name),
    aliases: text(v.vod_sub),
    doubanId: text(v.vod_douban_id),
    actors: text(v.vod_actor),
    directors: text(v.vod_director),
    // Defer splitting play strings until `detail()` needs this exact video.
    rawLines: urls ? { from: text(v.vod_play_from), urls } : null,
  });
}

/** XML (at=xml and Ocean CMS's at=xmlsea): <rss><list page pagecount ...><video>...<dl><dd flag="line">第1集$url#...</dd></dl></video></list></rss>. */
function parseXmlResponse(body, unrecognized) {
  let root;
  try {
    root = util.parseXml(body);
  } catch (e) {
    throw failure("malformed", i18n.pick({ en: `Malformed response: ${e.message}`, zh: `响应格式错误：${e.message}` }));
  }
  // Most likely a web page or an error page
  if (root.tag !== "rss") throw unrecognized();
  const list = child(root, "list");
  const attr = (name) => integer(list?.attrs?.[name]);
  const items = [];
  for (const node of list?.children ?? []) {
    if (node.tag !== "video") continue;
    const item = xmlVideo(node);
    if (item) items.push(item);
  }
  return { page: attr("page") ?? 1, pageCount: attr("pagecount") ?? 1, items };
}

function xmlVideo(node) {
  /** @type {string | null} */ let id = null;
  /** @type {string | null} */ let title = null;
  /** @type {string | null} */ let poster = null;
  /** @type {string | null} */ let remarks = null;
  /** @type {string | null} */ let year = null;
  /** @type {string | null} */ let category = null;
  /** @type {string | null} */ let actors = null;
  /** @type {string | null} */ let directors = null;
  /** @type {[string, string][] | null} */
  let dds = null;
  // Single pass over `<video>` children (replaces 10 linear child() scans per item).
  for (const c of node.children) {
    switch (c.tag) {
      case "id":
        if (id === null) id = text(c.text);
        break;
      case "name":
        if (title === null) title = text(c.text);
        break;
      case "pic":
        if (poster === null) poster = text(c.text);
        break;
      case "note":
        if (remarks === null) remarks = text(c.text);
        break;
      case "year":
        if (year === null) year = text(c.text);
        break;
      case "type":
        if (category === null) category = text(c.text);
        break;
      case "actor":
        if (actors === null) actors = text(c.text);
        break;
      case "director":
        if (directors === null) directors = text(c.text);
        break;
      case "dl":
        if (dds === null) {
          dds = [];
          for (const dd of c.children) {
            if (dd.tag === "dd") dds.push([dd.attrs?.flag ?? "", dd.text ?? ""]);
          }
        }
        break;
    }
  }
  return vod({
    id,
    title,
    poster,
    remarks,
    year,
    category,
    // XML carries no aliases and no Douban id
    aliases: null,
    doubanId: null,
    actors,
    directors,
    rawLines: dds && dds.length > 0 ? { dds } : null,
  });
}

const child = (node, tag) => (node?.children ?? []).find((n) => n.tag === tag);

/**
 * One video; null without an id or title. A year of 0 counts as absent.
 * The information matching uses: the category name becomes the kind, vod_sub is split into aliases, the Douban id (0 meaning none) and the director and actors are split into names.
 */
function vod({ id, title, poster, remarks, year, category, aliases, doubanId, actors, directors, rawLines }) {
  if (!id || !title) return null;
  const people = [];
  if (directors) {
    for (const s of directors.split(PEOPLE_SEPARATOR)) {
      const n = s.trim();
      if (n && !UNKNOWN_PERSON.test(n)) people.push(n);
    }
  }
  if (actors) {
    for (const s of actors.split(PEOPLE_SEPARATOR)) {
      const n = s.trim();
      if (n && !UNKNOWN_PERSON.test(n)) people.push(n);
    }
  }
  return {
    id,
    title,
    poster,
    remarks,
    year: year === "0" ? null : year,
    kind: kindOf(category),
    aliases: splitNames(aliases, ALIAS_SEPARATOR),
    ids: doubanId && DOUBAN_ID_RE.test(doubanId) ? { douban: doubanId } : {},
    people,
    rawLines,
  };
}

// ---------- The information matching uses ----------

/** The separators between aliases in vod_sub: / , ， | or two or more spaces in a row ("冷淡的佐藤同學  Shiotaiou no ..."). */
const ALIAS_SEPARATOR = /\s*[/,，|]\s*|\s{2,}/;

/** The separator between cast and crew. */
const PEOPLE_SEPARATOR = /\s*[/,，、|]\s*/;

/** A placeholder name. */
const UNKNOWN_PERSON = /^(未知|内详|不详|暂无|无)$/;

function splitNames(raw, separator) {
  return raw ? raw.split(separator).map((s) => s.trim()).filter(Boolean) : [];
}

/**
 * Turns a resource site's category name (type_name) into a kind: commentary, trailers and extras are not the feature (extra); "xx片" and "电影" are movies;
 * "xx剧", variety shows and galas are series. Anime (series and movies mixed together), documentaries (possibly a series) and other uncertain ones are null.
 */
function kindOf(category) {
  const c = category || "";
  if (/解说|预告|花絮|片花|资讯/.test(c)) return "extra";
  if (/动漫|动画|纪录|记录/.test(c)) return null;
  if (/片$|电影/.test(c)) return "movie";
  if (/剧$|剧集|综艺|晚会|真人秀/.test(c)) return "tv";
  return null;
}

// ---------- Play strings ----------

/** ASCII whitespace check matching JS String.prototype.trim() for ASCII code units. */
function isAsciiWs(c) {
  return c === 32 || (c >= 9 && c <= 13);
}

/** Trims [start, end) without intermediate allocations on the ASCII fast path. */
function trimSlice(s, start, end) {
  while (start < end && isAsciiWs(s.charCodeAt(start))) start++;
  while (end > start && isAsciiWs(s.charCodeAt(end - 1))) end--;
  if (start >= end) return "";
  const sub = s.slice(start, end);
  return sub.charCodeAt(0) > 127 || sub.charCodeAt(sub.length - 1) > 127 ? sub.trim() : sub;
}

/** Whether s[start..end] holds "://" or starts with "//" (after leading whitespace). */
function looksLikeUrlSlice(s, start, end) {
  const proto = s.indexOf("://", start);
  if (proto >= 0 && proto + 3 <= end) return true;
  while (start < end && isAsciiWs(s.charCodeAt(start))) start++;
  if (start < end && s.charCodeAt(start) > 127) {
    return s.slice(start, end).trimStart().startsWith("//");
  }
  return start + 1 < end && s.charCodeAt(start) === 47 && s.charCodeAt(start + 1) === 47;
}

/** Materializes play lines lazily from raw JSON or XML play-string payloads. */
function materializeLines(rawLines) {
  if (!rawLines) return [];
  if (rawLines.urls !== undefined) return jsonLines(rawLines.from, rawLines.urls);
  if (rawLines.dds) {
    const out = [];
    for (let i = 0; i < rawLines.dds.length; i++) {
      const parsed = line(rawLines.dds[i][0], rawLines.dds[i][1], i);
      if (parsed) out.push(parsed);
    }
    return out;
  }
  return [];
}

/** JSON's play strings: vod_play_from and vod_play_url correspond one to one by $$$; when the counts differ they are matched by index. */
function jsonLines(from, urls) {
  if (!urls) return [];
  const names = from ? from.split(LINE_SEPARATOR) : [];
  const rawList = urls.split(LINE_SEPARATOR);
  const out = [];
  for (let i = 0; i < rawList.length; i++) {
    const parsed = line(names[i] ?? "", rawList[i], i);
    if (parsed) out.push(parsed);
  }
  return out;
}

/** One line's episode string; null without a single valid episode. A nameless line is called "Line N" in the app's language. */
function line(name, raw, index) {
  const episodes = [];
  const len = raw.length;
  let pos = 0;
  // Index-based scan avoids allocating raw.split("#") arrays and per-episode [label, url] tuples.
  while (pos <= len) {
    let end = raw.indexOf("#", pos);
    if (end < 0) end = len;
    let start = pos;
    pos = end + 1;
    while (start < end && isAsciiWs(raw.charCodeAt(start))) start++;
    while (end > start && isAsciiWs(raw.charCodeAt(end - 1))) end--;
    if (start >= end) continue;

    const first = raw.indexOf("$", start);
    let label;
    let url;
    if (first < 0 || first >= end) {
      label = "";
      url = trimSlice(raw, start, end);
    } else {
      const second = raw.indexOf("$", first + 1);
      if (
        (second < 0 || second >= end) &&
        (looksLikeUrlSlice(raw, first + 1, end) || !looksLikeUrlSlice(raw, start, first))
      ) {
        label = trimSlice(raw, start, first);
        url = trimSlice(raw, first + 1, end);
      } else {
        const pair = splitEpisodeSlow(raw.slice(start, end));
        label = pair[0];
        url = pair[1];
      }
    }
    if (!url) continue;
    episodes.push({
      name: label,
      url: url.charCodeAt(0) === 47 && url.charCodeAt(1) === 47 ? `https:${url}` : url,
    });
  }
  if (episodes.length === 0) return null;
  return { name: name.trim() || i18n.pick({ en: `Line ${index + 1}`, zh: `线路${index + 1}` }), episodes };
}

/** A piece that looks like a URL: it holds :// or is a scheme-less //host/... */
const looksLikeUrl = (segment) => segment.includes("://") || segment.trimStart().startsWith("//");

/**
 * Fallback for episodes with multiple `$` (such as Ocean CMS `name$url$line` or `$` inside a title)
 * or a URL before a trailing `$`: the URL is the last URL-like piece, what comes before it is the name.
 */
function splitEpisodeSlow(item) {
  const segments = item.split("$");
  let at = -1;
  for (let i = 0; i < segments.length; i++) {
    if (looksLikeUrl(segments[i])) at = i;
  }
  if (at >= 0) return [segments.slice(0, at).join("$").trim(), segments[at].trim()];
  const cut = item.lastIndexOf("$");
  return cut >= 0 ? [item.slice(0, cut).trim(), item.slice(cut + 1).trim()] : ["", item.trim()];
}

// ---------- Requests ----------

/** Fetches and parses one API response; an HTTP error throws a failure of kind status while a network failure or timeout is thrown as it is (without retrying). */
async function fetchApi(base, params) {
  const r = await http.request({ url: endpointUrl(base, params) });
  if (r.status < 200 || r.status >= 300) throw failure("status", i18n.pick({ en: `The server returned HTTP ${r.status}`, zh: `服务器返回 HTTP ${r.status}` }));
  return parse(r.body);
}

/** A video list carrying play strings (detail, search): ac=detail (V10) first, falling back to ac=videolist (V8, MaxCMS) and caching V8 sites to skip repeated probes. */
async function vodList(base, params) {
  const key = v8Key(base);
  if (cache.get(key)) {
    try {
      return await fetchApi(base, [["ac", "videolist"], ...params]);
    } catch (e) {
      if (!unsupported(e)) throw e;
      cache.remove(key);
      return await fetchApi(base, [["ac", "detail"], ...params]);
    }
  }
  try {
    return await fetchApi(base, [["ac", "detail"], ...params]);
  } catch (e) {
    if (!unsupported(e)) throw e;
    try {
      const res = await fetchApi(base, [["ac", "videolist"], ...params]);
      cache.set(key, "1", V8_TTL);
      return res;
    } catch (retry) {
      console.info(`ac=detail failed (${e.message}), ac=videolist failed too (${retry.message}): ${base}`);
      throw retry;
    }
  }
}

/** The instance's API URL (normalized). */
function base() {
  if (!config.api) throw new Error(i18n.pick({ en: "Fill in the API address", zh: "请填写接口地址" }));
  return normalizeEndpoint(config.api);
}

/**
 * Takes the video id out of a detail response: normally only that one is returned (a slightly different id spelling is accepted too); a few sites ignore ids and return a whole page, where only the item with the same id counts
 * and without one the site is taken not to have it — another video must not stand in, or it would be recorded as this media's playback source.
 */
function pick(items, id) {
  return items.find((v) => v.id === id) ?? (items.length === 1 ? items[0] : null);
}

/** @type {NTV.Source} */
export const source = {
  /** Tests the connection: the category list parses and search by title is allowed; hands back the normalized URL. */
  async validate() {
    const api = base();
    await fetchApi(api, [["ac", "list"]]);
    try {
      await vodList(api, [["wd", SEARCH_PROBE], ["pg", "1"]]);
    } catch (e) {
      if (e.kind === "api") throw new Error(i18n.pick({ en: `The site does not search by title (${e.detail}), so it cannot be used to find videos`, zh: `资源站不支持按片名搜索（${e.detail}），无法用来找片` }));
      throw e;
    }
    return { api };
  },

  /** Searches by title: only the video information is handed out while raw play strings stay cached lazily for `detail`. */
  async search(keyword, page) {
    const api = base();
    const r = await vodList(api, [["wd", String(keyword)], ["pg", String(Math.max(1, page || 1))]]);
    for (const v of r.items) {
      if (v.rawLines) cache.set(detailKey(api, v.id), JSON.stringify(v), DETAIL_TTL);
      delete v.rawLines;
    }
    return { items: r.items, hasMore: r.page < r.pageCount };
  },

  /** A video detail (its lines and episodes); null when the site does not have it. */
  async detail(id) {
    const api = base();
    const sid = String(id);
    const cached = cache.get(detailKey(api, sid));
    if (cached) {
      const v = JSON.parse(cached);
      const lines = materializeLines(v.rawLines);
      if (lines.length > 0) {
        delete v.rawLines;
        v.lines = lines;
        return v;
      }
    }
    const r = await vodList(api, [["ids", sid]]);
    const picked = pick(r.items, sid);
    if (!picked) return null;
    const lines = materializeLines(picked.rawLines);
    delete picked.rawLines;
    picked.lines = lines;
    return picked;
  },
};
