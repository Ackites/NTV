// ==NTVPlugin==
// @id           douban
// @name         豆瓣
// @version      4
// @api          2
// @provides     catalog
// @description  豆瓣电影与剧集榜单、影视资料与搜索（m.douban.com 移动端接口）
// @hosts        m.douban.com
// @imageReferer https://m.douban.com/
// ==/NTVPlugin==

// The built-in media library plugin, and an example of how to write one. The contract (see docs_zh/plugins/catalog.md) lives in the exported catalog object:
// - lists()             → [{ id, title, layout?, icon? }]
// - list(id, page)      → { items: Media[], hasMore }
// - detail(id)          → MediaDetail | null
// - search(kw, page)    → { items: Media[], hasMore }
// Going online is only possible through the host's http.get(url, headers?), which returns the response text and throws an error with a Chinese reason on failure.

const API = "https://m.douban.com/rexxar/api/v2";
const HEADERS = { Referer: "https://m.douban.com/movie/" };
const PAGE_SIZE = 20;
/** An entry id is written "kind/douban id" and `detail` picks its API by it. */
const KINDS = ["movie", "tv"];

const LISTS = [
  { id: "movie_real_time_hotest", title: "实时热门电影", layout: "hero" },
  { id: "tv_real_time_hotest", title: "实时热门剧集" },
  { id: "movie_showing", title: "影院热映" },
  { id: "movie_hot_gaia", title: "豆瓣热门电影" },
  { id: "tv_hot", title: "近期热门剧集" },
  { id: "movie_weekly_best", title: "一周口碑电影榜" },
  { id: "tv_chinese_best_weekly", title: "华语口碑剧集榜" },
  { id: "tv_global_best_weekly", title: "全球口碑剧集榜" },
  { id: "movie_top250", title: "豆瓣电影 Top250" },
  { id: "tv_domestic", title: "国产剧", layout: "tiles", icon: "tv" },
  { id: "tv_american", title: "美剧", layout: "tiles", icon: "clapper" },
  { id: "tv_korean", title: "韩剧", layout: "tiles", icon: "heart" },
  { id: "tv_japanese", title: "日剧", layout: "tiles", icon: "sun" },
  { id: "tv_animation", title: "动画", layout: "tiles", icon: "sparkles" },
  { id: "show_hot", title: "综艺", layout: "tiles", icon: "mic" },
];

function lists() {
  return LISTS;
}

async function list(id, page) {
  const start = (page - 1) * PAGE_SIZE;
  const data = await get(`/subject_collection/${encodeURIComponent(id)}/items?start=${start}&count=${PAGE_SIZE}`);
  const items = (data.subject_collection_items || []).filter((s) => KINDS.includes(s.type)).map((s) => media(s, s.type));
  return { items, hasMore: start + PAGE_SIZE < (data.total || 0) };
}

async function search(keyword, page) {
  const start = (page - 1) * PAGE_SIZE;
  const data = await get(`/search/movie?q=${encodeURIComponent(keyword)}&start=${start}&count=${PAGE_SIZE}`);
  const items = (data.items || [])
    .filter((i) => i.layout === "subject" && KINDS.includes(i.target_type) && i.target)
    .map((i) => media(i.target, i.target_type));
  return { items, hasMore: start + PAGE_SIZE < (data.total || 0) };
}

async function detail(id) {
  const [kind, sid] = String(id).split("/");
  if (!KINDS.includes(kind) || !/^\d+$/.test(sid || "")) return null;
  const path = `/${kind}/${sid}`;
  let subject;
  try {
    subject = await get(path);
  } catch (e) {
    if (String(e.message).includes("HTTP 404")) return null;
    throw e;
  }
  // The cast and the stills are nice to have: a failure does not affect the detail
  const [credits, photos] = await Promise.all([
    get(`${path}/credits`).catch(() => null),
    get(`${path}/photos?start=0&count=30`).catch(() => null),
  ]);
  const people = (credits && credits.items) || [];
  const backdrops = ((photos && photos.photos) || [])
    .filter((p) => p.image && p.image.large && p.image.large.width > p.image.large.height)
    .map((p) => photo(p.image.large.url, "l"))
    .filter(Boolean);
  const base = media(subject, kind);
  return {
    ...base,
    backdrop: backdrops[0] || base.backdrop,
    subtitle: subject.card_subtitle || null,
    overview: subject.intro || null,
    genres: subject.genres || [],
    countries: subject.countries || [],
    runtime: (subject.durations || [])[0] || null,
    episodeCount: subject.episodes_count || null,
    directors: people.filter((p) => p.category === "导演").map(person),
    cast: people.filter((p) => p.category === "演员").slice(0, 20).map(person),
    backdrops,
  };
}

/** Related: Douban's "people who like this also like". A few entries have none (the API answers 404), which gives an empty list. */
async function related(id) {
  const [kind, sid] = String(id).split("/");
  if (!KINDS.includes(kind) || !/^\d+$/.test(sid || "")) return [];
  let data;
  try {
    data = await get(`/${kind}/${sid}/recommendations`);
  } catch (e) {
    if (String(e.message).includes("HTTP 404")) return [];
    throw e;
  }
  return (Array.isArray(data) ? data : []).filter((s) => KINDS.includes(s.type)).map((s) => media(s, s.type));
}

/** The entry fields shared by list items, search results and details. */
function media(s, kind) {
  const rating = s.rating && s.rating.count > 0 && s.rating.value > 0 ? s.rating.value : null;
  // The poster: most APIs put it in pic.large, some movie lists (in theaters, Douban popular) only have cover.url and search results have cover_url
  const pic = (s.pic && s.pic.large) || (s.cover && s.cover.url) || s.cover_url;
  return {
    id: `${kind}/${s.id}`,
    kind,
    title: s.title,
    originalTitle: s.original_title || null,
    // Some lists (Top250 for one) have no year, only a subtitle starting with it: "1994 / 美国 / …"
    year: s.year || ((/^(\d{4})\b/.exec(s.card_subtitle || "") || [])[1] || null),
    rating,
    poster: photo(pic, "m_ratio_poster"),
    backdrop: photo((s.photos || [])[0], "l"),
    subtitle: s.episodes_info || s.card_subtitle || null,
    overview: s.comment || s.description || null,
  };
}

function person(p) {
  const role = (p.simple_character || "").replace(/^饰\s*/, "");
  return { name: p.name, role: role && role !== p.category ? role : null, avatar: (p.avatar && p.avatar.large) || null };
}

/**
 * Turns a Douban image URL into a given size: m_ratio_poster (poster), l (large).
 * A search result's cover is a small signed image with scaling parameters (120 high), rewritten into the normal URL by image id.
 */
function photo(url, size) {
  if (!url) return null;
  const m = /^(https:\/\/img\d\.doubanio\.com)\/view\/photo\/[^/]+\/public\/(p\d+)\.\w+/.exec(url);
  if (m) return `${m[1]}/view/photo/${size}/public/${m[2]}.jpg`;
  const id = /\/public\/(p\d+)\./.exec(url);
  return id ? `https://img3.doubanio.com/view/photo/${size}/public/${id[1]}.jpg` : url;
}

async function get(path) {
  return JSON.parse(await http.get(API + path, HEADERS));
}

export const catalog = { lists, list, search, detail, related };
