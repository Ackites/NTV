// ==NTVPlugin==
// @id           tmdb
// @name         TMDB
// @version      8
// @api          2
// @provides     catalog
// @description  The Movie Database：全球电影与剧集资料，背景图干净、带片名 Logo。令牌在 themoviedb.org 的“设置 → API”中获取（API 读访问令牌）
// @description:en The Movie Database: movies and series worldwide, with clean backdrops and title logos. Get the token on themoviedb.org under Settings → API (the API read access token)
// @hosts        api.themoviedb.org
// @setting      TMDB_TOKEN secret API 读访问令牌
// @setting:en   TMDB_TOKEN API read access token
// ==/NTVPlugin==

// The built-in media library plugin. Details are in Simplified Chinese and the synopsis falls back to English when there is no Chinese. Images live on image.tmdb.org and need no Referer.
// Only Bearer token authentication is used (the v3 api_key query parameter is not supported).

const API = "https://api.themoviedb.org/3";
const IMAGE = "https://image.tmdb.org/t/p";
const KINDS = ["movie", "tv"];
const DIGITS = /^\d+$/;
const COLLECTION_RE = /^collection\/(\d+)$/;
const CJK_RE = /[\u4e00-\u9fff]/;

/**
 * A list: path is the API path and kind the entry type (for a mixed trending/all it comes from each result's own media_type).
 * layout is the home arrangement (the first hero being large still cards) and tiles are merged into one row of category tiles (icon being the icon).
 * @type {Array<{ id: string, title: { en: string, zh: string }, layout?: string, icon?: string, path: string, kind?: string }>}
 */
const LISTS = [
  { id: "trending_day", title: { en: "Trending today", zh: "今日热门" }, layout: "hero", path: "/trending/all/day" },
  { id: "movie_popular", title: { en: "Popular movies", zh: "热门电影" }, path: "/movie/popular", kind: "movie" },
  { id: "tv_popular", title: { en: "Popular series", zh: "热门剧集" }, path: "/tv/popular", kind: "tv" },
  { id: "movie_now_playing", title: { en: "Now playing", zh: "正在上映" }, path: "/movie/now_playing", kind: "movie" },
  { id: "tv_on_the_air", title: { en: "On the air", zh: "正在播出" }, path: "/tv/on_the_air", kind: "tv" },
  { id: "movie_top_rated", title: { en: "Top rated movies", zh: "高分电影" }, path: "/movie/top_rated", kind: "movie" },
  { id: "tv_top_rated", title: { en: "Top rated series", zh: "高分剧集" }, path: "/tv/top_rated", kind: "tv" },
  .../** @type {Array<[string, { en: string, zh: string }, number, string]>} */ ([
    ["action", { en: "Action", zh: "动作" }, 28, "bolt"],
    ["scifi", { en: "Science fiction", zh: "科幻" }, 878, "rocket"],
    ["comedy", { en: "Comedy", zh: "喜剧" }, 35, "smile"],
    ["horror", { en: "Horror", zh: "恐怖" }, 27, "ghost"],
    ["animation", { en: "Animation", zh: "动画" }, 16, "sparkles"],
    ["documentary", { en: "Documentary", zh: "纪录片" }, 99, "globe"],
  ]).map(([id, title, genre, icon]) => ({
    id: `genre_${id}`,
    title,
    layout: "tiles",
    icon,
    path: `/discover/movie?with_genres=${genre}&sort_by=popularity.desc`,
    kind: "movie",
  })),
];

/** O(1) lookup table for built-in list definitions. */
const LIST_BY_ID = new Map(LISTS.map((l) => [l.id, l]));

/** The series genres TMDB itself has no Chinese name for (in Chinese only; TMDB's English names are kept). */
const GENRES = { 10765: "科幻奇幻", 10768: "战争政治" };

/** When a Simplified title is missing these regions' Chinese titles are tried in order (Singapore gives Simplified, Taiwan and Hong Kong Traditional). */
const TITLE_REGIONS = ["CN", "SG", "TW", "HK"];

/** Chinese names of common country and region codes, used in Chinese; anything outside the table, and every country in English, uses the English name the API gives. */
const COUNTRIES = {
  CN: "中国大陆", HK: "中国香港", TW: "中国台湾", US: "美国", GB: "英国", JP: "日本", KR: "韩国",
  FR: "法国", DE: "德国", IT: "意大利", ES: "西班牙", IN: "印度", TH: "泰国", CA: "加拿大",
  AU: "澳大利亚", RU: "俄罗斯", NZ: "新西兰", IE: "爱尔兰", SE: "瑞典", DK: "丹麦", BR: "巴西", MX: "墨西哥",
};

