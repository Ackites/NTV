# NTV · Browsing and actions

Artwork and titles come first. Keep a single prominent commit per decision (play, install, add). An empty state owns its action instead of repeating a toolbar button. Show retries next to the error. Browsing must not start a costly scan or update a manifest implicitly.

Use the system font, the shared 22/17/15/13 title/body/item/caption scale, theme colors and radii, and the phone/tablet/desktop gutters in ui/layout.ts (`FORM: "phone" | "tablet" | "desktop"`). Use neutral monochrome ghost commands in solid top bars, secondary capsules for body actions, and glass only over artwork or moving content. Reserve highlight for scarce accents (links, carets, focus, active selection, progress, undo) and use success for enabled switches and positive state badges. Keep 48-point touch targets including hit slop on phone and tablet; desktop uses compact pointer targets defined inside `ui/` only. Keep the phone tab bar icon-only with monochrome active/muted contrast; use the tablet's existing floating controls and settings split view; use the desktop persistent left sidebar shell with hidden title bar. Label icon buttons, expose selection and retain a non-gesture path for refresh.

## Desktop

- **Window & shell**: `1280×800` default (`920×600` minimum, centered, `restoreBounds`), hidden native title bar with 44pt draggable header clearance (`titleBar()`), persistent 220pt left sidebar (`Home`, `Library`, and grouped `Mine` entries), and a content-pane search field that overlays results without hiding the sidebar. Detail and sub-pages push inside the content pane (`paneStack`); playback pushes on `rootStack` over the full window.
- **Density, states & menus**: Compact pointer variants live exclusively in `ui/` (32pt `md` / 28pt `sm` / 40pt `lg` buttons, 32pt `md` / 28pt `sm` icon buttons, 32pt single-line inputs, 36pt minimum sidebar items, 40pt minimum list rows). Hover highlights stay subtle and distinct from 2pt `focus-visible` rings; icon-only controls show text tooltips. Right-click opens native `Menu.popup` (replacing mobile bottom sheets); choices open anchored popovers; carousels support horizontal / Shift+vertical wheel and header prev/next buttons; window drag-and-drop accepts `.torrent` and local media files; global `keymap` shortcuts pair with the native application menu.
- **Desktop player**: Real native window fullscreen (`Window.setMode("fullScreen")`, `F` / `F11` / double-click / `Escape`), windowed draggable top bar clear of Windows caption buttons, click-to-pause / double-click-fullscreen / wheel-volume pointer layer (`PlayerPointer`) with idle cursor hide in fullscreen, and inline bottom-bar transport + mute + volume slider (no center touch overlay, screen lock, or brightness drag).
- **Capability gating & copy**: Unsupported platform capabilities (Downloads, DLNA Cast, optical disc playback, unavailable updater) are hidden via `store/capabilities.ts` rather than disabled stubs. Keep zero explanatory prose in UI — communicate through titles, icons, badges, control states, and input placeholders only.

## Motion inventory

| Surface / change | Feedback |
| --- | --- |
| Header, list, artwork and text actions | Press wash or opacity via PRESS_TRANSITION; button press uses pressSink. Keyboard focus is distinct from hover. No layout movement. |
| Phone tabs / library and source filters | Slide the native selection indicator. Reveal the retained pane directly, without scaling content or flashing a background curtain. Tablet search animates the field only. |
| Channel and library pull | Native scroll indicator follows the gesture. Keep the populated view during the request; replace results only when ready. Initial skeletons, errors and empty states are not pull indicators. |
| Folder scans / addon update | Use the existing busy spinner in place and ignore duplicate presses. Counts, errors and switches follow their data; no confirmation animation. |
| Detail actions / edit mode | Use the existing press feedback, active favorite glyph and native panel transitions. Keep temporary busy states in their slots; hide unsupported commands. |
| Short operations / busy commands | Block duplicate presses immediately. Delay the spinner by one press interval, overlay it within the idle footprint, and stop on completion. Do not add a separate loading row. |
| Temporary results | Show one page-local alert above the safe area. Fade in and out with the shared enter/exit timings. Update in place and restart expiry on replacement; never move the scroll content. Keep validation and actionable errors with their controls. |
| Channel reload / artwork | Keep matching rows and their images mounted during refresh. On failure keep the last useful result and provide retry. Reserve image, title and caption space while new rows load. |
| Desktop hover, focus & tooltips | Hover shifts surface fill or opacity subtly without layout shift; keyboard `focus-visible` draws a 2pt highlight ring distinct from hover; icon buttons show concise tooltips on hover. |
| Desktop sidebar, menus & popovers | Switching sidebar roots swaps `paneStack` directly with no curtain flash; right-click opens native `Menu.popup` at the pointer; `SelectRow` opens an anchored popover. |
| Desktop drag-and-drop & player pointer | Dragging files over the window highlights the drop frame without prose; desktop player controls stay visible while hovered and hide together with the fullscreen cursor after 3 seconds idle. |

Use native navigation, the shared motion tokens and reduced-motion behavior. No decorative loops or sound.
