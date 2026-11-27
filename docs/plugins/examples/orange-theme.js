// ==NTVPlugin==
// @id          orange-theme-example
// @name        橙色主题示例
// @version     1
// @api         2
// @provides    theme
// @description 强调色换成橙色，毛玻璃更厚一些。不写着色器，只改颜色与模糊
// ==/NTVPlugin==

// @ts-check
/// <reference path="../ntv-plugin.d.ts" />

// ext/ntv-native/plugins/liquid-glass.js.

function get() {
  return {
    colors: {
      highlight: "#ff9f0a",
      ring: "#ff9f0a",
      glass: "#3a2a1a99",
      "glass-border": "#ffb34733",
    },
    glass: { blur: 32 },
  };
}

/** @type {NTV.Theme} */
export const theme = { get };
