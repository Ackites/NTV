// ==NTVPlugin==
// @id           tmdb
// @name         TMDB
// @version      9
// @api          2
// @provides     catalog
// @description  The Movie Database：全球电影与剧集榜单、分类发现与完整资料，背景图干净、带片名 Logo。令牌在 themoviedb.org 的“设置 → API”中获取（API 读访问令牌）
// @description:en The Movie Database: worldwide movie and series rankings, filtered discovery and rich details, with clean backdrops and title logos. Get the token on themoviedb.org under Settings → API (the API read access token)
// @hosts        api.themoviedb.org
// @setting      TMDB_TOKEN secret API 读访问令牌
// @setting:en   TMDB_TOKEN API read access token
// ==/NTVPlugin==

// Built-in TMDB catalog plugin: fetches metadata in the active UI language (`zh-CN` falls back to
// English overview when missing and keeps regional Chinese aliases for playback source matching).
// Images live on `image.tmdb.org` (no Referer needed); authenticates strictly via Bearer token.

const API = "https://api.themoviedb.org/3";
const IMAGE = "https://image.tmdb.org/t/p";
const MAX_CAST = 24;
const MAX_BACKDROPS = 20;
const KINDS = ["movie", "tv"];
const DIGITS = /^\d+$/;
const COLLECTION_RE = /^collection\/(\d+)$/;
const GENRE_LIST_RE = /^genre_(movie|tv)_(\d+)$/;
const CJK_RE = /[\u4e00-\u9fff]/;
const WRITER_JOBS = new Set(["Screenplay", "Writer", "Story"]);
const MOVIE_CERT_REGIONS = ["US", "HK", "TW", "CN", "GB", "JP", "KR"];
const TV_CERT_REGIONS = ["US", "GB", "TW", "HK", "JP", "KR", "CN"];

/** @typedef {{ id: string, title: { en: string, zh: string }, layout?: string, icon?: string, path: string, kind?: "movie" | "tv" }} ListDef */

/** @type {ListDef[]} */
const ROWS = [
  { id: "trending_day", title: { en: "Trending today", zh: "今日热门" }, layout: "hero", path: "/trending/all/day" },
  { id: "trending_week", title: { en: "Trending this week", zh: "本周热门" }, path: "/trending/all/week" },
  { id: "movie_popular", title: { en: "Popular movies", zh: "热门电影" }, path: "/movie/popular", kind: "movie" },
  { id: "tv_popular", title: { en: "Popular series", zh: "热门剧集" }, path: "/tv/popular", kind: "tv" },
  { id: "movie_now_playing", title: { en: "Now playing", zh: "正在上映" }, path: "/movie/now_playing", kind: "movie" },
  { id: "movie_upcoming", title: { en: "Upcoming movies", zh: "即将上映" }, path: "/movie/upcoming", kind: "movie" },
  { id: "tv_airing_today", title: { en: "Airing today", zh: "今日播出" }, path: "/tv/airing_today", kind: "tv" },
  { id: "tv_on_the_air", title: { en: "On the air", zh: "正在播出" }, path: "/tv/on_the_air", kind: "tv" },
  { id: "movie_top_rated", title: { en: "Top rated movies", zh: "高分电影" }, path: "/movie/top_rated", kind: "movie" },
  { id: "tv_top_rated", title: { en: "Top rated series", zh: "高分剧集" }, path: "/tv/top_rated", kind: "tv" },
];

/** @type {ListDef[]} */
const MOVIE_CATEGORIES = /** @type {Array<[number, { en: string, zh: string }, string]>} */ ([
  [28, { en: "Action", zh: "动作" }, "bolt"],
  [878, { en: "Sci-Fi", zh: "科幻" }, "rocket"],
  [35, { en: "Comedy", zh: "喜剧" }, "smile"],
  [9648, { en: "Mystery", zh: "悬疑" }, "search"],
  [10749, { en: "Romance", zh: "爱情" }, "heart"],
  [80, { en: "Crime", zh: "犯罪" }, "lock"],
  [27, { en: "Horror", zh: "恐怖" }, "ghost"],
  [16, { en: "Animation", zh: "动画" }, "sparkles"],
  [99, { en: "Documentary", zh: "纪录片" }, "globe"],
]).map(([genre, title, icon]) => ({
  id: `genre_movie_${genre}`,
  title,
  icon,
  path: `/discover/movie?with_genres=${genre}&sort_by=popularity.desc`,
  kind: "movie",
}));

