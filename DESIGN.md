# NTV · Browsing and actions

Artwork and titles come first. Keep a single prominent commit per decision (play, install, add). An empty state owns its action instead of repeating a toolbar button. Show retries next to the error. Browsing must not start a costly scan or update a manifest implicitly.

Use the system font, the shared 22/17/15/13 title/body/item/caption scale, theme colors and radii, and the phone/tablet gutters in ui/layout.ts. Use neutral monochrome ghost commands in solid top bars, secondary capsules for body actions, and glass only over artwork or moving content. Reserve highlight for scarce accents (links, carets, focus, active selection, progress, undo) and use success for enabled switches and positive state badges. Keep 48-point touch targets including hit slop. Keep the phone tab bar icon-only with monochrome active/muted contrast; use the tablet's existing floating controls and settings split view. Label icon buttons, expose selection and retain a non-gesture path for refresh.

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

Use native navigation, the shared motion tokens and reduced-motion behavior. No decorative loops or sound.