/** The home page: the hero and each poster row take a row and the category tiles are merged into one category row placed after the hero. */
function home() {
  const rows = LISTS.filter((l) => l.layout !== "tiles").map(({ id, title, layout }) => ({ id, title: i18n.pick(title), layout: layout || "posters", list: id }));
  const tiles = LISTS.filter((l) => l.layout === "tiles").map(({ id, title, icon }) => ({ title: i18n.pick(title), icon, list: id }));
  return [rows[0], { id: "categories", title: i18n.pick({ en: "Categories", zh: "分类" }), layout: "tiles", items: tiles }, ...rows.slice(1)];
}

/** Whether the app shows Chinese, which is when the Chinese tables below apply. */
const chinese = () => i18n.language === "zh";

/** The language asked of the API: the one the app shows. */
const apiLanguage = () => (chinese() ? "zh-CN" : "en-US");

/** Chinese names of original languages, used in Chinese; anything outside the table, and every language in English, uses the English name the API gives. */
const LANGUAGES = {
  en: "英语", zh: "汉语", cn: "粤语", ja: "日语", ko: "韩语", fr: "法语", de: "德语", es: "西班牙语",
  it: "意大利语", ru: "俄语", hi: "印地语", th: "泰语", pt: "葡萄牙语", sv: "瑞典语", da: "丹麦语",
};

/** Chinese for the release and airing statuses (English shows TMDB's own). */
const STATUS = {
  Released: "已上映", "In Production": "制作中", "Post Production": "后期制作", Planned: "筹备中",
  Rumored: "传闻", Canceled: "已取消", Ended: "已完结", "Returning Series": "连载中", Pilot: "试播",
};

/** A dollar amount: in hundreds of millions or ten thousands of dollars in Chinese, in millions in English. */
function dollars(amount) {
  if (!amount) return null;
  if (!chinese()) return amount >= 1e6 ? `$${(amount / 1e6).toFixed(1)} million` : `$${amount}`;
  return amount >= 1e8 ? `${(amount / 1e8).toFixed(2)} 亿美元` : `${Math.round(amount / 1e4)} 万美元`;
}

/** The detail page's "facts": for a movie the release date, status, original language, production companies, budget and revenue; for a series the first airing, status, season count and network. */
function facts(d, kind) {
  const spoken = ((d.spoken_languages || []).find((l) => l.iso_639_1 === d.original_language) || {}).english_name;
  const language = d.original_language ? (chinese() && LANGUAGES[d.original_language]) || spoken || d.original_language : null;
  const status = (chinese() && STATUS[d.status]) || d.status;
  const names = (list) => (list || []).slice(0, 3).map((c) => c.name).join(" / ");
  const label = (en, zh) => i18n.pick({ en, zh });
  const rows =
    kind === "movie"
      ? [
          [label("Release date", "上映日期"), d.release_date],
          [label("Status", "状态"), status],
          [label("Original language", "原始语言"), language],
          [label("Production companies", "出品公司"), names(d.production_companies)],
          [label("Budget", "预算"), dollars(d.budget)],
          [label("Box office", "票房"), dollars(d.revenue)],
        ]
      : [
          [label("First aired", "首播"), d.first_air_date],
          [label("Status", "状态"), status],
          [label("Original language", "原始语言"), language],
          [label("Seasons", "季数"), d.number_of_seasons ? label(String(d.number_of_seasons), `${d.number_of_seasons} 季`) : null],
          [label("Networks", "电视网"), names(d.networks)],
        ];
  return rows.filter(([, value]) => value).map(([label, value]) => ({ label, value: String(value) }));
}

/** Testing the connection when the token is saved: fetching today's trending once. */
export async function validate() {
  await get("/trending/all/day?page=1");
}

async function list(id, page) {
  // Collection works (a detail page section): collection/<id>, all at once
  const collection = COLLECTION_RE.exec(String(id));
  if (collection) {
    if (page > 1) return { items: [], hasMore: false };
    const data = await get(`/collection/${collection[1]}`);
    const parts = (data.parts || []).sort((a, b) => (a.release_date || "9999").localeCompare(b.release_date || "9999"));
    return { items: parts.map((r) => media(r, "movie")), hasMore: false };
  }
  const def = LIST_BY_ID.get(id);
  if (!def) throw new Error(i18n.pick({ en: `No such list: ${id}`, zh: `没有这个榜单：${id}` }));
  const data = await get(`${def.path}${def.path.includes("?") ? "&" : "?"}page=${page}`);
  return pageOf(data, def.kind);
}

