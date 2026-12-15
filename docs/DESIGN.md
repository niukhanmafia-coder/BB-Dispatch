# Design system

Dispatch Control uses a light, quiet workspace: a grey canvas, white surfaces with hairline
borders, black primary actions and one indigo accent. The layout has two panes: a sidebar
(Board, Funnel, Pre-orders, KSA AWB check, Chat with ALEX, POD export, Settings — each shown
only to roles with its permission, `src/lib/nav.ts`) and a main pane.

## Tokens (`src/app/globals.css`)

| Token | Use |
|---|---|
| `bg-canvas` | page background behind the panes |
| `bg-pane` | sidebar, quiet sub-areas, table hover |
| `bg-surface` | cards, tables, inputs |
| `bg-chip` / `bg-hover` | chips, hover states |
| `border-line` / `border-line-2` | outer borders / inner dividers |
| `text-ink`, `text-ink-3` | primary text, secondary strong text |
| `text-muted`, `text-subtle` | secondary text, placeholders and meta |
| `accent`, `accent-soft`, `accent-line` | focus, selection, links in chat, the selected wash |
| `text-link` | inline links |

Status colour comes only from `Badge` tones (neutral, teal, blue, red, amber, green, violet,
dark). Do not invent new colours; never put status in colour alone (the badge carries a word).

Type: `font-display` (Barlow Condensed, 500) for page titles and big numbers only; Geist for
body text; `font-mono` (Geist Mono) for AWBs, order numbers, SKUs, counts and status chips.
Use the `tabular` class on numbers in tables.

## Components (`src/components/ui.tsx`)

- `PageHeader({title, subtitle, actions})` — one per page, at the top.
- `Card({title, actions, flush})` — white section; `flush` drops padding (use for tables).
- `StatTile` — KPI tile with a dot tone and a display-font number; link it to the filtered list.
- `tbl.wrap / tbl.table / tbl.th / tbl.td` — every table. Wrap tables in `tbl.wrap` (or a
  `Card flush`) so they scroll horizontally on small screens.
- `btn.primary` (black), `btn.secondary`, `btn.danger`, `btn.small`, `btn.ghost`, `btn.icon`.
- `input`, `label`, `link` class strings; `Badge`, `StatusBadge`, `SeverityBadge`, `Count`,
  `DueBadge`, `FreshPill`, `StoreTag`, `KV`, `Kbd`, `Avatar`, `Empty`, `Time`, `Forbidden`.
- Icons: `lucide-react`, size 16 (`size-4`) inline, `strokeWidth={1.75}`, `aria-hidden`.

## Rules

1. Pages render inside the shell's main pane: no page-level background, no extra outer
   max-width wrappers beyond what the shell gives.
2. Spacing: `space-y-6` between sections, `gap-4` in grids, `p-5` inside cards.
3. Radius: `rounded-xl` for cards and tables, `rounded-lg` for buttons and inputs,
   `rounded-full` for pills.
4. No dark blocks (`bg-ink` panels) except the primary button and the chat send button.
5. Keep every existing data field, link, form, action and `aria-*`; restyling never removes
   function. Server actions and permission checks stay exactly as they are.
6. Mobile: nothing may overflow horizontally at 390px; tables scroll inside their wrapper.
7. Print views (documents) keep their print rules and black-on-white output.

## Plain-language layer (Board, Funnel, order page)

The team's pages speak in orders, cards and stages, not obligations. The stage model is
`src/domain/kanban.ts` (docs/PIVOT.md "Kanban stages"); board components live in
`src/components/board/`, funnel components in `src/components/funnel/`.

- **Stages** come only from the kanban stage metadata. Show them with a tone + icon + words,
  never colour alone. A stuck card says why in words ("With ALEX for 6 h – no AWB yet").
- **Words to avoid**: obligation, handover, bucket, SLA, reconcile, allocation. Say order,
  pickup, late, item, AWB. Where a term needs explaining, use `<Help k="…" />` (texts in
  `src/lib/glossary.ts`), as the order page does.
- **ALEX** is the owner's OpenClaw agent; in the UI it is always "ALEX" (in code `openclaw`).
  Its controls read "Send to ALEX", "New task card", "Chat with ALEX". For roles without
  `openclaw.view` (Logistics) the board uses no ALEX wording at all.
- **ALEX's text is data**: chat replies and result notes are rendered as plain text, never
  HTML or markdown.
- **Funnel**: the 3D view (three.js) falls back to a flat funnel with the same numbers when
  WebGL is missing, the person prefers reduced motion, or they choose it.
- **Store tags** use `StoreTag long` ("ME · UAE", "KSA · Saudi").
- **Mobile:** dialogs are native `<dialog>` sized `min(640px, 100vw - 1.5rem)` with a
  scrolling body and a fixed footer; the board columns scroll horizontally.
