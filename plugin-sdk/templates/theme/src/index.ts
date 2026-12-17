// ==NTVPlugin==
// @id          __ID__
// @name        __NAME__
// @version     1
// @api         2
// @provides    theme
// @description __NAME__
// ==/NTVPlugin==

// A theme: it changes the color tokens, the corner radii and the glass material behind floating
// controls. A plugin cannot draw its own UI — it only describes these. The playback page stays dark.
//
// Only the tokens that change need to be returned; the rest keep theme.json's values. The token
// names are theme.json's (background, foreground, card, primary, accent, glass, …).

export const theme: NTV.Theme = {
  get() {
    return {
      appearance: "light",
      colors: {
        background: "#f2f2f7",
        foreground: "#000000",
        card: "#ffffff",
        primary: "#1c1c1e",
        accent: "#0a84ff",
      },
      shape: { radius: 14, artworkRadius: 12 },
      glass: { effect: "clear", interactive: true, blur: 24 },
    };
  },
};
