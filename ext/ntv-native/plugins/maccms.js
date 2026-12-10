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

// Built-in MacCMS / Apple CMS playback source (`@hosts *` because users enter each site's API URL).
// Host `http` handles GBK decoding and `util.parseJson` preserves 18-digit snowflake IDs.
// Compatibility across V10 / V8 / Ocean xmlsea / MaxCMS / Feifei resource sites:
// - Format (JSON vs XML) is detected from response body because `/at/xml` URLs still return JSON on some sites.
// - Tries V10 `ac=detail` first and falls back once to V8 `ac=videolist` on HTTP/format errors
//   (never retrying network errors, timeouts, or explicit API errors), caching V8 sites for `V8_TTL`.
// - `validate()` tests both `ac=list` and a `SEARCH_PROBE` search so sites that forbid search are rejected up front.
// - Play strings: lines separated by `$$$`, episodes by `#`, `name$url` (or Ocean `name$url$line`).

/** Common single-character keyword used by `validate()` to confirm the site allows title search. */
const SEARCH_PROBE = "爱";
const LINE_SEPARATOR = "$$$";
/** Search results (`ac=detail`) already carry play strings; cache lazily so `detail()` skips a round trip. */
const DETAIL_TTL = 600;
/** Remember V8/MaxCMS sites requiring `ac=videolist` to avoid a wasted `ac=detail` round trip per call. */
const V8_TTL = 3600;
const INT_RE = /^-?\d+$/;
const DOUBAN_ID_RE = /^[1-9]\d*$/;
const ALIAS_SEPARATOR = /\s*[/,，|]\s*|\s{2,}/;
const PEOPLE_SEPARATOR = /\s*[/,，、|]\s*/;
const UNKNOWN_PERSON = /^(未知|内详|不详|暂无|无)$/;

const detailKey = (api, id) => `detail ${api} ${id}`;
const v8Key = (api) => `v8 ${api}`;

// ---------- Endpoint URL ----------

/**
 * Normalizes an API endpoint: strips query/fragment and `/at/<format>/` (format is auto-detected
 * from body), preserves `/from/<line>/` when the user pins a line, and ensures scheme + trailing `/`.
 */
function normalizeEndpoint(input) {
  let rest = String(input ?? "").trim().split(/[?#]/)[0];
  if (!rest) throw new Error(i18n.pick({ en: "The API address is empty", zh: "接口地址为空" }));
  let scheme = "http";
  const sep = rest.indexOf("://");
  if (sep >= 0) {
    scheme = rest.slice(0, sep).toLowerCase();
    rest = rest.slice(sep + 3);
  }
  if (scheme !== "http" && scheme !== "https") {
    throw new Error(i18n.pick({ en: "The API address must start with http:// or https://", zh: "接口地址必须以 http:// 或 https:// 开头" }));
  }
  const slash = rest.indexOf("/");
  const host = slash >= 0 ? rest.slice(0, slash) : rest;
  const path = slash >= 0 ? rest.slice(slash + 1) : "";
  if (!host || /\s/.test(host)) {
    throw new Error(i18n.pick({ en: "The API address has no host", zh: "接口地址缺少域名" }));
  }
  const segments = path.split("/").filter(Boolean);
  const at = segments.findIndex((s) => s.toLowerCase() === "at");
  if (at >= 0 && at + 1 < segments.length) segments.splice(at, 2);
  return `${scheme}://${host}/${segments.map((s) => `${s}/`).join("")}`;
}

function endpointUrl(base, params) {
  const encode = (s) => encodeURIComponent(s).replace(/%20/g, "+");
  return `${base}?${params.map(([k, v]) => `${encode(k)}=${encode(v)}`).join("&")}`;
}

// ---------- Response parsing ----------

function failure(kind, message, detail) {
  return Object.assign(new Error(message), { kind, detail });
}

const unsupported = (e) => e.kind === "status" || e.kind === "unrecognized" || e.kind === "malformed";

function head(body) {
  const chars = Array.from(body.slice(0, 80));
  return chars.length > 40 ? `${chars.slice(0, 40).join("")}…` : body;
}

/** Detects JSON vs XML from body content; rejects HTML error/firewall pages as non-API responses. */
function parse(rawText) {
  const body = rawText.replace(/^\uFEFF/, "").trimStart();
  const unrecognized = () =>
    failure("unrecognized", i18n.pick({ en: `Not an Apple CMS API response: ${head(body)}`, zh: `不是苹果 CMS 接口的响应：${head(body)}` }));
  if (body.startsWith("{")) return parseJsonResponse(body);
  if (body.startsWith("<")) {
    const start = body.slice(0, 64).toLowerCase();
    if (start.startsWith("<!doctype html") || start.startsWith("<html")) throw unrecognized();
    return parseXmlResponse(body, unrecognized);
  }
  throw unrecognized();
}

function text(value) {
  if (typeof value === "number") return String(value);
  return typeof value === "string" ? value.trim() || null : null;
}

function integer(value) {
  if (typeof value === "number") return Number.isInteger(value) ? value : null;
  const s = text(value);
  return s !== null && INT_RE.test(s) ? Number(s) : null;
}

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
  const items = (Array.isArray(root.list) ? root.list : []).map(jsonVod).filter(Boolean);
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
    rawLines: urls ? { from: text(v.vod_play_from), urls } : null,
  });
}

