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

// Built-in TMDB catalog plugin: fetches metadata in the active UI language (`zh-CN` falls back to
// English overview when missing and keeps regional Chinese aliases for playback source matching).
// Images live on `image.tmdb.org` (no Referer needed); authenticates strictly via Bearer token.

const API = "https://api.themoviedb.org/3";
const IMAGE = "https://image.tmdb.org/t/p";
const KINDS = ["movie", "tv"];
const DIGITS = /^\d+$/;
const COLLECTION_RE = /^collection\/(\d+)$/;
const CJK_RE = /[\u4e00-\u9fff]/;

/** @type {Array<{ id: string, title: { en: string, zh: string }, layout?: string, icon?: string, path: string, kind?: string }>} */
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

const LIST_BY_ID = new Map(LISTS.map((l) => [l.id, l]));
const GENRES = { 10765: "科幻奇幻", 10768: "战争政治" };
const TITLE_REGIONS = ["CN", "SG", "TW", "HK"];
const COUNTRIES = {
  CN: "中国大陆", HK: "中国香港", TW: "中国台湾", US: "美国", GB: "英国", JP: "日本", KR: "韩国",
  FR: "法国", DE: "德国", IT: "意大利", ES: "西班牙", IN: "印度", TH: "泰国", CA: "加拿大",
  AU: "澳大利亚", RU: "俄罗斯", NZ: "新西兰", IE: "爱尔兰", SE: "瑞典", DK: "丹麦", BR: "巴西", MX: "墨西哥",
};
const LANGUAGES = {
  en: "英语", zh: "汉语", cn: "粤语", ja: "日语", ko: "韩语", fr: "法语", de: "德语", es: "西班牙语",
  it: "意大利语", ru: "俄语", hi: "印地语", th: "泰语", pt: "葡萄牙语", sv: "瑞典语", da: "丹麦语",
};
const STATUS = {
  Released: "已上映", "In Production": "制作中", "Post Production": "后期制作", Planned: "筹备中",
  Rumored: "传闻", Canceled: "已取消", Ended: "已完结", "Returning Series": "连载中", Pilot: "试播",
};

const chinese = () => i18n.language === "zh";
const apiLanguage = () => (chinese() ? "zh-CN" : "en-US");
const image = (path, size) => (path ? `${IMAGE}/${size}${path}` : null);
const person = (p, role) => ({ name: p.name, role: role || null, avatar: image(p.profile_path, "w185") });

function home() {
  const rows = LISTS.filter((l) => l.layout !== "tiles").map(({ id, title, layout }) => ({
    id, title: i18n.pick(title), layout: layout || "posters", list: id,
  }));
  const tiles = LISTS.filter((l) => l.layout === "tiles").map(({ id, title, icon }) => ({
    title: i18n.pick(title), icon, list: id,
  }));
  return [rows[0], { id: "categories", title: i18n.pick({ en: "Categories", zh: "分类" }), layout: "tiles", items: tiles }, ...rows.slice(1)];
}

function dollars(amount) {
  if (!amount) return null;
  if (!chinese()) return amount >= 1e6 ? `$${(amount / 1e6).toFixed(1)} million` : `$${amount}`;
  return amount >= 1e8 ? `${(amount / 1e8).toFixed(2)} 亿美元` : `${Math.round(amount / 1e4)} 万美元`;
}