/** @type {ListDef[]} */
const TV_CATEGORIES = [
  { id: "tv_region_cn", title: { en: "Chinese series", zh: "国产剧" }, icon: "tv", path: "/discover/tv?with_origin_country=CN&sort_by=popularity.desc", kind: "tv" },
  { id: "tv_region_us", title: { en: "US series", zh: "美剧" }, icon: "clapper", path: "/discover/tv?with_origin_country=US&sort_by=popularity.desc", kind: "tv" },
  { id: "tv_region_kr", title: { en: "Korean series", zh: "韩剧" }, icon: "heart", path: "/discover/tv?with_origin_country=KR&sort_by=popularity.desc", kind: "tv" },
  { id: "tv_region_jp", title: { en: "Japanese series", zh: "日剧" }, icon: "sun", path: "/discover/tv?with_origin_country=JP&sort_by=popularity.desc", kind: "tv" },
  { id: "tv_region_gb", title: { en: "British series", zh: "英剧" }, icon: "globe", path: "/discover/tv?with_origin_country=GB&sort_by=popularity.desc", kind: "tv" },
  { id: "genre_tv_16", title: { en: "Animation", zh: "动画" }, icon: "sparkles", path: "/discover/tv?with_genres=16&sort_by=popularity.desc", kind: "tv" },
  { id: "genre_tv_99", title: { en: "Documentary", zh: "纪录片" }, icon: "film", path: "/discover/tv?with_genres=99&sort_by=popularity.desc", kind: "tv" },
  { id: "tv_variety", title: { en: "Variety shows", zh: "综艺" }, icon: "mic", path: "/discover/tv?with_genres=10764%7C10767&sort_by=popularity.desc", kind: "tv" },
];

const LIST_BY_ID = new Map([...ROWS, ...MOVIE_CATEGORIES, ...TV_CATEGORIES].map((l) => [l.id, l]));

const GENRES = {
  10759: "动作冒险", 10762: "儿童", 10763: "新闻", 10764: "真人秀",
  10765: "科幻奇幻", 10766: "肥皂剧", 10767: "脱口秀", 10768: "战争政治",
};
const GENRE_ICONS = {
  28: "bolt", 12: "globe", 16: "sparkles", 35: "smile", 80: "lock", 99: "globe",
  18: "film", 10751: "heart", 14: "sparkles", 36: "history", 27: "ghost", 10402: "mic",
  9648: "search", 10749: "heart", 878: "rocket", 10770: "tv", 53: "alert", 10752: "clapper", 37: "sun",
  10759: "bolt", 10762: "smile", 10763: "globe", 10764: "mic", 10765: "rocket", 10766: "heart", 10767: "mic", 10768: "clapper",
};
const TITLE_REGIONS = ["CN", "SG", "TW", "HK"];
const COUNTRIES = {
  CN: "中国大陆", HK: "中国香港", TW: "中国台湾", US: "美国", GB: "英国", JP: "日本", KR: "韩国",
  FR: "法国", DE: "德国", IT: "意大利", ES: "西班牙", IN: "印度", TH: "泰国", CA: "加拿大",
  AU: "澳大利亚", RU: "俄罗斯", NZ: "新西兰", IE: "爱尔兰", SE: "瑞典", DK: "丹麦", BR: "巴西", MX: "墨西哥",
  SG: "新加坡", NL: "荷兰", BE: "比利时", CH: "瑞士", NO: "挪威", FI: "芬兰", PL: "波兰", AR: "阿根廷",
};
const LANGUAGES = {
  en: "英语", zh: "汉语", cn: "粤语", ja: "日语", ko: "韩语", fr: "法语", de: "德语", es: "西班牙语",
  it: "意大利语", ru: "俄语", hi: "印地语", th: "泰语", pt: "葡萄牙语", sv: "瑞典语", da: "丹麦语",
  nl: "荷兰语", no: "挪威语", pl: "波兰语", tr: "土耳其语", ar: "阿拉伯语", vi: "越南语", id: "印尼语",
};
const STATUS = {
  Released: "已上映", "In Production": "制作中", "Post Production": "后期制作", Planned: "筹备中",
  Rumored: "传闻", Canceled: "已取消", Ended: "已完结", "Returning Series": "连载中", Pilot: "试播",
};
const TV_TYPES = {
  Scripted: "剧情剧", Miniseries: "迷你剧", Documentary: "纪录片",
  Reality: "真人秀", "Talk Show": "脱口秀", News: "新闻", Video: "视频",
};

const chinese = () => i18n.language === "zh";
const apiLanguage = () => (chinese() ? "zh-CN" : "en-US");
const image = (path, size) => (path ? `${IMAGE}/${size}${path}` : null);
const person = (p, role) => ({ name: p.name, role: role || null, avatar: image(p.profile_path, "w185") });

