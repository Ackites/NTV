// ==NTVPlugin==
// @id           douban
// @name         豆瓣
// @name:en      Douban
// @version      8
// @api          2
// @provides     catalog
// @description  豆瓣电影与剧集榜单、影视资料与搜索（m.douban.com 移动端接口）
// @description:en Douban's movie and series rankings, details and search (the m.douban.com mobile API)
// @hosts        m.douban.com
// @imageReferer https://m.douban.com/
// ==/NTVPlugin==

// Built-in Douban catalog plugin (m.douban.com mobile API) and reference example of `NTV.Catalog`.
// Entry IDs use `"kind/douban_id"` so `detail()` and `related()` dispatch to the right endpoint.

const API = "https://m.douban.com/rexxar/api/v2";
const HEADERS = { Referer: "https://m.douban.com/movie/" };
const PAGE_SIZE = 20;
const KINDS = ["movie", "tv"];
const DIGITS = /^\d+$/;
const YEAR_PREFIX = /^(\d{4})\b/;
const ROLE_PREFIX = /^饰\s*/;
const PHOTO_FULL = /^(https:\/\/img\d\.doubanio\.com)\/view\/photo\/[^/]+\/public\/(p\d+)\.\w+/;
const PHOTO_ID = /\/public\/(p\d+)\./;
const REGION_MARK = /\s*[(（](港|台|中国香港|中国台湾|大陆|中国大陆|新加坡|马来西亚|港台)[)）]$/;

/** @type {[string, { en: string, zh: string }][]} */
const ROWS = [
  ["movie_real_time_hotest", { en: "Trending movies", zh: "实时热门电影" }],
  ["tv_real_time_hotest", { en: "Trending series", zh: "实时热门剧集" }],
  ["movie_showing", { en: "In theaters", zh: "影院热映" }],
  ["movie_hot_gaia", { en: "Popular on Douban", zh: "豆瓣热门电影" }],
  ["tv_hot", { en: "Popular series", zh: "近期热门剧集" }],
  ["movie_weekly_best", { en: "Top movies this week", zh: "一周口碑电影榜" }],
  ["tv_chinese_best_weekly", { en: "Top Chinese series this week", zh: "华语口碑剧集榜" }],
  ["tv_global_best_weekly", { en: "Top series worldwide this week", zh: "全球口碑剧集榜" }],
  ["movie_top250", { en: "Douban Top 250", zh: "豆瓣电影 Top250" }],
];

const CATEGORIES = [
  { list: "tv_domestic", title: { en: "Chinese series", zh: "国产剧" }, icon: "tv" },
  { list: "tv_american", title: { en: "US series", zh: "美剧" }, icon: "clapper" },
  { list: "tv_korean", title: { en: "Korean series", zh: "韩剧" }, icon: "heart" },
  { list: "tv_japanese", title: { en: "Japanese series", zh: "日剧" }, icon: "sun" },
  { list: "tv_animation", title: { en: "Animation", zh: "动画" }, icon: "sparkles" },
  { list: "show_hot", title: { en: "Variety shows", zh: "综艺" }, icon: "mic" },
];

