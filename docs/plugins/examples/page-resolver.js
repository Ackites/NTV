// ==NTVPlugin==
// @id          page-resolver-example
// @name        网页播放页解析示例
// @version     1
// @api         2
// @provides    resolver
// @description 资源站常给出 /share/ 网页播放页，地址藏在页面脚本里：取出页面里的 m3u8 地址，带上 Referer 交给播放器
// @hosts       video.example.com
// @match       video.example.com
// ==/NTVPlugin==

// @ts-check
/// <reference path="../ntv-plugin.d.ts" />


const PATTERNS = [/["']?(?:url|src|video)["']?\s*[:=]\s*["']([^"']+\.m3u8[^"']*)["']/i, /(https?:\/\/[^"'\s]+\.m3u8[^"'\s]*)/i];

async function resolve(url) {
  const html = await http.get(url, { Referer: url });
  for (const pattern of PATTERNS) {
    const m = pattern.exec(html);
    if (m) {
      const media = util.resolveUrl(url, m[1].replace(/\\\//g, "/"));
      return { url: media, headers: { Referer: url } };
    }
  }
  return null;
}

/** @type {NTV.Resolver} */
export const resolver = { resolve };