const XML_FIELDS = Object.assign(Object.create(null), {
  id: "id",
  name: "title",
  pic: "poster",
  note: "remarks",
  year: "year",
  type: "category",
  actor: "actors",
  director: "directors",
});

function parseXmlResponse(body, unrecognized) {
  let root;
  try {
    root = util.parseXml(body);
  } catch (e) {
    throw failure("malformed", i18n.pick({ en: `Malformed response: ${e.message}`, zh: `响应格式错误：${e.message}` }));
  }
  if (root.tag !== "rss") throw unrecognized();
  const list = root.children.find((n) => n.tag === "list");
  const attr = (name) => integer(list?.attrs?.[name]);
  const items = (list?.children ?? []).filter((n) => n.tag === "video").map(xmlVideo).filter(Boolean);
  return { page: attr("page") ?? 1, pageCount: attr("pagecount") ?? 1, items };
}

function xmlVideo(node) {
  const fields = {
    id: null, title: null, poster: null, remarks: null, year: null, category: null,
    aliases: null, doubanId: null, actors: null, directors: null,
  };
  /** @type {[string, string][] | null} */
  let dds = null;
  for (const c of node.children) {
    const key = Object.hasOwn(XML_FIELDS, c.tag) ? XML_FIELDS[c.tag] : null;
    if (key) {
      if (fields[key] === null) fields[key] = text(c.text);
    } else if (c.tag === "dl" && dds === null) {
      dds = c.children.filter((dd) => dd.tag === "dd").map((dd) => [dd.attrs?.flag ?? "", dd.text ?? ""]);
    }
  }
  return vod({ ...fields, rawLines: dds?.length ? { dds } : null });
}

function splitNames(raw, sep) {
  return raw ? raw.split(sep).map((s) => s.trim()).filter(Boolean) : [];
}

function kindOf(category) {
  const c = category || "";
  if (/解说|预告|花絮|片花|资讯/.test(c)) return "extra";
  if (/动漫|动画|纪录|记录/.test(c)) return null;
  if (/片$|电影/.test(c)) return "movie";
  if (/剧$|剧集|综艺|晚会|真人秀/.test(c)) return "tv";
  return null;
}