async function search(keyword, page) {
  const data = await get(`/search/multi?query=${encodeURIComponent(keyword)}&page=${page}`);
  return pageOf(data);
}

async function detail(id) {
  const [kind, tid] = String(id).split("/");
  if (!KINDS.includes(kind) || !DIGITS.test(tid || "")) return null;
  let d;
  try {
    d = await get(`/${kind}/${tid}?append_to_response=credits,images,translations,external_ids&include_image_language=zh,en,null`);
  } catch (e) {
    if (e?.code === "HTTP" && e.status === 404) return null;
    throw e;
  }
  let overview = d.overview;
  if (!overview && chinese()) {
    // No Chinese synopsis: fall back to English, whose failure does not affect the detail
    overview = await get(`/${kind}/${tid}`, "en-US").then((en) => en.overview, () => null);
  }
  const images = d.images || {};
  // Backdrops: textless ones (an empty language) come first
  const backdrops = [];
  for (const b of images.backdrops || []) {
    if (!b.iso_639_1) {
      backdrops.push(image(b.file_path, "w1280"));
      if (backdrops.length >= 12) break;
    }
  }
  const logos = images.logos || [];
  // The title logo in the language shown, else in the other one
  const [first, second] = chinese() ? ["zh", "en"] : ["en", "zh"];
  /** @type {any} */
  let firstLogo = null;
  /** @type {any} */
  let secondLogo = null;
  for (const l of logos) {
    if (l.iso_639_1 === first) {
      firstLogo = l;
      break;
    }
    if (!secondLogo && l.iso_639_1 === second) secondLogo = l;
  }
  const logo = firstLogo || secondLogo;
  const credits = d.credits || {};
  const directors =
    kind === "movie"
      ? (credits.crew || []).filter((c) => c.job === "Director").map((c) => person(c, i18n.pick({ en: "Director", zh: "导演" })))
      : (d.created_by || []).map((c) => person(c, i18n.pick({ en: "Creator", zh: "主创" })));
  const countries =
    kind === "movie"
      ? (d.production_countries || []).map((c) => (chinese() && COUNTRIES[c.iso_3166_1]) || c.name)
      : (d.origin_country || []).map((c) => (chinese() && COUNTRIES[c]) || ((d.production_countries || []).find((p) => p.iso_3166_1 === c) || {}).name || c);
  const runtime = kind === "movie" ? d.runtime : (d.episode_run_time || [])[0];
  const base = media(d, kind);
  // Single pass over translations for both the fallback Simplified title and regional Chinese aliases.
  const zhTitles = chineseTitles(d);
  const title = (chinese() && !CJK_RE.test(base.title || "") && zhTitles[0]) || base.title;
  const imdb = d.imdb_id || (d.external_ids && d.external_ids.imdb_id);
  return {
    ...base,
    title,
    // Chinese titles (every region's, in English too, since resource sites title in Chinese) and the external ids are used to match playback sources;
    // the original title is the media's originalTitle
    aliases: zhTitles.filter((t) => t !== title),
    ids: { tmdb: String(d.id), ...(imdb ? { imdb } : {}) },
    // The seasons of a series: the detail page picks one and matches playback sources per season (a resource site has one work per season); the host does not list season 0 (specials)
    seasons:
      kind === "tv"
        ? (d.seasons || []).map((s) => ({
            number: s.season_number,
            title: s.name || null,
            year: (s.air_date || "").slice(0, 4) || null,
            episodeCount: s.episode_count || null,
            poster: image(s.poster_path, "w500"),
          }))
        : [],
    backdrop: backdrops[0] || base.backdrop,
    logo: logo ? image(logo.file_path, "w500") : null,
    overview: overview || null,
    genres: (d.genres || []).map((g) => (chinese() && GENRES[g.id]) || g.name),
    countries,
    runtime: runtime ? i18n.pick({ en: `${runtime} min`, zh: `${runtime}分钟` }) : null,
    episodeCount: kind === "tv" ? d.number_of_episodes || null : null,
    directors,
    cast: (credits.cast || []).slice(0, 20).map((c) => person(c, c.character)),
    backdrops,
    // The detail body: synopsis, cast, collection works (for a movie in a collection), facts, stills and related
    sections: [
      { id: "overview" },
      { id: "people" },
      d.belongs_to_collection
        ? { id: "collection", title: i18n.pick({ en: "Collection", zh: "系列作品" }), layout: "posters", list: `collection/${d.belongs_to_collection.id}` }
        : null,
      { id: "facts", title: i18n.pick({ en: "Details", zh: "资料" }), layout: "facts", items: facts(d, kind) },
      { id: "stills" },
      { id: "related" },
    ].filter(Boolean),
  };
}

