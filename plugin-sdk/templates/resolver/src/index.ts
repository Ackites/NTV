// ==NTVPlugin==
// @id          __ID__
// @name        __NAME__
// @version     1
// @api         2
// @provides    resolver
// @description __NAME__
// @hosts       share.example.com
// @match       share.example.com
// ==/NTVPlugin==

// A web resolver: it turns a web play page into a media URL with the headers to play it with.
//
// The host calls it before playback whenever an episode's URL is not a media URL, for every
// playback source. `@match` declares which addresses it can resolve (`@hosts` what it may fetch).

/** The player config embedded in the page, as such pages usually carry it. */
interface PlayerConfig {
  url?: string;
  type?: string;
}

export const resolver: NTV.Resolver = {
  async resolve(url) {
    const page = await http.get(url, { Referer: url });

    // Most share pages put the address in an inline script; the rest needs the DOM
    const inline = /var\s+playerConfig\s*=\s*(\{[^<]+?\})\s*[;<]/.exec(page)?.[1];
    if (inline) {
      const config = util.parseJson(inline) as PlayerConfig;
      if (config.url) return { url: util.resolveUrl(url, config.url), headers: { Referer: url } };
    }

    // A <source src> or a <video src> on the page
    const document = html.parse(page);
    const media = document.selectOne("video source[src]") ?? document.selectOne("video[src]");
    const src = media?.attr("src");
    if (src) return { url: util.resolveUrl(url, src), headers: { Referer: url } };

    // Nothing recognized: the host reports that this resolver could not resolve the address
    return null;
  },
};