function vod({ id, title, poster, remarks, year, category, aliases, doubanId, actors, directors, rawLines }) {
  if (!id || !title) return null;
  const people = [directors, actors]
    .flatMap((raw) => splitNames(raw, PEOPLE_SEPARATOR))
    .filter((n) => !UNKNOWN_PERSON.test(n));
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

// ---------- Play strings ----------

const looksLikeUrl = (s) => s.includes("://") || s.trimStart().startsWith("//");

function splitEpisode(item) {
  const segments = item.split("$");
  if (segments.length === 1) return ["", segments[0].trim()];
  let at = -1;
  for (let i = 0; i < segments.length; i++) {
    if (looksLikeUrl(segments[i])) at = i;
  }
  if (at >= 0) return [segments.slice(0, at).join("$").trim(), segments[at].trim()];
  const cut = item.lastIndexOf("$");
  return [item.slice(0, cut).trim(), item.slice(cut + 1).trim()];
}

function line(name, raw, index) {
  const episodes = [];
  for (const entry of raw.split("#")) {
    const trimmed = entry.trim();
    if (!trimmed) continue;
    const [label, url] = splitEpisode(trimmed);
    if (!url) continue;
    episodes.push({ name: label, url: url.startsWith("//") ? `https:${url}` : url });
  }
  if (episodes.length === 0) return null;
  return { name: name.trim() || i18n.pick({ en: `Line ${index + 1}`, zh: `线路${index + 1}` }), episodes };
}

function materializeLines(rawLines) {
  if (!rawLines) return [];
  if (rawLines.urls !== undefined) {
    const names = rawLines.from ? rawLines.from.split(LINE_SEPARATOR) : [];
    return rawLines.urls.split(LINE_SEPARATOR).map((u, i) => line(names[i] ?? "", u, i)).filter(Boolean);
  }
  if (rawLines.dds) {
    return rawLines.dds.map(([name, raw], i) => line(name, raw, i)).filter(Boolean);
  }
  return [];
}

// ---------- Requests ----------

async function fetchApi(base, params) {
  const r = await http.request({ url: endpointUrl(base, params) });
  if (r.status < 200 || r.status >= 300) {
    throw failure("status", i18n.pick({ en: `The server returned HTTP ${r.status}`, zh: `服务器返回 HTTP ${r.status}` }));
  }
  return parse(r.body);
}

async function vodList(base, params) {
  const key = v8Key(base);
  const cachedV8 = Boolean(cache.get(key));
  const [primary, fallback] = cachedV8 ? ["videolist", "detail"] : ["detail", "videolist"];
  try {
    return await fetchApi(base, [["ac", primary], ...params]);
  } catch (e) {
    if (!unsupported(e)) throw e;
    try {
      const res = await fetchApi(base, [["ac", fallback], ...params]);
      if (cachedV8) cache.remove(key);
      else cache.set(key, "1", V8_TTL);
      return res;
    } catch (retry) {
      if (!cachedV8) {
        console.info(`ac=detail failed (${e.message}), ac=videolist failed too (${retry.message}): ${base}`);
      }
      throw retry;
    }
  }
}

function base() {
  if (!config.api) throw new Error(i18n.pick({ en: "Fill in the API address", zh: "请填写接口地址" }));
  return normalizeEndpoint(config.api);
}

/**
 * Picks the requested video from a detail response: prefers exact `id` match, accepts a single-item
 * response (for slightly different id formatting), and refuses multi-item fallback pages so another
 * video is never silently substituted and saved as this media's playback source.
 */
function pick(items, id) {
  return items.find((v) => v.id === id) ?? (items.length === 1 ? items[0] : null);
}

function withLines(v) {
  const lines = materializeLines(v.rawLines);
  delete v.rawLines;
  v.lines = lines;
  return v;
}

/** @type {NTV.Source} */
export const source = {
  /** Validates that `ac=list` parses and keyword search (`SEARCH_PROBE`) is permitted by the site. */
  async validate() {
    const api = base();
    await fetchApi(api, [["ac", "list"]]);
    try {
      await vodList(api, [["wd", SEARCH_PROBE], ["pg", "1"]]);
    } catch (e) {
      if (e.kind === "api") {
        throw new Error(i18n.pick({
          en: `The site does not search by title (${e.detail}), so it cannot be used to find videos`,
          zh: `资源站不支持按片名搜索（${e.detail}），无法用来找片`,
        }));
      }
      throw e;
    }
    return { api };
  },

  async search(keyword, page) {
    const api = base();
    const r = await vodList(api, [["wd", String(keyword)], ["pg", String(Math.max(1, page || 1))]]);
    for (const v of r.items) {
      if (v.rawLines) cache.set(detailKey(api, v.id), JSON.stringify(v), DETAIL_TTL);
      delete v.rawLines;
    }
    return { items: r.items, hasMore: r.page < r.pageCount };
  },

  async detail(id) {
    const api = base();
    const sid = String(id);
    const cached = cache.get(detailKey(api, sid));
    if (cached) {
      const v = withLines(JSON.parse(cached));
      if (v.lines.length > 0) return v;
    }
    const r = await vodList(api, [["ids", sid]]);
    const picked = pick(r.items, sid);
    return picked ? withLines(picked) : null;
  },
};
