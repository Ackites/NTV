// ==NTVPlugin==
// @id          hello-catalog
// @name        你好媒体库
// @version     2
// @api         2
// @provides    catalog
// @description 最小的媒体库插件：首页与详情页的区块写死在代码里，不联网。用来照着改
// ==/NTVPlugin==

// @ts-check
/// <reference path="../ntv-plugin.d.ts" />


const MOVIES = [
  { id: "movie/1", kind: "movie", title: "肖申克的救赎", year: "1994", rating: 9.7, overview: "一场谋杀案使银行家安迪蒙冤入狱。" },
  { id: "movie/2", kind: "movie", title: "霸王别姬", year: "1993", rating: 9.6 },
  { id: "tv/3", kind: "tv", title: "请回答1988", year: "2015", subtitle: "20 集" },
];

function home() {
  return [
    { id: "hot", title: "热门", layout: "hero", list: "hot" },
    { id: "categories", title: "分类", layout: "tiles", items: [{ title: "剧集", icon: "tv", list: "tv" }] },
    { id: "all", title: "全部", layout: "posters", list: "all" },
  ];
}

function list(id, page) {
  const items = id === "tv" ? MOVIES.filter((m) => m.kind === "tv") : MOVIES;
  return { items: page === 1 ? items : [], hasMore: false };
}

function detail(id) {
  const m = MOVIES.find((x) => x.id === id);
  if (!m) return null;
  return {
    ...m,
    genres: ["剧情"],
    countries: [],
    directors: [],
    cast: [],
    backdrops: [],
    sections: [
      { id: "overview" },
      { id: "facts", title: "资料", layout: "facts", items: [{ label: "年份", value: m.year }] },
      { id: "more", title: "同榜单", layout: "posters", items: MOVIES.filter((x) => x.id !== id) },
      { id: "notes", title: "幕后", layout: "text", text: "示例插件写死的一段文字。" },
    ],
  };
}

function search(keyword, page) {
  return { items: MOVIES.filter((m) => m.title.includes(keyword)), hasMore: false };
}

/** @type {NTV.Catalog} */
export const catalog = { home, list, detail, search };