/** Related: TMDB's recommendations, falling back to "similar" when there are none. */
async function related(id) {
  const [kind, tid] = String(id).split("/");
  if (!KINDS.includes(kind) || !DIGITS.test(tid || "")) return [];
  const recommended = pageOf(await get(`/${kind}/${tid}/recommendations?page=1`), kind).items;
  if (recommended.length > 0) return recommended;
  return pageOf(await get(`/${kind}/${tid}/similar?page=1`), kind).items;
}

/** Calls the API with the token and the language (the one the app shows unless given); an invalid token is reported clearly. */
async function get(path, language = apiLanguage()) {
  const token = config.TMDB_TOKEN;
  if (!token) {
    throw new Error(i18n.pick({ en: "Fill in the read access token under Mine → Plugins → TMDB first", zh: "请先在“我的 → 插件 → TMDB”中填写读访问令牌" }));
  }
  const url = `${API}${path}${path.includes("?") ? "&" : "?"}language=${language}`;
  try {
    return JSON.parse(await http.get(url, { Authorization: `Bearer ${token}`, Accept: "application/json" }));
  } catch (e) {
    if (e?.code === "HTTP" && e.status === 401) {
      throw new Error(i18n.pick({ en: "The TMDB read access token is invalid: check it under Mine → Plugins → TMDB", zh: "TMDB 读访问令牌无效，请在“我的 → 插件 → TMDB”中检查" }));
    }
    throw e;
  }
}

/** A paged result; a mixed result keeps only movies and series. */
function pageOf(data, kind) {
  const items = [];
  for (const r of data.results || []) {
    const k = kind || r.media_type;
    if (k === "movie" || k === "tv") items.push(media(r, k));
  }
  return { items, hasMore: (data.page || 0) < Math.min(data.total_pages || 0, 500) };
}

/** The entry fields shared by lists, search and details. */
function media(r, kind) {
  const date = r.release_date || r.first_air_date || "";
  return {
    id: `${kind}/${r.id}`,
    kind,
    title: r.title || r.name,
    originalTitle: r.original_title || r.original_name || null,
    year: date.slice(0, 4) || null,
    // Hidden when too few people voted
    rating: r.vote_count >= 10 && r.vote_average > 0 ? Math.round(r.vote_average * 10) / 10 : null,
    poster: image(r.poster_path, "w500"),
    backdrop: image(r.backdrop_path, "w1280"),
    overview: r.overview || null,
  };
}

/** The Chinese titles of each region (Simplified, Singapore, Taiwan and Hong Kong, in order), deduplicated in a single pass. */
function chineseTitles(d) {
  const list = d.translations && d.translations.translations;
  if (!Array.isArray(list) || list.length === 0) return [];
  /** @type {(string | undefined)[]} */
  const byRegion = [undefined, undefined, undefined, undefined];
  let seen = 0;
  for (const t of list) {
    if (t.iso_639_1 !== "zh") continue;
    const idx = TITLE_REGIONS.indexOf(t.iso_3166_1);
    if (idx >= 0 && !(seen & (1 << idx))) {
      seen |= 1 << idx;
      const name = t.data && (t.data.title || t.data.name);
      if (name) byRegion[idx] = name;
      if (seen === 0b1111) break;
    }
  }
  /** @type {string[]} */
  const out = [];
  for (const name of byRegion) {
    if (name && !out.includes(name)) out.push(name);
  }
  return out;
}

function person(p, role) {
  return { name: p.name, role: role || null, avatar: image(p.profile_path, "w185") };
}

function image(path, size) {
  return path ? `${IMAGE}/${size}${path}` : null;
}

/** @type {NTV.Catalog} */
export const catalog = { home, list, search, detail, related };
