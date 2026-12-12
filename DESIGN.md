# NTV · Browsing and actions

Artwork and titles come first. Keep a single prominent commit per decision (play, install, add). An empty state owns its action instead of repeating a toolbar button. Show retries next to the error. Browsing must not start a costly scan or update a manifest implicitly.

Use the system font, the shared 22/17/15/13 title/body/item/caption scale, theme colors and radii, and the phone/tablet gutters in ui/layout.ts. Use plain tinted controls on a solid page and glass over moving content. Keep 48-point touch targets including hit slop. Keep the phone tab bar icon-only; use the tablet's existing floating controls and settings split view. Label icon buttons, expose selection and retain a non-gesture path for refresh.

## Motion inventory

| Surface / change | Feedback |
| --- | --- |
| Header, list, artwork and text actions | Press wash or opacity via PRESS_TRANSITION; button press uses pressSink. Keyboard focus is distinct from hover. No layout movement. |
| Phone tabs / library and source filters | Native Tabs indicator slides to the selected item; tab panes keep the existing ENTER curtain. Swap filtered results directly; do not animate recycled cells. |
| Channel and library pull | Native scroll indicator follows the gesture. Keep the populated view during the request; replace results only when ready. Initial skeletons, errors and empty states are not pull indicators. |
| Folder scans / addon update | Use the existing busy spinner in place and ignore duplicate presses. Counts, errors and switches follow their data; no confirmation animation. |
| Detail actions / edit mode | Use the existing press feedback, active favorite glyph and native panel transitions. Keep temporary busy states in their slots; hide unsupported commands. |

Use native navigation, the shared motion tokens and reduced-motion behavior. No decorative loops or sound.
