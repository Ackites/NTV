// ==NTVExtension==
// @id           tmdb
// @name         TMDB
// @version      1
// @description  The Movie Database：全球电影与剧集资料，背景图干净、带片名 Logo。令牌在 themoviedb.org 的“设置 → API”中获取（API 读访问令牌）
// @hosts        api.themoviedb.org
// @env          TMDB_TOKEN API 读访问令牌
// ==/NTVExtension==

// Only Bearer token authentication is used (the v3 api_key query parameter is not supported).

const API = "https://api.themoviedb.org/3";
const IMAGE = "https://image.tmdb.org/t/p";
const KINDS = ["movie", "tv"];

const LISTS = [
  { id: "trending_day", title: "今日热门", group: "热门", path: "/trending/all/day" },
  { id: "movie_popular", title: "热门电影", group: "排行榜", path: "/movie/popular", kind: "movie" },
  { id: "tv_popular", title: "热门剧集", group: "排行榜", path: "/tv/popular", kind: "tv" },
  { id: "movie_now_playing", title: "正在上映", group: "排行榜", path: "/movie/now_playing", kind: "movie" },
  { id: "tv_on_the_air", title: "正在播出", group: "排行榜", path: "/tv/on_the_air", kind: "tv" },
  { id: "movie_top_rated", title: "高分电影", group: "排行榜", path: "/movie/top_rated", kind: "movie" },
  { id: "tv_top_rated", title: "高分剧集", group: "排行榜", path: "/tv/top_rated", kind: "tv" },
  { id: "genre_action", title: "动作", group: "分类", path: "/discover/movie?with_genres=28&sort_by=popularity.desc", kind: "movie" },
  { id: "genre_scifi", title: "科幻", group: "分类", path: "/discover/movie?with_genres=878&sort_by=popularity.desc", kind: "movie" },
  { id: "genre_comedy", title: "喜剧", group: "分类", path: "/discover/movie?with_genres=35&sort_by=popularity.desc", kind: "movie" },
  { id: "genre_horror", title: "恐怖", group: "分类", path: "/discover/movie?with_genres=27&sort_by=popularity.desc", kind: "movie" },
  { id: "genre_animation", title: "动画", group: "分类", path: "/discover/movie?with_genres=16&sort_by=popularity.desc", kind: "movie" },
  { id: "genre_documentary", title: "纪录片", group: "分类", path: "/discover/movie?with_genres=99&sort_by=popularity.desc", kind: "movie" },
];

/** The series genres TMDB itself has no Chinese name for. */
const GENRES = { 10765: "科幻奇幻", 10768: "战争政治" };

/** When a Simplified title is missing these regions' Chinese titles are tried in order (Singapore gives Simplified, Taiwan and Hong Kong Traditional). */
const TITLE_REGIONS = ["CN", "SG", "TW", "HK"];

/** Chinese names of common country and region codes; anything outside the table uses the English name the API gives. */
const COUNTRIES = {
  CN: "中国大陆", HK: "中国香港", TW: "中国台湾", US: "美国", GB: "英国", JP: "日本", KR: "韩国",
  FR: "法国", DE: "德国", IT: "意大利", ES: "西班牙", IN: "印度", TH: "泰国", CA: "加拿大",
  AU: "澳大利亚", RU: "俄罗斯", NZ: "新西兰", IE: "爱尔兰", SE: "瑞典", DK: "丹麦", BR: "巴西", MX: "墨西哥",
};

export function lists() {
  return LISTS.map(({ id, title, group }) => ({ id, title, group }));
}

export async function list(id, page) {
  const def = LISTS.find((l) => l.id === id);
  if (!def) throw new Error(`没有这个榜单：${id}`);
  const data = await get(`${def.path}${def.path.includes("?") ? "&" : "?"}page=${page}`);
  return pageOf(data, def.kind);
}

export async function search(keyword, page) {
  const data = await get(`/search/multi?query=${encodeURIComponent(keyword)}&page=${page}`);
  return pageOf(data);
}

