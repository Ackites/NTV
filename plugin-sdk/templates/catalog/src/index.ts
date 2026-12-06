// ==NTVPlugin==
// @id          __ID__
// @name        __NAME__
// @version     1
// @api         2
// @provides    catalog
// @description __NAME__
// @hosts       api.example.com
// ==/NTVPlugin==

// A media library plugin: it gives the home page's sections, the lists behind them, media details
// and search. The framework draws every screen; the plugin only returns data.
//
// Split across files to show that a project is bundled into one file by `ntvp build`: the API
// client lives in src/api.ts and the shapes the host accepts come from ntv-plugin.d.ts.
//
// Two languages: the app shows English or Chinese, so the texts a plugin shows itself go through
// `i18n.pick` (below), and the manifest can carry `@name:en`, `@description:en`, `@setting:en` and
// `@option:en` lines for the texts the app shows for it. See docs/plugins/manifest.md.
import { fetchList, fetchDetail } from "./api.js";

export const catalog: NTV.Catalog = {
  // The home sections: this only arranges them and must not go online — `list` fetches on demand.
  home() {
    return [
      { id: "trending", title: i18n.pick({ en: "Trending", zh: "热门" }), layout: "hero", list: "trending" },
      { id: "movies", title: i18n.pick({ en: "Movies", zh: "电影" }), layout: "posters", list: "movies" },
    ];
  },

  // One page of a ranking (the home sections' `list` ids, starting at page 1).
  async list(id, page) {
    return await fetchList(id, page);
  },

  // A media's detail, or null when it is gone.
  async detail(id) {
    return await fetchDetail(id);
  },

  // One page of a search; `keyword` is already trimmed.
  async search(keyword, page) {
    return await fetchList(`search:${keyword}`, page);
  },
};
