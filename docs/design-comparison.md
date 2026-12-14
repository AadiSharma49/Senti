# Sentinel redesign: before and after

Source comparison: `65582c8` (before) → `40e31e0` (redesign). The consent audit keeps the same visual conventions for the UI it changes. These are source and color-token comparisons, not screenshots.

| Surface | Before | After |
|---|---|---|
| Dashboard navigation | The sidebar disappeared below the `md` breakpoint. Links had hover styles but did not mark the current page. | The sidebar and a scrollable mobile navigation both mark the active page visually and expose `aria-current="page"`. Links have visible keyboard focus. |
| Dashboard cards and actions | Graphite surfaces, steel accents, translucent white borders and labels, and locally chosen radii. | Obsidian surface tiers separate the canvas, cards, controls and dialogs. Burnished amber highlights primary actions and selection; warning and danger retain separate status colors. |
| Desktop Control Center | A cyan radial gradient, tinted scrollbar, muted gray metadata, and mixed rounding across buttons and panels. | The same surface and type hierarchy as the dashboard, with a 20 px shell, 14 px cards and 10 px controls. Pills are reserved for badges, switches and HUD capsules. |
| Desktop HUD and status | The old styling relied on the steel palette and more local styling for status and controls. | The transparent HUD stays transparent; text, focus styles and status accents use the same tokens as the Control Center. The offline indicator pairs color with a label and shape. |

## What changed in contrast

| Foreground / background sample | Ratio |
|---|---:|
| Old desktop muted text `#5A5C63` on old panel `#15161B` | 2.71:1 |
| New muted text `#948F86` on the lightest standard dark surface `#1E1E26` | 5.15:1 |
| New primary / secondary text on that same elevated surface | 14.92:1 / 8.37:1 |
| Old steel accent `#6B7A8F` on graphite `#0B0C0F` | 4.48:1 |
| New amber accent `#F0A429` on obsidian `#0C0C0E` | 9.35:1 |

The ratios describe these token pairs, not a whole-app accessibility certification. [The contrast tests](../desktop/tests/designSystemContrast.test.ts) check representative text and status colors across both apps’ dark surface tiers and keep their CSS tokens aligned with [the shared design tokens](../shared/designTokens.ts). See [dashboard navigation](../dashboard/components/DashboardNav.tsx) and the [desktop Control Center](../desktop/src/components/common/SettingsPanel.tsx) for the current implementations.
