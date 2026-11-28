// A QR code: the encoded modules (ntv-native's Plugins.qrcode, encoded in Rust) drawn on a Canvas.
// It does not follow the theme: scanning needs dark modules on a light background with a quiet zone of 2 modules around them, so it stays black on white in a dark theme too.
import { Canvas, View } from "nsh";
import type { QrMatrix } from "ntv-native";

/** The quiet zone: how many modules wide the space around it is. */
const QUIET = 2;

export function QrCode(props: { matrix: QrMatrix; /** 边长（点）。 */ size: number; label: string }) {
  return (
    <View class="overflow-hidden rounded-(--radius) bg-white" style={{ width: props.size, height: props.size }} accessibilityLabel={props.label}>
      <Canvas
        class="size-full"
        style={{ pointerEvents: "none" }}
        draw={(cx, { width }) => {
          const { size, modules } = props.matrix;
          const cell = width / (size + QUIET * 2);
          cx.fillStyle = "#000000";
          for (let y = 0; y < size; y++) {
            for (let x = 0; x < size; x++) {
              // Slightly more is drawn so no hairline gap shows between neighbouring modules
              if (modules[y * size + x] === "1") cx.fillRect((x + QUIET) * cell, (y + QUIET) * cell, cell + 0.5, cell + 0.5);
            }
          }
        }}
      />
    </View>
  );
}
