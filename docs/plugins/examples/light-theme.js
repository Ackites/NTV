// ==NTVPlugin==
// @id          light-theme-example
// @name        浅色主题示例
// @version     1
// @api         2
// @provides    theme
// @description 浅色界面，强调色可选，卡片可以更圆。播放页仍是深色
// @setting     ACCENT select 强调色
// @option      ACCENT blue 蓝
// @option      ACCENT orange 橙
// @option      ACCENT green 绿
// @setting     ROUND bool 更圆的卡片
// ==/NTVPlugin==

// @ts-check
/// <reference path="../ntv-plugin.d.ts" />


const ACCENTS = { blue: "#007aff", orange: "#ff9500", green: "#34c759" };

function get() {
  const accent = ACCENTS[config.ACCENT] ?? ACCENTS.blue;
  return {
    appearance: "light",
    colors: { highlight: accent, ring: accent },
    shape: config.ROUND ? { radius: 18, artworkRadius: 14 } : {},
    glass: { blur: 30 },
  };
}

/** @type {NTV.Theme} */
export const theme = { get };
