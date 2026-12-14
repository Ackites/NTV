// Flow tests (phone form): the media library's home page, the detail page and its sections, search, the related items and the recommendations.
// The shared fake data and stand-ins are in fixtures.ts.
import { expect, test } from "nsh/test";
import { DOUBAN, DOUBAN_NETWORK, historyEntry, historyStorage, openApp, openShawshank, PLUGIN_URL, sectionsPlugin, snap, subscribed } from "./fixtures";

test("switching to English reloads the home page in English: the plugin's sections come back in the new language", async () => {
  const app = await openApp({ network: DOUBAN_NETWORK });
  await app.waitFor("豆瓣电影 Top250");
  await app.press("role:tab[我的]");
  await app.press("语言");
  await app.press("English");
  await app.back();
  await app.press("role:tab[Home]");
  // The rebuilt home page's calls run in English (PluginRef.language), not in the language the process had a moment before
  await app.waitFor("Douban Top 250");
  await app.waitFor("Movie categories");
  await app.waitFor("Series categories");
  expect(app.count("豆瓣电影 Top250")).toBe(0);
  // The detail page names the plugin by its @name:en
  await app.press("label:肖申克的救赎");
  await app.waitFor("Douban 9.7");
});

test("媒体库：首页按豆瓣榜单分区，点海报进详情，播放进入选择播放源", async () => {
  const app = await openApp({ network: DOUBAN_NETWORK });
  await app.waitFor("豆瓣电影 Top250");
  await app.waitFor("电影分类");
  await app.waitFor("剧集分类");
  await openShawshank(app);
  await app.waitFor("一场谋杀案使银行家安迪蒙冤入狱。");
  await app.waitFor("1994 · 美国 · 142分钟");
  await app.waitFor("剧情 / 犯罪");
  await app.waitFor("豆瓣 9.7");
  // No playback source: the play button is "添加播放源" and, with several built-in source plugins (Apple CMS, WebDAV, SMB), the plugin is picked first
  await app.waitFor("role:button[添加播放源]");
  expect(app.count("role:button[更换播放源]")).toBe(0);
  expect(app.count("role:button[下载]")).toBe(0);
  await app.press("role:button[添加播放源]");
  await app.press("苹果 CMS");
  await app.waitFor("label:接口地址");
});

test("搜索：在豆瓣中搜索，点结果进详情", async () => {
  const app = await openApp({
    network: {
      ...DOUBAN_NETWORK,
      [`${DOUBAN}/search/*`]: {
        body: {
          total: 1,
          items: [
            {
              layout: "subject",
              target_type: "movie",
              target: { id: "1292052", title: "搜索到的片", year: "1994", card_subtitle: "1994 / 美国 / 剧情", rating: { value: 9.7 } },
            },
          ],
        },
      },
    },
  });
  await app.press("role:tab[搜索]");
  // The search starts by itself once typing stops, without the search key
  await app.type("label:搜索片名", "肖申克");
  await app.waitFor("label:搜索到的片");
  // Clearing goes back to the initial hint
  await app.press("role:button[清除]");
  await app.waitFor("搜索影视");
  await app.type("label:搜索片名", "肖申克");
  await app.submit("label:搜索片名");
  await app.waitFor("label:搜索到的片");
  await app.press("label:搜索到的片");
  await app.waitFor("一场谋杀案使银行家安迪蒙冤入狱。");
});

test("详情页区块：插件给出资料与文字、按需加载的海报行可进榜单页，加载失败的区块不显示", async () => {
  const app = await openApp({
    storage: subscribed(sectionsPlugin(), { "ntv.catalog.v1": JSON.stringify({ primary: "demo" }) }),
    network: { ...DOUBAN_NETWORK, [PLUGIN_URL]: { body: sectionsPlugin() } },
  });
  await app.waitFor("label:示例的片hot");
  await app.press("label:示例的片hot");
  await app.waitFor("资料");
  await app.waitFor("1994");
  await app.waitFor("示例简介");
  await app.waitFor("幕后的一段话");
  await app.waitFor("label:示例的片cat");
  // A section that fails to load shows a placeholder first and folds away after the failure
  await app.waitUntil(() => app.count("坏的区块") === 0);
  // The built-in sections not given (credits, stills, related) do not show
  expect(app.count("相关推荐")).toBe(0);
  // Opening the ranking page: the title is the section's name and the detail page's body is gone
  await app.press("role:button[查看全部，同系列]");
  await app.waitUntil(() => app.count("幕后的一段话") === 0);
  await app.waitFor("同系列");
  await app.waitFor("label:示例的片cat");
});

