// Shared 4pt Gestalt semantic spacing scale and Tailwind-safe class tokens for `ui/`, `pages/`, and `components/`.
//
// Spacing lives in code (mirroring `ui/motion.ts` and `ui/typography.tsx`) rather than `theme.json` because user theme
// plugins override `theme.json` for colors, radii, and glass materials while layout grammar must remain invariant.
//
// Gestalt nesting invariant:
//   micro (2pt optical exception) < tight (4pt) < compact (8pt) < element (12pt) < container (16pt) < section (24pt) < region (32pt)
//   inside a control <= sibling controls < label-to-owned-body <= container padding < section gap < region boundary.
//
// Full-bleed desktop card geometry:
//   Desktop grouped-list rows (`ListItem`, `SelectRow`, `FactList`, `Licenses`) sit flush edge-to-edge inside `Card`
//   (`overflow-hidden rounded-(--radius)`) with `px-4` (`16pt`) padding so translucent hover washes clip cleanly to
//   the card's outer corners with zero "box-inside-a-box" rim.
//
// IMPORTANT: Every class string below is written as a full static literal so NSH's Tailwind JIT scanner detects and
// emits every utility class cleanly during `nsh build`. Never build Tailwind spacing classes via template interpolation.

/** The 4pt Gestalt spacing scale (points), with `micro` (2pt) as the sole documented optical exception. */
export const SPACE = {
  /** 2pt: explicit optical exception ONLY for tightly bound title+subtitle lockups, compact badges, or documented glyph/track micro-offsets. */
  micro: 2,
  /** 4pt: parts inside one compact control, sidebar sibling gap, and floating dropdown menu inner inset (`12 - 4 = 8` concentric items). */
  tight: 4,
  /** 8pt: closely related elements and label-to-owned-body (`Field`, `ListSection`, `PanelSection`, `Button` icon+label, `ButtonRow`, header trailing actions). */
  compact: 8,
  /** 12pt: distinct columns inside a row (icon / label / trailing), sibling form items within a group, and standard horizontal row padding (`px-3`). */
  element: 12,
  /** 16pt: padded card interiors (`Card padded`), sheets/dialogs/panels, sibling form fields, and phone page gutters. */
  container: 16,
  /** 24pt: independent sections on a page (`PageBody` default, `Home` rows, `MediaDetail` bands, `Settings` sections, `CatalogBrowse`, `Player`, forms). */
  section: 24,
  /** 32pt: major region boundaries (desktop `GUTTER`, `Empty` breathing room, major page bands). */
  region: 32,
} as const;

export type SpaceToken = keyof typeof SPACE;

/** Static Tailwind `gap-*` class strings matching `SPACE`. */
export const GAP = {
  micro: "gap-0.5",
  tight: "gap-1",
  compact: "gap-2",
  element: "gap-3",
  container: "gap-4",
  section: "gap-6",
  region: "gap-8",
} as const satisfies Record<SpaceToken, string>;

/** Static Tailwind uniform padding (`p-*`) class strings matching `SPACE`. */
export const PAD = {
  micro: "p-0.5",
  tight: "p-1",
  compact: "p-2",
  element: "p-3",
  container: "p-4",
  section: "p-6",
  region: "p-8",
} as const satisfies Record<SpaceToken, string>;

/** Static Tailwind horizontal padding (`px-*`) class strings matching `SPACE`. */
export const PAD_X = {
  micro: "px-0.5",
  tight: "px-1",
  compact: "px-2",
  element: "px-3",
  container: "px-4",
  section: "px-6",
  region: "px-8",
} as const satisfies Record<SpaceToken, string>;

/** Static Tailwind vertical padding (`py-*`) class strings matching `SPACE`. */
export const PAD_Y = {
  micro: "py-0.5",
  tight: "py-1",
  compact: "py-2",
  element: "py-3",
  container: "py-4",
  section: "py-6",
  region: "py-8",
} as const satisfies Record<SpaceToken, string>;

/** Named semantic layout spacing tokens for recurring structural roles so every surface shares one owner. */
export const LAYOUT_SPACE = {
  /** Standard padded card interior (`16pt`). */
  cardPadding: "p-4",
  /** Default vertical gap between independent sections on a page (`24pt`). */
  pageSections: "gap-6",
  /** Label-to-owned-body gap (`8pt`: `Field`, `ListSection`, `PanelSection`). */
  labelToBody: "gap-2",
  /** Sibling controls in a horizontal action row (`8pt`: `ButtonRow`, header trailing actions, detail action bar). */
  actionRow: "gap-2",
  /** Distinct columns inside a list or sidebar row (`12pt`: leading icon / label / trailing). */
  rowColumns: "gap-3",
  /** Tightly bound title + subtitle lockup inside a single list row or media tile (`2pt` optical exception). */
  titleLockup: "gap-0.5",
  /** Desktop `ListItem` title text spine inset (`px-4` 16pt + `IconTile` 28pt + `gap-3` 12pt = `56pt`), an exact 4pt multiple. */
  desktopRowTextIndent: "pl-14",
} as const;