function home() {
  const [[heroId, heroTitle], ...rest] = ROWS;
  return [
    { id: heroId, title: i18n.pick(heroTitle), layout: "hero", list: heroId },
    {
      id: "categories",
      title: i18n.pick({ en: "Categories", zh: "分类" }),
      layout: "tiles",
      items: CATEGORIES.map((c) => ({ ...c, title: i18n.pick(c.title) })),
    },
    ...rest.map(([id, title]) => ({ id, title: i18n.pick(title), layout: "posters", list: id })),
  ];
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
  if (!KINDS.includes(kind) || !DIGITS.test(sid || "")) return null;
  const path = `/${kind}/${sid}`;
  // Fetch subject, credits, and stills in parallel (1 RTT); credits/stills are optional.
  const [subjectRes, credits, photos] = await Promise.all([
    get(path).then((value) => ({ value, error: null }), (error) => ({ value: null, error })),
    get(`${path}/credits`).catch(() => null),
    get(`${path}/photos?start=0&count=30`).catch(() => null),
  ]);
  if (subjectRes.error) {
    if (subjectRes.error?.code === "HTTP" && subjectRes.error.status === 404) return null;
    throw subjectRes.error;
  }
  const subject = subjectRes.value;
  const people = credits?.items || [];
  const directors = people.filter((p) => p.category === "导演").map(person);
  const cast = people.filter((p) => p.category === "演员").slice(0, 20).map(person);
  const backdrops = (photos?.photos || [])
    .filter((p) => p.image?.large && p.image.large.width > p.image.large.height)
    .map((p) => photo(p.image.large.url, "l"))
    .filter(Boolean);
  const base = media(subject, kind);
  const facts = [
    [i18n.pick({ en: "Also known as", zh: "又名" }), (subject.aka || []).slice(0, 3).join(" / ")],
    [kind === "tv" ? i18n.pick({ en: "First aired", zh: "首播" }) : i18n.pick({ en: "Release date", zh: "上映日期" }), (subject.pubdate || []).join(" / ")],
    [i18n.pick({ en: "Languages", zh: "语言" }), (subject.languages || []).join(" / ")],
  ]
    .filter(([, value]) => value)
    .map(([label, value]) => ({ label, value }));
  return {
    ...base,
    // Aliases (with trailing region tags stripped) and Douban id drive playback-source matching.
    aliases: (subject.aka || []).map((name) => String(name).replace(REGION_MARK, "")),
    ids: { douban: sid },
    backdrop: backdrops[0] || base.backdrop,
    subtitle: subject.card_subtitle || null,
    overview: subject.intro || null,
    genres: subject.genres || [],
    countries: subject.countries || [],
    runtime: (subject.durations || [])[0] || null,
    episodeCount: subject.episodes_count || null,
    directors,
    cast,
    backdrops,
    sections: [
      { id: "overview" },
      { id: "people" },
      { id: "facts", title: i18n.pick({ en: "Details", zh: "资料" }), layout: "facts", items: facts },
      { id: "stills" },
      { id: "related" },
    ],
  };
}

/** Recommendations ("people who like this also like"); 404 means none available. */
async function related(id) {
  const [kind, sid] = String(id).split("/");
  if (!KINDS.includes(kind) || !DIGITS.test(sid || "")) return [];
  try {
    const data = await get(`/${kind}/${sid}/recommendations`);
    return (Array.isArray(data) ? data : []).filter((s) => KINDS.includes(s.type)).map((s) => media(s, s.type));
  } catch (e) {
    if (e?.code === "HTTP" && e.status === 404) return [];
    throw e;
  }
}

function media(s, kind) {
  const rating = s.rating?.count > 0 && s.rating.value > 0 ? s.rating.value : null;
  // Different Douban endpoints put posters under `pic.large`, `cover.url`, or `cover_url`.
  const pic = s.pic?.large || s.cover?.url || s.cover_url;
  return {
    id: `${kind}/${s.id}`,
    kind,
    title: s.title,
    originalTitle: s.original_title || null,
    // Lists like Top 250 omit `year` and only prefix `card_subtitle` with `"1994 / ..."`.
    year: s.year || YEAR_PREFIX.exec(s.card_subtitle || "")?.[1] || null,
    rating,
    poster: photo(pic, "m_ratio_poster"),
    backdrop: photo((s.photos || [])[0], "l"),
    subtitle: s.episodes_info || s.card_subtitle || null,
    overview: s.comment || s.description || null,
  };
}

function person(p) {
  const role = (p.simple_character || "").replace(ROLE_PREFIX, "");
  return { name: p.name, role: role && role !== p.category ? role : null, avatar: p.avatar?.large || null };
}

/** Rewrites Douban image URLs (including signed 120px search thumbnails) to `m_ratio_poster` or `l`. */
function photo(url, size) {
  if (!url) return null;
  const m = PHOTO_FULL.exec(url);
  if (m) return `${m[1]}/view/photo/${size}/public/${m[2]}.jpg`;
  const id = PHOTO_ID.exec(url);
  return id ? `https://img3.doubanio.com/view/photo/${size}/public/${id[1]}.jpg` : url;
}

const get = async (path) => JSON.parse(await http.get(API + path, HEADERS));

/** @type {NTV.Catalog} */
export const catalog = { home, list, search, detail, related };