function facts(d, kind) {
  const spoken = (d.spoken_languages || []).find((l) => l.iso_639_1 === d.original_language)?.english_name;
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

export async function validate() {
  await get("/trending/all/day?page=1");
}

async function list(id, page) {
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
  return pageOf(await get(`/search/multi?query=${encodeURIComponent(keyword)}&page=${page}`));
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
  // Fall back to English overview when Chinese is empty; failures do not break the detail page.
  let overview = d.overview;
  if (!overview && chinese()) {
    overview = await get(`/${kind}/${tid}`, "en-US").then((en) => en.overview, () => null);
  }
  const images = d.images || {};
  // Prefer textless backdrops (`iso_639_1 == null`) for clean detail headers.
  const backdrops = (images.backdrops || [])
    .filter((b) => !b.iso_639_1)
    .slice(0, 12)
    .map((b) => image(b.file_path, "w1280"));
  const logos = images.logos || [];
  const [first, second] = chinese() ? ["zh", "en"] : ["en", "zh"];
  const logo = logos.find((l) => l.iso_639_1 === first) || logos.find((l) => l.iso_639_1 === second);
  const credits = d.credits || {};
  const directors =
    kind === "movie"
      ? (credits.crew || []).filter((c) => c.job === "Director").map((c) => person(c, i18n.pick({ en: "Director", zh: "导演" })))
      : (d.created_by || []).map((c) => person(c, i18n.pick({ en: "Creator", zh: "主创" })));
  const prodCountries = d.production_countries || [];
  const countries =
    kind === "movie"
      ? prodCountries.map((c) => (chinese() && COUNTRIES[c.iso_3166_1]) || c.name)
      : (d.origin_country || []).map((code) => {
          const fallback = prodCountries.find((p) => p.iso_3166_1 === code)?.name;
          return (chinese() && COUNTRIES[code]) || fallback || code;
        });
  const runtime = kind === "movie" ? d.runtime : (d.episode_run_time || [])[0];
  const base = media(d, kind);
  // Keep regional Chinese titles (CN/SG/TW/HK) even in English UI so Chinese playback sources match.
  const zhTitles = chineseTitles(d);
  const title = (chinese() && !CJK_RE.test(base.title || "") && zhTitles[0]) || base.title;
  const imdb = d.imdb_id || d.external_ids?.imdb_id;
  return {
    ...base,
    title,
    aliases: zhTitles.filter((t) => t !== title),
    ids: { tmdb: String(d.id), ...(imdb ? { imdb } : {}) },
    // Seasons let the detail page match playback sources per season (host strips season 0 specials).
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

/** Recommendations with fallback to `similar` when TMDB has no recommendations. */
async function related(id) {
  const [kind, tid] = String(id).split("/");
  if (!KINDS.includes(kind) || !DIGITS.test(tid || "")) return [];
  const recommended = pageOf(await get(`/${kind}/${tid}/recommendations?page=1`), kind).items;
  return recommended.length > 0 ? recommended : pageOf(await get(`/${kind}/${tid}/similar?page=1`), kind).items;
}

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

function pageOf(data, kind) {
  const items = (data.results || [])
    .map((r) => [r, kind || r.media_type])
    .filter(([, k]) => k === "movie" || k === "tv")
    .map(([r, k]) => media(r, k));
  return { items, hasMore: (data.page || 0) < Math.min(data.total_pages || 0, 500) };
}

function media(r, kind) {
  const date = r.release_date || r.first_air_date || "";
  return {
    id: `${kind}/${r.id}`,
    kind,
    title: r.title || r.name,
    originalTitle: r.original_title || r.original_name || null,
    year: date.slice(0, 4) || null,
    // Hide scores with too few votes to avoid noisy ratings.
    rating: r.vote_count >= 10 && r.vote_average > 0 ? Math.round(r.vote_average * 10) / 10 : null,
    poster: image(r.poster_path, "w500"),
    backdrop: image(r.backdrop_path, "w1280"),
    overview: r.overview || null,
  };
}

function chineseTitles(d) {
  const list = d.translations?.translations;
  if (!Array.isArray(list)) return [];
  const names = TITLE_REGIONS.map((region) => {
    const hit = list.find((t) => t.iso_639_1 === "zh" && t.iso_3166_1 === region);
    return hit?.data?.title || hit?.data?.name;
  }).filter(Boolean);
  return [...new Set(names)];
}

/** @type {NTV.Catalog} */
export const catalog = { home, list, search, detail, related };
