// Unit tests for native NSH 0.10.0 Liquid Glass style helpers (`ui/glass.tsx`).
import { expect, test } from "nsh/test";
import { glassSurfaceStyle, setGlassLook } from "./glass";

test("glassSurfaceStyle emits native clear interactive Liquid Glass by default and responds to theme overrides", () => {
  try {
    setGlassLook(null);
    expect(glassSurfaceStyle({ interactive: true })).toEqual({
      backdropFilter: "blur(24px)",
      glassEffect: "clear interactive",
      glassTintColor: undefined,
    });
    expect(glassSurfaceStyle()).toEqual({
      backdropFilter: "blur(24px)",
      glassEffect: "clear",
      glassTintColor: undefined,
    });

    setGlassLook({ effect: "regular", interactive: true, tint: "#30d15838", blur: 28 });
    expect(glassSurfaceStyle({ interactive: true })).toEqual({
      backdropFilter: "blur(28px)",
      glassEffect: "regular interactive",
      glassTintColor: "#30d15838",
    });

    setGlassLook({ effect: "regular", interactive: false, tint: "#4c8dff38", blur: 20 });
    expect(glassSurfaceStyle({ interactive: true })).toEqual({
      backdropFilter: "blur(20px)",
      glassEffect: "regular",
      glassTintColor: "#4c8dff38",
    });

    setGlassLook({ effect: "none", interactive: true, tint: "#ff9f0a38", blur: 16 });
    expect(glassSurfaceStyle({ interactive: true })).toEqual({
      backdropFilter: "blur(16px)",
      glassEffect: "none",
      glassTintColor: undefined,
    });

    setGlassLook({ effect: "none", interactive: false, tint: null, blur: 0 });
    expect(glassSurfaceStyle()).toEqual({
      backdropFilter: "none",
      glassEffect: "none",
      glassTintColor: undefined,
    });
  } finally {
    setGlassLook(null);
  }
});