export async function detail(id) {
  const [kind, tid] = String(id).split("/");
  if (!KINDS.includes(kind) || !/^\d+$/.test(tid || "")) return null;
  let d;
  try {
    d = await get(`/${kind}/${tid}?append_to_response=credits,images,translations&include_image_language=zh,en,null`);
  } catch (e) {
    if (String(e.message).includes("HTTP 404")) return null;
    throw e;
  }
  let overview = d.overview;
  if (!overview) {
    // No Chinese synopsis: fall back to English, whose failure does not affect the detail
    overview = await get(`/${kind}/${tid}`, "en-US").then((en) => en.overview, () => null);
  }
  const images = d.images || {};
  // Backdrops: textless ones (an empty language) come first
  const backdrops = (images.backdrops || [])
    .filter((b) => !b.iso_639_1)
    .slice(0, 12)
    .map((b) => image(b.file_path, "w1280"));
  const logos = images.logos || [];
  const logo = logos.find((l) => l.iso_639_1 === "zh") || logos.find((l) => l.iso_639_1 === "en");
  const credits = d.credits || {};
  const directors =
    kind === "movie"
      ? (credits.crew || []).filter((c) => c.job === "Director").map((c) => person(c, "导演"))
      : (d.created_by || []).map((c) => person(c, "主创"));
  const countries =
    kind === "movie" ? (d.production_countries || []).map((c) => COUNTRIES[c.iso_3166_1] || c.name) : (d.origin_country || []).map((c) => COUNTRIES[c] || c);
  const runtime = kind === "movie" ? d.runtime : (d.episode_run_time || [])[0];
  const base = media(d, kind);
  return {
    ...base,
    title: chineseTitle(d) || base.title,
    backdrop: backdrops[0] || base.backdrop,
    logo: logo ? image(logo.file_path, "w500") : null,
    overview: overview || null,
    genres: (d.genres || []).map((g) => GENRES[g.id] || g.name),
    countries,
    runtime: runtime ? `${runtime}分钟` : null,
    episodeCount: kind === "tv" ? d.number_of_episodes || null : null,
    directors,
    cast: (credits.cast || []).slice(0, 20).map((c) => person(c, c.character)),
    backdrops,
  };
}

/** Calls the API with the token and the language; an invalid token is reported clearly. */
async function get(path, language = "zh-CN") {
  const token = env.TMDB_TOKEN;
  if (!token) throw new Error("请先在“我的 → 资料来源 → TMDB”中填写读访问令牌");
  const url = `${API}${path}${path.includes("?") ? "&" : "?"}language=${language}`;
  try {
    return JSON.parse(await http.get(url, { Authorization: `Bearer ${token}`, Accept: "application/json" }));
  } catch (e) {
    if (String(e.message).includes("HTTP 401")) throw new Error("TMDB 读访问令牌无效，请在“我的 → 资料来源 → TMDB”中检查");
    throw e;
  }
}

/** A paged result; a mixed result keeps only movies and series. */
function pageOf(data, kind) {
  const items = (data.results || [])
    .map((r) => [r, kind || r.media_type])
    .filter(([, k]) => KINDS.includes(k))
    .map(([r, k]) => media(r, k));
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

/**
 * The Chinese title: when zh-CN has none the API falls back to the original (often English), so a Chinese title from another region is filled in.
 * The title is used to match resource sites, where Chinese is far more useful than the original. It is null when it is already Chinese or no translation is found.
 */
function chineseTitle(d) {
  const title = d.title || d.name || "";
  if (/[\u4e00-\u9fff]/.test(title)) return null;
  const zh = ((d.translations && d.translations.translations) || []).filter((t) => t.iso_639_1 === "zh");
  for (const region of TITLE_REGIONS) {
    const t = zh.find((x) => x.iso_3166_1 === region);
    const name = t && t.data && (t.data.title || t.data.name);
    if (name) return name;
  }
  return null;
}

function person(p, role) {
  return { name: p.name, role: role || null, avatar: image(p.profile_path, "w185") };
}

function image(path, size) {
  return path ? `${IMAGE}/${size}${path}` : null;
}
