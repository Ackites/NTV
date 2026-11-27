// ==NTVPlugin==
// @id          all-in-one-example
// @name        一体插件示例
// @version     1
// @api         2
// @provides    catalog source theme
// @description 一个插件同时提供媒体库、播放源与一套配色。不联网，数据写死在代码里
// @setting     ACCENT select 强调色
// @option      ACCENT teal 青
// @option      ACCENT pink 粉
// ==/NTVPlugin==

// @ts-check
/// <reference path="../ntv-plugin.d.ts" />


const MOVIES = [
  { id: "m1", kind: "movie", title: "示例电影", year: "2024", overview: "一体插件写死的一部电影。" },
  { id: "t1", kind: "tv", title: "示例剧集", year: "2025", subtitle: "全 2 集" },
];

const EPISODES = {
  m1: [{ name: "正片", url: "https://media.example/m1.m3u8" }],
  t1: [
    { name: "第01集", url: "https://media.example/t1/1.m3u8" },
    { name: "第02集", url: "https://media.example/t1/2.m3u8" },
  ],
};

const find = (id) => MOVIES.find((m) => m.id === id) ?? null;
const matching = (keyword) => MOVIES.filter((m) => m.title.includes(keyword));

/** @type {NTV.Catalog} */
export const catalog = {
  home() {
    return [{ id: "all", title: "全部", layout: "posters", items: MOVIES }];
  },
  list(id, page) {
    return { items: page === 1 ? MOVIES : [], hasMore: false };
  },
  detail(id) {
    const m = find(id);
    if (!m) return null;
    return {
      ...m,
      sections: [
        { id: "overview" },
        { id: "facts", title: "资料", layout: "facts", items: [{ label: "年份", value: m.year }] },
      ],
    };
  },
  search(keyword, page) {
    return { items: matching(keyword), hasMore: false };
  },
};

/** @type {NTV.Source} */
export const source = {
  search(keyword) {
    return { items: matching(keyword).map(({ id, title, year }) => ({ id, title, year })), hasMore: false };
  },
  detail(id) {
    const m = find(id);
    return m ? { id, title: m.title, year: m.year, lines: [{ name: "示例线路", episodes: EPISODES[id] }] } : null;
  },
};

const ACCENTS = { teal: "#40c8e0", pink: "#ff375f" };

/** @type {NTV.Theme} */
export const theme = {
  get() {
    const accent = ACCENTS[config.ACCENT] ?? ACCENTS.teal;
    return { colors: { highlight: accent, ring: accent } };
  },
};
