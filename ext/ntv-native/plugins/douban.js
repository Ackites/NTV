// ==NTVPlugin==
// @id           douban
// @name         豆瓣
// @name:en      Douban
// @version      9
// @api          2
// @provides     catalog
// @description  豆瓣电影与剧集榜单、分类筛选、完整影视资料与搜索（m.douban.com 移动端接口）
// @description:en Douban's movie and series rankings, filtered categories, rich details and search (the m.douban.com mobile API)
// @hosts        m.douban.com
// @imageReferer https://m.douban.com/
// ==/NTVPlugin==

// Built-in Douban catalog plugin (m.douban.com mobile API) and reference example of `NTV.Catalog`.
// Entry IDs use `"kind/douban_id"` so `detail()` and `related()` dispatch to the right endpoint.

const API = "https://m.douban.com/rexxar/api/v2";
const HEADERS = { Referer: "https://m.douban.com/movie/" };
const PAGE_SIZE = 20;
const MAX_CAST = 24;
const MAX_STILL_FETCH = 50;
const MAX_BACKDROPS = 20;
const MAX_AWARDS = 10;
const MAX_AWARD_CATEGORIES = 6;
const MAX_COMMENTS = 5;
const MAX_COMMENT_CHARS = 220;
const KINDS = ["movie", "tv"];
const DIGITS = /^\d+$/;
const YEAR_PREFIX = /^(\d{4})\b/;
const ROLE_PREFIX = /^饰\s*/;
const PHOTO_FULL = /^(https:\/\/img\d\.doubanio\.com)\/view\/photo\/[^/]+\/public\/(p\d+)\.\w+/;
const PHOTO_ID = /\/public\/(p\d+)\./;
const COLLECTION_URI = /^douban:\/\/douban\.com\/subject_collection\/([^/?#]+)/;
const REGION_MARK = /\s*[(（](港|台|中国香港|中国台湾|大陆|中国大陆|新加坡|马来西亚|港台)[)）]$/;

/** @type {[string, { en: string, zh: string }][]} */
const ROWS = [
  ["movie_real_time_hotest", { en: "Trending movies", zh: "实时热门电影" }],
  ["tv_real_time_hotest", { en: "Trending series", zh: "实时热门剧集" }],
  ["movie_showing", { en: "In theaters", zh: "影院热映" }],
  ["movie_soon", { en: "Coming soon", zh: "即将上映" }],
  ["movie_hot_gaia", { en: "Popular on Douban", zh: "豆瓣热门电影" }],
  ["movie_latest", { en: "Latest movies", zh: "最新电影" }],
  ["tv_hot", { en: "Popular series", zh: "近期热门剧集" }],
  ["movie_weekly_best", { en: "Top movies this week", zh: "一周口碑电影榜" }],
  ["tv_chinese_best_weekly", { en: "Top Chinese series this week", zh: "华语口碑剧集榜" }],
  ["tv_global_best_weekly", { en: "Top series worldwide this week", zh: "全球口碑剧集榜" }],
  ["show_hot", { en: "Popular variety shows", zh: "近期热门综艺" }],
  ["show_chinese_best_weekly", { en: "Top Chinese variety shows", zh: "国内口碑综艺榜" }],
  ["tv_documentary", { en: "Popular documentaries", zh: "热播纪录片" }],
  ["movie_score", { en: "Top rated movies", zh: "豆瓣高分电影" }],
  ["movie_top250", { en: "Douban Top 250", zh: "豆瓣电影 Top250" }],
];

/**
 * @typedef {{
 *   list: string,
 *   title: { en: string, zh: string },
 *   icon: string,
 *   kind: "movie" | "tv",
 *   categories: Record<string, string>,
 *   tags: string,
 *   sort: string,
 * }} RecommendCategory
 */

/** @type {RecommendCategory[]} */
const MOVIE_CATEGORIES = [
  { list: "rec:movie:action", title: { en: "Action", zh: "动作" }, icon: "bolt", kind: "movie", categories: { 类型: "动作" }, tags: "动作", sort: "T" },
  { list: "rec:movie:scifi", title: { en: "Sci-Fi", zh: "科幻" }, icon: "rocket", kind: "movie", categories: { 类型: "科幻" }, tags: "科幻", sort: "T" },
  { list: "rec:movie:comedy", title: { en: "Comedy", zh: "喜剧" }, icon: "smile", kind: "movie", categories: { 类型: "喜剧" }, tags: "喜剧", sort: "T" },
  { list: "rec:movie:mystery", title: { en: "Mystery", zh: "悬疑" }, icon: "search", kind: "movie", categories: { 类型: "悬疑" }, tags: "悬疑", sort: "T" },
  { list: "rec:movie:love", title: { en: "Romance", zh: "爱情" }, icon: "heart", kind: "movie", categories: { 类型: "爱情" }, tags: "爱情", sort: "T" },
  { list: "rec:movie:crime", title: { en: "Crime", zh: "犯罪" }, icon: "lock", kind: "movie", categories: { 类型: "犯罪" }, tags: "犯罪", sort: "T" },
  { list: "rec:movie:animation", title: { en: "Animation", zh: "动画" }, icon: "sparkles", kind: "movie", categories: { 类型: "动画" }, tags: "动画", sort: "T" },
  { list: "rec:movie:documentary", title: { en: "Documentary", zh: "纪录片" }, icon: "globe", kind: "movie", categories: { 类型: "纪录片" }, tags: "纪录片", sort: "T" },
];

/** @type {RecommendCategory[]} */
const TV_CATEGORIES = [
  { list: "rec:tv:domestic", title: { en: "Chinese series", zh: "国产剧" }, icon: "tv", kind: "tv", categories: { 类型: "电视剧", 形式: "电视剧", 地区: "中国大陆" }, tags: "电视剧,中国大陆", sort: "U" },
  { list: "rec:tv:american", title: { en: "US series", zh: "美剧" }, icon: "clapper", kind: "tv", categories: { 类型: "电视剧", 形式: "电视剧", 地区: "美国" }, tags: "电视剧,美国", sort: "U" },
  { list: "rec:tv:korean", title: { en: "Korean series", zh: "韩剧" }, icon: "heart", kind: "tv", categories: { 类型: "电视剧", 形式: "电视剧", 地区: "韩国" }, tags: "电视剧,韩国", sort: "U" },
  { list: "rec:tv:japanese", title: { en: "Japanese series", zh: "日剧" }, icon: "sun", kind: "tv", categories: { 类型: "电视剧", 形式: "电视剧", 地区: "日本" }, tags: "电视剧,日本", sort: "U" },
  { list: "rec:tv:british", title: { en: "British series", zh: "英剧" }, icon: "globe", kind: "tv", categories: { 类型: "电视剧", 形式: "电视剧", 地区: "英国" }, tags: "电视剧,英国", sort: "U" },
  { list: "rec:tv:animation", title: { en: "Animation", zh: "动画" }, icon: "sparkles", kind: "tv", categories: { 类型: "电视剧", 形式: "动画" }, tags: "动画", sort: "U" },
  { list: "rec:tv:documentary", title: { en: "Documentary", zh: "纪录片" }, icon: "film", kind: "tv", categories: { 类型: "电视剧", 形式: "纪录片" }, tags: "纪录片", sort: "U" },
  { list: "rec:tv:variety", title: { en: "Variety shows", zh: "综艺" }, icon: "mic", kind: "tv", categories: { 类型: "综艺", 形式: "综艺" }, tags: "综艺", sort: "U" },
];

/** @type {Map<string, RecommendCategory>} */
const RECOMMEND_BY_LIST = new Map([...MOVIE_CATEGORIES, ...TV_CATEGORIES].map((c) => [c.list, c]));

const chinese = () => i18n.language === "zh";

function home() {
  const [[heroId, heroTitle], ...rest] = ROWS;
  const toTiles = (cats) => cats.map(({ list, title, icon }) => ({ list, icon, title: i18n.pick(title) }));
  const toRow = ([id, title]) => ({ id, title: i18n.pick(title), layout: "posters", list: id });
  // Place trending series and in-theater movies between the two category tile rows so two gradient rows never stack back-to-back.
  return [
    { id: heroId, title: i18n.pick(heroTitle), layout: "hero", list: heroId },
    { id: "movie_categories", title: i18n.pick({ en: "Movie categories", zh: "电影分类" }), layout: "tiles", items: toTiles(MOVIE_CATEGORIES) },
    ...rest.slice(0, 2).map(toRow),
    { id: "tv_categories", title: i18n.pick({ en: "Series categories", zh: "剧集分类" }), layout: "tiles", items: toTiles(TV_CATEGORIES) },
    ...rest.slice(2).map(toRow),
  ];
}

async function list(id, page) {
  const start = (page - 1) * PAGE_SIZE;
  const rec = RECOMMEND_BY_LIST.get(String(id));
  if (rec) {
    const query =
      `refresh=0&start=${start}&count=${PAGE_SIZE}` +
      `&selected_categories=${encodeURIComponent(JSON.stringify(rec.categories))}` +
      `&uncollect=false&tags=${encodeURIComponent(rec.tags)}&sort=${encodeURIComponent(rec.sort)}`;
    const data = await get(`/${rec.kind}/recommend?${query}`);
    const raw = data.items || [];
    // Douban occasionally injects a `"chart"` banner card at index 0; keep only movie/tv subjects.
    const items = raw.filter((s) => KINDS.includes(s.type)).map((s) => media(s, s.type));
    return { items, hasMore: raw.length > 0 && start + PAGE_SIZE < (data.total || 0) };
  }
  const data = await get(`/subject_collection/${encodeURIComponent(id)}/items?start=${start}&count=${PAGE_SIZE}`);
  const raw = data.subject_collection_items || [];
  const items = raw.filter((s) => KINDS.includes(s.type)).map((s) => media(s, s.type));
  return { items, hasMore: raw.length > 0 && start + PAGE_SIZE < (data.total || 0) };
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
  // Fetch core subject plus optional enrichments in parallel; failures on optional calls degrade gracefully.
  const [subjectRes, celebrities, photos, ratingInfo, awardsData, interestsData, seasonsData] = await Promise.all([
    get(path).then((value) => ({ value, error: null }), (error) => ({ value: null, error })),
    get(`${path}/celebrities`).catch(() => null),
    get(`${path}/photos?start=0&count=${MAX_STILL_FETCH}`).catch(() => null),
    get(`${path}/rating`).catch(() => null),
    get(`${path}/awards?start=0&count=${MAX_AWARDS}`).catch(() => null),
    get(`${path}/interests?start=0&count=${MAX_COMMENTS}&order_by=hot`).catch(() => null),
    kind === "tv" ? get(`${path}/seasons`).catch(() => null) : Promise.resolve(null),
  ]);
  if (subjectRes.error) {
    if (subjectRes.error?.code === "HTTP" && subjectRes.error.status === 404) return null;
    throw subjectRes.error;
  }
  const subject = subjectRes.value;
  const { directors, cast } = extractPeople(celebrities, subject);
  const backdrops = (photos?.photos || [])
    .filter((p) => p.image?.large && p.image.large.width > p.image.large.height)
    .map((p) => photo(p.image.large.url, "l"))
    .filter(Boolean)
    .slice(0, MAX_BACKDROPS);
  const base = media(subject, kind);
  const facts = buildFacts(subject, ratingInfo, kind);
  const otherSeasons = extractSeasons(seasonsData, sid);
  const awards = buildAwards(awardsData);
  const collections = extractCollections(subject);
  const comments = buildComments(interestsData);

  const sections = [
    { id: "overview" },
    { id: "people" },
    otherSeasons.length > 0
      ? { id: "seasons", title: i18n.pick({ en: "Other seasons", zh: "其他季" }), layout: "posters", items: otherSeasons }
      : null,
    { id: "facts", title: i18n.pick({ en: "Details", zh: "资料" }), layout: "facts", items: facts },
    awards.length > 0
      ? { id: "awards", title: i18n.pick({ en: "Awards", zh: "获奖记录" }), layout: "facts", items: awards }
      : null,
    collections.length > 0
      ? { id: "collections", title: i18n.pick({ en: "Featured lists", zh: "所属榜单" }), layout: "tiles", items: collections }
      : null,
    comments.length > 0
      ? { id: "comments", title: i18n.pick({ en: "Popular reviews", zh: "热门短评" }), layout: "facts", items: comments }
      : null,
    { id: "stills" },
    { id: "related" },
  ].filter(Boolean);

  return {
    ...base,
    // Aliases (with trailing region tags stripped) and Douban id drive playback-source matching.
    aliases: (subject.aka || []).map((name) => String(name).replace(REGION_MARK, "")),
    ids: { douban: sid },
    backdrop: backdrops[0] || base.backdrop,
    subtitle: subject.episodes_info || subject.card_subtitle || null,
    overview: subject.intro || null,
    genres: subject.genres || [],
    countries: subject.countries || [],
    runtime: (subject.durations || [])[0] || null,
    episodeCount: subject.episodes_count || null,
    directors,
    cast,
    backdrops,
    sections,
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

/** Extracts full directors and cast from `/celebrities`, falling back to inline `subject` credits when unavailable. */
function extractPeople(celebrities, subject) {
  const celDirs = Array.isArray(celebrities?.directors) ? celebrities.directors : [];
  const celActors = Array.isArray(celebrities?.actors) ? celebrities.actors : [];
  if (celDirs.length > 0 || celActors.length > 0) {
    return {
      directors: celDirs.map((p) => person(p, true)),
      cast: celActors.slice(0, MAX_CAST).map((p) => person(p, false)),
    };
  }
  const fallback = (list) => (Array.isArray(list) ? list : []).filter((p) => p?.name).map((p) => ({ name: p.name, role: null, avatar: null }));
  return {
    directors: fallback(subject.directors),
    cast: fallback(subject.actors).slice(0, MAX_CAST),
  };
}

function person(p, isDirector) {
  const raw = String(p.character || p.simple_character || "").trim().replace(ROLE_PREFIX, "");
  const generic = isDirector ? ["导演", "Director"] : ["演员", "Actor"];
  const role = raw && !generic.includes(raw) ? raw : null;
  return { name: p.name, role, avatar: p.avatar?.large || p.avatar?.normal || null };
}

/** Builds structured metadata rows from `subject` and `/rating`. */
function buildFacts(subject, ratingInfo, kind) {
  const label = (en, zh) => i18n.pick({ en, zh });
  const originalTitle =
    subject.original_title && String(subject.original_title).trim() !== String(subject.title || "").trim()
      ? subject.original_title
      : null;

  const engagement = formatEngagement(subject.rating?.count, ratingInfo, subject.null_rating_reason);
  const typeRanks = formatTypeRanks(ratingInfo?.type_ranks);
  const honors = formatHonors(subject);
  const durations = Array.isArray(subject.durations) ? subject.durations.filter(Boolean) : [];
  // For multi-episode TV, the hero line displays episode count instead of runtime, so surface episode length here.
  const episodeLength = kind === "tv" && subject.episodes_count > 0 ? durations.join(" / ") : null;
  const altDurations = kind === "movie" && durations.length > 1 ? durations.join(" / ") : null;
  const tags = (Array.isArray(subject.tags) ? subject.tags : [])
    .map((t) => (typeof t === "string" ? t : t?.name))
    .filter(Boolean)
    .slice(0, 8)
    .join(" / ");

  const rows = [
    [label("Original title", "原名"), originalTitle],
    [label("Ratings", "评价热度"), engagement],
    [label("Percentile", "口碑排名"), typeRanks],
    [label("Honors", "榜单荣誉"), honors],
    [label("Status", "播出进度"), subject.episodes_info || subject.pre_release_desc || null],
    [label("Episode length", "单集片长"), episodeLength],
    [label("Versions", "版本片长"), altDurations],
    [kind === "tv" ? label("First aired", "首播") : label("Release date", "上映日期"), (subject.pubdate || []).join(" / ")],
    [label("Languages", "语言"), (subject.languages || []).join(" / ")],
    [label("Also known as", "又名"), (subject.aka || []).slice(0, 6).join(" / ")],
    [label("Tags", "标签"), tags],
  ];
  return rows.filter(([, value]) => value).map(([l, value]) => ({ label: l, value: String(value) }));
}

function compactCount(n) {
  if (!n || n <= 0) return null;
  if (chinese()) {
    if (n >= 1e8) return `${(n / 1e8).toFixed(2).replace(/\.?0+$/, "")} 亿`;
    if (n >= 1e4) return `${(n / 1e4).toFixed(1).replace(/\.0$/, "")} 万`;
    return String(n);
  }
  if (n >= 1e6) return `${(n / 1e6).toFixed(2).replace(/\.?0+$/, "")}M`;
  if (n >= 1e3) return `${(n / 1e3).toFixed(1).replace(/\.0$/, "")}K`;
  return String(n);
}

function formatEngagement(ratingCount, ratingInfo, nullReason) {
  const parts = [];
  const rated = compactCount(ratingCount);
  if (rated) parts.push(chinese() ? `${rated}人评分` : `${rated} ratings`);
  const done = compactCount(ratingInfo?.done_count);
  if (done) parts.push(chinese() ? `${done}看过` : `${done} watched`);
  const wish = compactCount(ratingInfo?.wish_count);
  if (wish) parts.push(chinese() ? `${wish}想看` : `${wish} want`);
  if (parts.length > 0) return parts.join(" · ");
  return nullReason || null;
}

function formatTypeRanks(ranks) {
  if (!Array.isArray(ranks) || ranks.length === 0) return null;
  const parts = ranks
    .filter((r) => r && r.type && typeof r.rank === "number" && r.rank > 0)
    .slice(0, 3)
    .map((r) => {
      const pct = Math.round(r.rank * 100);
      return chinese() ? `好于 ${pct}% ${r.type}` : `Better than ${pct}% of ${r.type}`;
    });
  return parts.length > 0 ? parts.join(" / ") : null;
}

function formatHonors(subject) {
  const all = [
    ...(Array.isArray(subject.honor_infos) ? subject.honor_infos : []),
    ...(Array.isArray(subject.realtime_hot_honor_infos) ? subject.realtime_hot_honor_infos : []),
  ];
  const seen = new Set();
  const out = [];
  for (const h of all) {
    const title = String(h?.title || "").trim();
    if (!title || seen.has(title)) continue;
    seen.add(title);
    const rank = h.rank > 0 ? (chinese() ? ` 第${h.rank}名` : ` #${h.rank}`) : "";
    out.push(`${title}${rank}`);
  }
  return out.length > 0 ? out.join(" / ") : null;
}

/** Converts sibling seasons from `/tv/{id}/seasons` into clickable `Media` poster items (excluding self). */
function extractSeasons(seasonsData, currentId) {
  if (!Array.isArray(seasonsData)) return [];
  return seasonsData
    .filter((s) => s && String(s.id) !== String(currentId) && s.title)
    .map((s) => media(s, KINDS.includes(s.type) ? s.type : "tv"));
}

/** Formats Douban award ceremonies into `Fact` rows, listing wins ahead of nominations. */
function buildAwards(awardsData) {
  const list = Array.isArray(awardsData?.awards) ? awardsData.awards : [];
  const out = [];
  for (const entry of list.slice(0, MAX_AWARDS)) {
    const title = String(entry?.ceremony?.title || "").trim();
    if (!title) continue;
    const cats = Array.isArray(entry.categories) ? entry.categories : [];
    const sorted = [...cats].sort((a, b) => Number(Boolean(b?.is_won)) - Number(Boolean(a?.is_won))).slice(0, MAX_AWARD_CATEGORIES);
    const values = sorted
      .map((c) => {
        const name = String(c?.category?.title || "").trim();
        if (!name) return null;
        const suffix = c.is_won
          ? i18n.pick({ en: " (Won)", zh: "（获奖）" })
          : i18n.pick({ en: " (Nominated)", zh: "（提名）" });
        return `${name}${suffix}`;
      })
      .filter(Boolean);
    if (values.length > 0) out.push({ label: title, value: values.join(" / ") });
  }
  return out;
}

/** Collects deduplicated curated Douban collections from `honor_infos` and `subject_collections` as tappable tiles. */
function extractCollections(subject) {
  const seen = new Set();
  const out = [];
  const add = (id, title, icon) => {
    const cleanId = String(id || "").trim();
    const cleanTitle = String(title || "").trim();
    if (!cleanId || !cleanTitle || seen.has(cleanId)) return;
    seen.add(cleanId);
    out.push({ title: cleanTitle, icon, list: cleanId });
  };
  for (const h of Array.isArray(subject.honor_infos) ? subject.honor_infos : []) {
    const match = COLLECTION_URI.exec(String(h?.uri || ""));
    if (match) add(match[1], h.title, "star");
  }
  for (const c of Array.isArray(subject.subject_collections) ? subject.subject_collections : []) {
    add(c?.id, c?.title, "list");
  }
  return out;
}

/** Formats hot Douban short comments into compact `Fact` rows (author + star rating on the left, review on the right). */
function buildComments(interestsData) {
  const list = Array.isArray(interestsData?.interests) ? interestsData.interests : [];
  const out = [];
  for (const item of list) {
    const text = String(item?.comment || "").replace(/\s+/g, " ").trim();
    if (!text) continue;
    const rawUser = String(item?.user?.name || "").trim() || i18n.pick({ en: "Douban user", zh: "豆瓣用户" });
    const user = truncate(rawUser, 12);
    const stars = Math.max(0, Math.min(5, Math.round(Number(item?.rating?.star_count || item?.rating?.value || 0))));
    const label = stars > 0 ? `${user}\n${"★".repeat(stars)}` : user;
    out.push({ label, value: truncate(text, MAX_COMMENT_CHARS) });
    if (out.length >= MAX_COMMENTS) break;
  }
  return out;
}

function truncate(text, maxChars) {
  const chars = Array.from(text);
  return chars.length > maxChars ? `${chars.slice(0, maxChars).join("")}…` : text;
}

function media(s, kind) {
  const rating = s.rating?.count > 0 && s.rating.value > 0 ? s.rating.value : null;
  // Different Douban endpoints put posters under `pic.large`, `cover.url`, or `cover_url`.
  const pic = s.pic?.large || s.cover?.url || s.cover_url;
  // `/subject_collection` returns `comment` as a string, while `/recommend` returns `{ comment, user }`.
  const comment = typeof s.comment === "string" ? s.comment : typeof s.comment?.comment === "string" ? s.comment.comment : null;
  const cardSubtitle = typeof s.card_subtitle === "string" ? s.card_subtitle : "";
  const episodesInfo = typeof s.episodes_info === "string" ? s.episodes_info : "";
  return {
    id: `${kind}/${s.id}`,
    kind,
    title: s.title,
    originalTitle: typeof s.original_title === "string" ? s.original_title : null,
    // Lists like Top 250 omit `year` and only prefix `card_subtitle` with `"1994 / ..."`.
    year: s.year || YEAR_PREFIX.exec(cardSubtitle)?.[1] || null,
    rating,
    poster: photo(pic, "m_ratio_poster"),
    backdrop: photo((s.photos || [])[0], "l"),
    subtitle: episodesInfo || cardSubtitle || null,
    overview: comment || (typeof s.description === "string" ? s.description : null),
  };
}

/** Rewrites Douban image URLs (including signed 120px search thumbnails) to `m_ratio_poster` or `l`. */
function photo(url, size) {
  if (typeof url !== "string" || !url) return null;
  const m = PHOTO_FULL.exec(url);
  if (m) return `${m[1]}/view/photo/${size}/public/${m[2]}.jpg`;
  const id = PHOTO_ID.exec(url);
  return id ? `https://img3.doubanio.com/view/photo/${size}/public/${id[1]}.jpg` : url;
}

const get = async (path) => JSON.parse(await http.get(API + path, HEADERS));

/** @type {NTV.Catalog} */
export const catalog = { home, list, search, detail, related };