function home() {
  /** @param {ListDef} l */
  const toRow = (l) => ({ id: l.id, title: i18n.pick(l.title), layout: l.layout || "posters", list: l.id });
  /** @param {ListDef[]} cats */
  const toTiles = (cats) => cats.map((l) => ({ title: i18n.pick(l.title), icon: l.icon, list: l.id }));
  // Separate movie and series category tile rows with trending/popular rows so gradient bands never stack back-to-back.
  return [
    toRow(ROWS[0]),
    { id: "movie_categories", title: i18n.pick({ en: "Movie categories", zh: "电影分类" }), layout: "tiles", items: toTiles(MOVIE_CATEGORIES) },
    ...ROWS.slice(1, 3).map(toRow),
    { id: "tv_categories", title: i18n.pick({ en: "Series categories", zh: "剧集分类" }), layout: "tiles", items: toTiles(TV_CATEGORIES) },
    ...ROWS.slice(3).map(toRow),
  ];
}

function dollars(amount) {
  if (!amount) return null;
  if (!chinese()) return amount >= 1e6 ? `$${(amount / 1e6).toFixed(1)} million` : `$${amount}`;
  return amount >= 1e8 ? `${(amount / 1e8).toFixed(2)} 亿美元` : `${Math.round(amount / 1e4)} 万美元`;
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

/** Extracts content certification from movie `release_dates` or TV `content_ratings`. */
function extractCertification(d, kind) {
  if (kind === "movie") {
    const results = Array.isArray(d.release_dates?.results) ? d.release_dates.results : [];
    const pickCert = (entry) => {
      const list = Array.isArray(entry?.release_dates) ? entry.release_dates : [];
      const theatrical = list.find((r) => r?.type === 3 && String(r.certification || "").trim());
      const any = list.find((r) => String(r?.certification || "").trim());
      return String((theatrical || any)?.certification || "").trim() || null;
    };
    for (const region of MOVIE_CERT_REGIONS) {
      const cert = pickCert(results.find((r) => r.iso_3166_1 === region));
      if (cert) return cert;
    }
    for (const entry of results) {
      const cert = pickCert(entry);
      if (cert) return cert;
    }
    return null;
  }
  const results = Array.isArray(d.content_ratings?.results) ? d.content_ratings.results : [];
  for (const region of TV_CERT_REGIONS) {
    const hit = results.find((r) => r.iso_3166_1 === region && String(r.rating || "").trim());
    if (hit) return String(hit.rating).trim();
  }
  const any = results.find((r) => String(r?.rating || "").trim());
  return any ? String(any.rating).trim() : null;
}

function formatEpisodeAir(ep) {
  if (!ep || !ep.season_number || !ep.episode_number) return null;
  const code = `S${ep.season_number}E${ep.episode_number}`;
  const name = String(ep.name || "").trim();
  const date = String(ep.air_date || "").trim();
  const head = name ? `${code} · ${name}` : code;
  return date ? `${head} (${date})` : head;
}

function extractWriters(crew) {
  if (!Array.isArray(crew)) return null;
  const seen = new Set();
  const out = [];
  for (const c of crew) {
    if (!c?.name || !WRITER_JOBS.has(c.job)) continue;
    const name = String(c.name).trim();
    if (!name || seen.has(name)) continue;
    seen.add(name);
    out.push(name);
    if (out.length >= 4) break;
  }
  return out.length > 0 ? out.join(" / ") : null;
}

function facts(d, kind, title, runtimeMinutes) {
  const spoken = (d.spoken_languages || []).find((l) => l.iso_639_1 === d.original_language)?.english_name;
  const language = d.original_language ? (chinese() && LANGUAGES[d.original_language]) || spoken || d.original_language : null;
  const status = (chinese() && STATUS[d.status]) || d.status;
  const names = (list) => (list || []).slice(0, 3).map((c) => c.name).filter(Boolean).join(" / ");
  const label = (en, zh) => i18n.pick({ en, zh });
  const rawOriginal = String(d.original_title || d.original_name || "").trim();
  const originalTitle = rawOriginal && rawOriginal !== String(title || "").trim() ? rawOriginal : null;
  const tagline = String(d.tagline || "").trim() || null;
  const voteText = d.vote_count > 0 ? (chinese() ? `${compactCount(d.vote_count)}人评分` : `${compactCount(d.vote_count)} ratings`) : null;
  const certification = extractCertification(d, kind);
  const tvType = d.type ? (chinese() && TV_TYPES[d.type]) || d.type : null;
  const episodeLength =
    kind === "tv" && runtimeMinutes && d.number_of_episodes > 0
      ? i18n.pick({ en: `${runtimeMinutes} min`, zh: `${runtimeMinutes}分钟` })
      : null;

  const rows =
    kind === "movie"
      ? [
          [label("Original title", "原名"), originalTitle],
          [label("Tagline", "宣传语"), tagline],
          [label("Ratings", "评价热度"), voteText],
          [label("Rating", "内容分级"), certification],
          [label("Writers", "编剧"), extractWriters(d.credits?.crew)],
          [label("Release date", "上映日期"), d.release_date],
          [label("Status", "状态"), status],
          [label("Original language", "原始语言"), language],
          [label("Production companies", "出品公司"), names(d.production_companies)],
          [label("Budget", "预算"), dollars(d.budget)],
          [label("Box office", "票房"), dollars(d.revenue)],
        ]
      : [
          [label("Original title", "原名"), originalTitle],
          [label("Tagline", "宣传语"), tagline],
          [label("Ratings", "评价热度"), voteText],
          [label("Rating", "内容分级"), certification],
          [label("Type", "剧集形态"), tvType],
          [label("First aired", "首播"), d.first_air_date],
          [label("Status", "状态"), status],
          [label("Latest episode", "最近更新"), formatEpisodeAir(d.last_episode_to_air)],
          [label("Next episode", "下集播出"), formatEpisodeAir(d.next_episode_to_air)],
          [label("Seasons", "季数"), d.number_of_seasons ? label(String(d.number_of_seasons), `${d.number_of_seasons} 季`) : null],
          [label("Episode length", "单集片长"), episodeLength],
          [label("Original language", "原始语言"), language],
          [label("Networks", "电视网"), names(d.networks)],
          [label("Production companies", "出品公司"), names(d.production_companies)],
        ];
  return rows.filter(([, value]) => value).map(([l, value]) => ({ label: l, value: String(value) }));
}

export async function validate() {
  await get("/trending/all/day?page=1");
}

async function list(id, page) {
  const key = String(id);
  const collection = COLLECTION_RE.exec(key);
  if (collection) {
    if (page > 1) return { items: [], hasMore: false };
    const data = await get(`/collection/${collection[1]}`);
    const parts = (data.parts || []).sort((a, b) => (a.release_date || "9999").localeCompare(b.release_date || "9999"));
    return { items: parts.map((r) => media(r, "movie")), hasMore: false };
  }
  const def = LIST_BY_ID.get(key);
  if (def) {
    const data = await get(`${def.path}${def.path.includes("?") ? "&" : "?"}page=${page}`);
    return pageOf(data, def.kind);
  }
  const genreMatch = GENRE_LIST_RE.exec(key);
  if (genreMatch) {
    const [, kind, genreId] = genreMatch;
    const data = await get(`/discover/${kind}?with_genres=${genreId}&sort_by=popularity.desc&page=${page}`);
    return pageOf(data, kind);
  }
  throw new Error(i18n.pick({ en: `No such list: ${id}`, zh: `没有这个榜单：${id}` }));
}

async function search(keyword, page) {
  return pageOf(await get(`/search/multi?query=${encodeURIComponent(keyword)}&page=${page}`));
}

async function detail(id) {
  const [kind, tid] = String(id).split("/");
  if (!KINDS.includes(kind) || !DIGITS.test(tid || "")) return null;
  const append =
    kind === "movie"
      ? "credits,images,translations,external_ids,release_dates"
      : "aggregate_credits,credits,images,translations,external_ids,content_ratings";
  let d;
  try {
    d = await get(`/${kind}/${tid}?append_to_response=${append}&include_image_language=zh,en,null`);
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
  const backdrops = extractBackdrops(images.backdrops);
  const logos = images.logos || [];
  const [first, second] = chinese() ? ["zh", "en"] : ["en", "zh"];
  const logo = logos.find((l) => l.iso_639_1 === first) || logos.find((l) => l.iso_639_1 === second);
  const { directors, cast } = extractPeople(d, kind);
  const prodCountries = d.production_countries || [];
  const countries =
    kind === "movie"
      ? prodCountries.map((c) => (chinese() && COUNTRIES[c.iso_3166_1]) || c.name)
      : (d.origin_country || []).map((code) => {
          const fallback = prodCountries.find((p) => p.iso_3166_1 === code)?.name;
          return (chinese() && COUNTRIES[code]) || fallback || code;
        });
  // TMDB omits `episode_run_time` on many newer series and stores episode runtime on `last_episode_to_air`.
  const runtime =
    kind === "movie"
      ? d.runtime || null
      : (d.episode_run_time || []).find((n) => n > 0) || d.last_episode_to_air?.runtime || d.next_episode_to_air?.runtime || null;
  const base = media(d, kind);
  // Keep regional Chinese titles (CN/SG/TW/HK) even in English UI so Chinese playback sources match.
  const zhTitles = chineseTitles(d);
  const title = (chinese() && !CJK_RE.test(base.title || "") && zhTitles[0]) || base.title;
  const imdb = d.imdb_id || d.external_ids?.imdb_id;
  const genreItems = (d.genres || [])
    .filter((g) => g && g.id && g.name)
    .map((g) => ({
      id: g.id,
      name: (chinese() && GENRES[g.id]) || g.name,
    }));
  const genreTiles = genreItems.map((g) => ({
    title: g.name,
    icon: GENRE_ICONS[g.id] || (kind === "tv" ? "tv" : "film"),
    list: `genre_${kind}_${g.id}`,
  }));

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
    genres: genreItems.map((g) => g.name),
    countries,
    runtime: runtime ? i18n.pick({ en: `${runtime} min`, zh: `${runtime}分钟` }) : null,
    episodeCount: kind === "tv" ? d.number_of_episodes || null : null,
    directors,
    cast,
    backdrops,
    sections: [
      { id: "overview" },
      { id: "people" },
      d.belongs_to_collection
        ? { id: "collection", title: i18n.pick({ en: "Collection", zh: "系列作品" }), layout: "posters", list: `collection/${d.belongs_to_collection.id}` }
        : null,
      { id: "facts", title: i18n.pick({ en: "Details", zh: "资料" }), layout: "facts", items: facts(d, kind, title, runtime) },
      genreTiles.length > 0
        ? { id: "genres", title: i18n.pick({ en: "Explore genres", zh: "所属类型" }), layout: "tiles", items: genreTiles }
        : null,
      { id: "stills" },
      { id: "related" },
    ].filter(Boolean),
  };
}

/** Prefers textless backdrops (`iso_639_1 == null`) for clean detail headers, falling back to localized stills when sparse. */
function extractBackdrops(list) {
  if (!Array.isArray(list) || list.length === 0) return [];
  const clean = list.filter((b) => b?.file_path && !b.iso_639_1);
  const localized = list.filter((b) => b?.file_path && b.iso_639_1);
  const seen = new Set();
  const out = [];
  for (const b of [...clean, ...localized]) {
    if (seen.has(b.file_path)) continue;
    seen.add(b.file_path);
    out.push(image(b.file_path, "w1280"));
    if (out.length >= MAX_BACKDROPS) break;
  }
  return out;
}

/** Extracts directors/creators and full cast (using `aggregate_credits` across all seasons for TV when available). */
function extractPeople(d, kind) {
  const credits = d.credits || {};
  const agg = d.aggregate_credits || {};
  if (kind === "movie") {
    const seenDir = new Set();
    const directors = (credits.crew || [])
      .filter((c) => c.job === "Director" && c.name && !seenDir.has(c.id || c.name) && (seenDir.add(c.id || c.name), true))
      .map((c) => person(c, i18n.pick({ en: "Director", zh: "导演" })));
    const cast = (credits.cast || []).slice(0, MAX_CAST).map((c) => person(c, c.character));
    return { directors, cast };
  }
  let directors = (d.created_by || []).map((c) => person(c, i18n.pick({ en: "Creator", zh: "主创" })));
  if (directors.length === 0) {
    const crewSource = Array.isArray(agg.crew) && agg.crew.length > 0 ? agg.crew : credits.crew || [];
    const seen = new Set();
    for (const c of crewSource) {
      const key = c?.id || c?.name;
      if (!c?.name || seen.has(key)) continue;
      const jobs = Array.isArray(c.jobs) ? c.jobs.map((j) => j.job) : [c.job];
      const isDir = jobs.includes("Director");
      const isEp = jobs.includes("Executive Producer");
      if (!isDir && !isEp) continue;
      seen.add(key);
      directors.push(
        person(c, isDir ? i18n.pick({ en: "Director", zh: "导演" }) : i18n.pick({ en: "Executive Producer", zh: "监制" })),
      );
      if (directors.length >= 4) break;
    }
  }
  const aggCast = Array.isArray(agg.cast) ? agg.cast : [];
  const cast =
    aggCast.length > 0
      ? aggCast.slice(0, MAX_CAST).map((c) => person(c, c.roles?.[0]?.character || null))
      : (credits.cast || []).slice(0, MAX_CAST).map((c) => person(c, c.character));
  return { directors, cast };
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