test("媒体库：分类方块进入榜单页", async () => {
  const app = await openApp({ network: DOUBAN_NETWORK });
  await app.waitFor("label:动作");
  await app.press("label:动作");
  await app.waitFor("片-动作");
  await app.back();
  await app.waitFor("label:国产剧");
  await app.press("label:国产剧");
  await app.waitFor("剧-电视剧,中国大陆");
});

test("豆瓣详情页：展示完整演职员、丰富资料、获奖记录、所属榜单与热门短评，且可点所属榜单进榜单页", async () => {
  const app = await openApp({
    network: {
      ...DOUBAN_NETWORK,
      [`${DOUBAN}/movie/1292052`]: {
        body: {
          id: "1292052",
          title: "肖申克的救赎",
          original_title: "The Shawshank Redemption",
          year: "1994",
          intro: "一场谋杀案使银行家安迪蒙冤入狱。",
          genres: ["剧情", "犯罪"],
          countries: ["美国"],
          durations: ["142分钟"],
          languages: ["英语"],
          pubdate: ["1994-09-10(多伦多电影节)"],
          aka: ["月黑高飞(港)", "刺激1995(台)"],
          tags: [{ name: "犯罪" }, { name: "越狱" }],
          honor_infos: [{ title: "豆瓣电影Top250", rank: 1, uri: "douban://douban.com/subject_collection/movie_top250" }],
          subject_collections: [{ id: "film_genre_46", title: "高分经典犯罪片榜" }],
          rating: { count: 3367966, value: 9.7 },
        },
      },
      [`${DOUBAN}/movie/1292052/celebrities`]: {
        body: {
          directors: [{ name: "弗兰克·德拉邦特", character: "导演", avatar: { large: "https://img3.doubanio.com/view/celebrity/m/public/p230.jpg" } }],
          actors: [{ name: "蒂姆·罗宾斯", character: "饰 安迪", avatar: { large: "https://img9.doubanio.com/view/celebrity/m/public/p17525.jpg" } }],
        },
      },
      [`${DOUBAN}/movie/1292052/rating`]: {
        body: { done_count: 5810723, wish_count: 523686, type_ranks: [{ rank: 0.99, type: "剧情片" }] },
      },
      [`${DOUBAN}/movie/1292052/awards*`]: {
        body: {
          awards: [
            {
              ceremony: { title: "第67届奥斯卡金像奖" },
              categories: [{ category: { title: "最佳影片" }, is_won: false }],
            },
          ],
        },
      },
      [`${DOUBAN}/movie/1292052/interests*`]: {
        body: {
          interests: [
            {
              user: { name: "如小果" },
              rating: { star_count: 5, value: 5 },
              comment: "恐惧让你沦为囚犯，希望让你重获自由。",
            },
          ],
        },
      },
    },
  });
  await openShawshank(app);
  await app.waitFor("蒂姆·罗宾斯");
  await app.waitFor("336.8 万人评分 · 581.1 万看过 · 52.4 万想看");
  await app.waitFor("好于 99% 剧情片");
  await app.waitFor("豆瓣电影Top250 第1名");
  await app.waitFor("获奖记录");
  await app.waitFor("最佳影片（提名）");
  await app.waitFor("所属榜单");
  await app.waitFor("热门短评");
  await app.waitFor("恐惧让你沦为囚犯，希望让你重获自由。");
  // Tapping a featured Douban list tile navigates directly to its MediaList.
  await app.press("label:高分经典犯罪片榜");
  await app.waitFor("片-film_genre_46");
});

