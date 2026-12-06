// ==NTVPlugin==
// @id          __ID__
// @name        __NAME__
// @version     1
// @api         2
// @provides    source
// @description __NAME__
// @hosts       *
// @field       api url API address
// ==/NTVPlugin==

// A playback source: when "Play" is tapped the app searches every enabled source by title, then
// asks the chosen one for its lines and episodes.
//
// The user adds an instance per site and fills in `@field api` (an instance-level config item), so
// the host is not known in advance — that is what `@hosts *` is for. A plugin talking to one fixed
// API should list that host instead, so users are not told it "can access any host".

/** The instance's API address, without a trailing slash. */
function api(): string {
  const base = String(config.api ?? "").replace(/\/+$/, "");
  if (!base) throw new Error(i18n.pick({ en: "Fill in the API address first", zh: "请先填写 API 地址" }));
  return base;
}

interface ApiVideo {
  id: string | number;
  name: string;
  year?: string;
  pic?: string;
  note?: string;
  /** Lines as "name$url#name$url", several lines joined by "$$$". */
  play_url?: string;
}

/** "Episode 1$https://...m3u8#Episode 2$https://..." → the episodes of one line. */
function episodesOf(text: string): NTV.Episode[] {
  return text
    .split("#")
    .map((part) => {
      const at = part.indexOf("$");
      return at < 0 ? { url: part.trim() } : { name: part.slice(0, at).trim(), url: part.slice(at + 1).trim() };
    })
    .filter((e) => /^https?:\/\//.test(e.url));
}

export const source: NTV.Source = {
  async search(keyword, page) {
    const body = await http.get(`${api()}/search?wd=${encodeURIComponent(keyword)}&pg=${page}`);
    const data = util.parseJson(body) as { list?: ApiVideo[]; pagecount?: number };
    const items = (data.list ?? []).map((v) => ({ id: v.id, title: v.name, year: v.year, poster: v.pic, remarks: v.note }));
    return { items, hasMore: page < Number(data.pagecount ?? 1) };
  },

  async detail(id) {
    const body = await http.get(`${api()}/detail?ids=${encodeURIComponent(id)}`);
    const video = (util.parseJson(body) as { list?: ApiVideo[] }).list?.[0];
    if (!video) return null;
    const lines = String(video.play_url ?? "")
      .split("$$$")
      .map((text, i) => ({ name: `${i18n.pick({ en: "Line", zh: "线路" })} ${i + 1}`, episodes: episodesOf(text) }))
      .filter((line) => line.episodes.length > 0);
    return { id: video.id, title: video.name, year: video.year, poster: video.pic, lines };
  },

  // Tests the connection when an instance is added: throwing fails it with this reason.
  async validate() {
    await http.get(`${api()}/search?wd=&pg=1`);
  },
};
