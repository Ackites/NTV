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

// The built-in media library plugin, and an example of how to write one. The contract (see docs/plugins/catalog.md) lives in the exported catalog object:
// - home()              → the home sections [{ id, title, layout, list | items }]
// - list(id, page)      → { items: Media[], hasMore } (the list of a home section or a category tile comes back here)
// - detail(id)          → MediaDetail | null (sections decides the sections of the detail body)
// - search(kw, page)    → { items: Media[], hasMore }
// Going online is only possible through the host's http.get(url, headers?), which returns the response text and throws an error with a reason in the app's language (and a code) on failure.

const API = "https://m.douban.com/rexxar/api/v2";
const HEADERS = { Referer: "https://m.douban.com/movie/" };
const PAGE_SIZE = 20;
/** An entry id is written "kind/douban id" and `detail` picks its API by it. */
const KINDS = ["movie", "tv"];
const DIGITS = /^\d+$/;
const YEAR_PREFIX = /^(\d{4})\b/;
const ROLE_PREFIX = /^饰\s*/;
const PHOTO_FULL = /^(https:\/\/img\d\.doubanio\.com)\/view\/photo\/[^/]+\/public\/(p\d+)\.\w+/;
const PHOTO_ID = /\/public\/(p\d+)\./;

/** The list rows of the home page (Douban's subject_collection) in order; the first is the hero (the first row of landscape still cards when there is no playback history). */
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

/** Category tiles: tapping one opens its list; icon is the icon on the tile. */
const CATEGORIES = [
  { list: "tv_domestic", title: { en: "Chinese series", zh: "国产剧" }, icon: "tv" },
  { list: "tv_american", title: { en: "US series", zh: "美剧" }, icon: "clapper" },
  { list: "tv_korean", title: { en: "Korean series", zh: "韩剧" }, icon: "heart" },
  { list: "tv_japanese", title: { en: "Japanese series", zh: "日剧" }, icon: "sun" },
  { list: "tv_animation", title: { en: "Animation", zh: "动画" }, icon: "sparkles" },
  { list: "show_hot", title: { en: "Variety shows", zh: "综艺" }, icon: "mic" },
];

/** The home page: a row of large still cards, then the category tiles and then one poster row per list (the entries come from `list`, which the host calls on demand), titled in the app's language. */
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
  // Fetch subject, credits and stills in parallel (1 RTT instead of 2); cast and stills are optional.
  const [subjectRes, credits, photos] = await Promise.all([
    get(path).then(
      (value) => ({ value, error: null }),
      (error) => ({ value: null, error }),
    ),
    get(`${path}/credits`).catch(() => null),
    get(`${path}/photos?start=0&count=30`).catch(() => null),
  ]);
  if (subjectRes.error) {
    if (subjectRes.error?.code === "HTTP" && subjectRes.error.status === 404) return null;
    throw subjectRes.error;
  }
  const subject = subjectRes.value;
  const people = (credits && credits.items) || [];
  const directors = [];
  const cast = [];
  for (const p of people) {
    if (p.category === "导演") directors.push(person(p));
    else if (p.category === "演员" && cast.length < 20) cast.push(person(p));
  }
  const backdrops = [];
  for (const p of (photos && photos.photos) || []) {
    if (p.image && p.image.large && p.image.large.width > p.image.large.height) {
      const url = photo(p.image.large.url, "l");
      if (url) backdrops.push(url);
    }
  }
  const base = media(subject, kind);
  // Facts: aliases, the release date (the first airing for a series) and the language; missing ones are left out
  const facts = [
    [i18n.pick({ en: "Also known as", zh: "又名" }), (subject.aka || []).slice(0, 3).join(" / ")],
    [kind === "tv" ? i18n.pick({ en: "First aired", zh: "首播" }) : i18n.pick({ en: "Release date", zh: "上映日期" }), (subject.pubdate || []).join(" / ")],
    [i18n.pick({ en: "Languages", zh: "语言" }), (subject.languages || []).join(" / ")],
  ]
    .filter(([, value]) => value)
    .map(([label, value]) => ({ label, value }));
  return {
    ...base,
    // The aliases and the Douban id are used to match playback sources (resource sites usually carry the Douban id)
    aliases: (subject.aka || []).map(stripRegion),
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
    // The detail body: synopsis, cast, facts, stills and related (the built-in sections referred to by their reserved ids)
    sections: [
      { id: "overview" },
      { id: "people" },
      { id: "facts", title: i18n.pick({ en: "Details", zh: "资料" }), layout: "facts", items: facts },
      { id: "stills" },
      { id: "related" },
    ],
  };
}

/** Related: Douban's "people who like this also like". A few entries have none (the API answers 404), which gives an empty list. */
async function related(id) {
  const [kind, sid] = String(id).split("/");
  if (!KINDS.includes(kind) || !DIGITS.test(sid || "")) return [];
  let data;
  try {
    data = await get(`/${kind}/${sid}/recommendations`);
  } catch (e) {
    if (e?.code === "HTTP" && e.status === 404) return [];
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
    year: s.year || ((YEAR_PREFIX.exec(s.card_subtitle || "") || [])[1] || null),
    rating,
    poster: photo(pic, "m_ratio_poster"),
    backdrop: photo((s.photos || [])[0], "l"),
    subtitle: s.episodes_info || s.card_subtitle || null,
    overview: s.comment || s.description || null,
  };
}

/** The region tag at the end of an alias: "月黑高飞(港)", "刺激1995(台)". */
const REGION_MARK = /\s*[(（](港|台|中国香港|中国台湾|大陆|中国大陆|新加坡|马来西亚|港台)[)）]$/;

function stripRegion(name) {
  return String(name).replace(REGION_MARK, "");
}

function person(p) {
  const role = (p.simple_character || "").replace(ROLE_PREFIX, "");
  return { name: p.name, role: role && role !== p.category ? role : null, avatar: (p.avatar && p.avatar.large) || null };
}

/**
 * Turns a Douban image URL into a given size: m_ratio_poster (poster), l (large).
 * A search result's cover is a small signed image with scaling parameters (120 high), rewritten into the normal URL by image id.
 */
function photo(url, size) {
  if (!url) return null;
  const m = PHOTO_FULL.exec(url);
  if (m) return `${m[1]}/view/photo/${size}/public/${m[2]}.jpg`;
  const id = PHOTO_ID.exec(url);
  return id ? `https://img3.doubanio.com/view/photo/${size}/public/${id[1]}.jpg` : url;
}

async function get(path) {
  return JSON.parse(await http.get(API + path, HEADERS));
}

/** @type {NTV.Catalog} */
export const catalog = { home, list, search, detail, related };