test("TMDB 首页与详情：展示电影与剧集分类、丰富剧集资料、所属类型并可点类型进发现页", async () => {
  const TMDB = "https://api.themoviedb.org/3";
  const page = (title: string, kind: "movie" | "tv" = "tv") => ({
    page: 1,
    total_pages: 1,
    results: [
      {
        id: 1399,
        media_type: kind,
        ...(kind === "movie" ? { title, release_date: "2024-01-01" } : { name: title, first_air_date: "2011-04-17" }),
        poster_path: "/p.jpg",
        vote_average: 8.5,
        vote_count: 500,
      },
    ],
  });
  const app = await openApp({
    storage: {
      "ntv.plugin-settings.v1": JSON.stringify({ tmdb: { TMDB_TOKEN: "test-token" } }),
      "ntv.catalog.v1": JSON.stringify({ primary: "tmdb", pinned: [] }),
    },
    network: {
      [`${TMDB}/trending/all/day*`]: { body: page("权力的游戏", "tv") },
      [`${TMDB}/trending/all/week*`]: { body: page("本周热剧", "tv") },
      [`${TMDB}/movie/*`]: { body: page("热门电影", "movie") },
      [`${TMDB}/tv/popular*`]: { body: page("热门剧集", "tv") },
      [`${TMDB}/tv/airing_today*`]: { body: page("今日播出剧", "tv") },
      [`${TMDB}/tv/on_the_air*`]: { body: page("正在播出剧", "tv") },
      [`${TMDB}/tv/top_rated*`]: { body: page("高分剧集", "tv") },
      [`${TMDB}/tv/1399*`]: {
        body: {
          id: 1399,
          name: "权力的游戏",
          original_name: "Game of Thrones",
          tagline: "凛冬将至。",
          overview: "七大王国的权力之争。",
          first_air_date: "2011-04-17",
          status: "Ended",
          type: "Scripted",
          original_language: "en",
          number_of_seasons: 8,
          number_of_episodes: 73,
          episode_run_time: [],
          last_episode_to_air: { season_number: 8, episode_number: 6, name: "铁王座", air_date: "2019-05-19", runtime: 80 },
          origin_country: ["US"],
          genres: [{ id: 10765, name: "Sci-Fi & Fantasy" }],
          networks: [{ name: "HBO" }],
          production_companies: [{ name: "Television 360" }],
          vote_average: 8.5,
          vote_count: 28238,
          content_ratings: { results: [{ iso_3166_1: "US", rating: "TV-MA" }] },
          aggregate_credits: {
            cast: [{ name: "肖恩·宾", profile_path: "/sb.jpg", roles: [{ character: "Eddard Stark", episode_count: 10 }] }],
          },
          created_by: [{ name: "大卫·贝尼奥夫", profile_path: "/db.jpg" }],
          images: { backdrops: [], logos: [] },
        },
      },
      [`${TMDB}/discover/tv*`]: { body: page("奇幻发现剧", "tv") },
    },
  });
  await app.waitFor("电影分类");
  await app.waitFor("剧集分类");
  await app.waitFor("label:权力的游戏");
  await app.press("label:权力的游戏");
  await app.waitFor("肖恩·宾");
  await app.waitFor("凛冬将至。");
  await app.waitFor("TV-MA");
  await app.waitFor("S8E6 · 铁王座 (2019-05-19)");
  await app.waitFor("80分钟");
  await app.waitFor("所属类型");
  await app.press("label:科幻奇幻");
  await app.waitFor("奇幻发现剧");
});

test("相关推荐：详情页列出插件给的推荐，去掉自己；点开进那部的详情", async () => {
  const truman = { body: { id: "1292064", title: "楚门的世界", year: "1998", intro: "楚门的一生都在镜头前。" } };
  const app = await openApp({ network: { ...DOUBAN_NETWORK, [`${DOUBAN}/movie/1292064`]: truman } });
  await openShawshank(app);
  await app.waitFor("相关推荐");
  await app.waitFor("label:楚门的世界");
  await app.press("label:楚门的世界");
  await app.waitFor("楚门的一生都在镜头前。");
});

