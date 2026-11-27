// ==NTVPlugin==
// @id          hello-catalog
// @name        你好媒体库
// @version     1
// @api         2
// @provides    catalog
// @description 最小的媒体库插件：两个写死的榜单，不联网。用来照着改
// ==/NTVPlugin==


const MOVIES = [
  { id: "movie/1", kind: "movie", title: "肖申克的救赎", year: "1994", rating: 9.7, overview: "一场谋杀案使银行家安迪蒙冤入狱。" },
  { id: "movie/2", kind: "movie", title: "霸王别姬", year: "1993", rating: 9.6 },
  { id: "tv/3", kind: "tv", title: "请回答1988", year: "2015", subtitle: "20 集" },
];

function lists() {
  return [
    { id: "hot", title: "热门", layout: "hero" },
    { id: "tv", title: "剧集", layout: "tiles", icon: "tv" },
    { id: "all", title: "全部" },
  ];
}

function list(id, page) {
  const items = id === "tv" ? MOVIES.filter((m) => m.kind === "tv") : MOVIES;
  return { items: page === 1 ? items : [], hasMore: false };
}

function detail(id) {
  const m = MOVIES.find((x) => x.id === id);
  return m ? { ...m, genres: ["剧情"], countries: [], directors: [], cast: [], backdrops: [] } : null;
}

function search(keyword, page) {
  return { items: MOVIES.filter((m) => m.title.includes(keyword)), hasMore: false };
}

export const catalog = { lists, list, detail, search };