test("猜你喜欢：按看过的影视的相关推荐合成一排，不列看过的", async () => {
  const seen = historyStorage(
    historyEntry({ media: snap("movie/1292052", "肖申克的救赎"), episodeIndex: 0, episodeName: "正片", position: 60, duration: 8000 }),
  );
  const app = await openApp({ storage: seen, network: DOUBAN_NETWORK });
  await app.waitFor("猜你喜欢");
  await app.waitFor("label:楚门的世界");
});

test("猜你喜欢：没有看过也没有收藏时不显示", async () => {
  const app = await openApp({ network: DOUBAN_NETWORK });
  await app.waitFor("豆瓣电影 Top250");
  expect(app.count("猜你喜欢")).toBe(0);
});

test("剧照灯箱：点剧照全屏预览、切换上下张，返回键先关闭灯箱留在详情页", async () => {
  const stills = [1, 2, 3].map((n) => ({
    image: { large: { width: 1920, height: 1080, url: `https://img3.doubanio.com/view/photo/l/public/s${n}.jpg` } },
  }));
  const app = await openApp({
    network: {
      ...DOUBAN_NETWORK,
      [`${DOUBAN}/movie/1292052/photos*`]: { body: { photos: stills } },
    },
  });
  await app.press("label:肖申克的救赎");
  await app.waitFor("剧照");
  await app.press("label:剧照 1 / 3");
  await app.waitFor("1 / 3");
  await app.press("role:button[下一张]");
  await app.waitFor("2 / 3");
  await app.press("role:button[上一张]");
  await app.waitFor("1 / 3");
  await app.press("role:button[下一张]");
  await app.waitFor("2 / 3");
  // Back dismisses the lightbox overlay from a switched still without popping the detail page
  await app.back();
  await app.waitFor("2 / 3", { state: "gone" });
  await app.waitFor("一场谋杀案使银行家安迪蒙冤入狱。");
  // Both the original and the switched still thumbnails are back in their slots
  await app.waitFor("label:剧照 1 / 3");
  await app.waitFor("label:剧照 2 / 3");
  // Opening a later still and dismissing with the close button
  await app.press("label:剧照 3 / 3");
  await app.waitFor("3 / 3");
  await app.press("role:button[关闭]");
  await app.waitFor("3 / 3", { state: "gone" });
  await app.waitFor("一场谋杀案使银行家安迪蒙冤入狱。");
});

test("多媒体库首页：渲染首页频道区块与频道芯片，点频道影片进详情、点浏览跳转频道页", async () => {
  const app = await openApp({
    storage: subscribed(sectionsPlugin(), {
      "ntv.catalog.v1": JSON.stringify({ primary: "douban", pinned: ["demo"] }),
    }),
    network: { ...DOUBAN_NETWORK, [PLUGIN_URL]: { body: sectionsPlugin() } },
  });

  // Primary Douban catalog stays on top, secondary catalog chip appears in the top bar,
  // and pinned NTV JS catalog block renders its sections below primary.
  await app.waitFor("豆瓣电影 Top250");
  await app.waitFor("role:button[示例来源]");
  await app.waitFor("示例热门");
  await app.waitFor("label:示例的片hot");
  await app.waitFor("role:button[浏览，示例来源]");

  // Tapping an item in the pinned catalog opens MediaDetail carrying `catalog: "demo"`.
  await app.press("label:示例的片hot");
  await app.waitFor("示例简介");
  await app.waitFor("幕后的一段话");
  await app.back();
  await app.waitFor("label:示例的片hot");

  // Tapping a category tile inside the pinned catalog opens MediaList for `catalog: "demo"`.
  await app.press("label:示例分类");
  await app.waitFor("label:示例的片cat");
  await app.back();
  await app.waitFor("role:button[示例来源]");

  // Tapping the channel chip pushes the `catalog-browse` route (popping returns cleanly to Home).
  await app.press("role:button[示例来源]");
  await app.waitFor("豆瓣电影 Top250", { state: "gone" });
  await app.back();
  await app.waitFor("豆瓣电影 Top250");
});
