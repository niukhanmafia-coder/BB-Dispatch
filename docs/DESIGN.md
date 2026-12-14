# Design system

Dispatch Control uses a light, quiet workspace: a grey canvas, white surfaces with hairline
borders, black primary actions and one indigo accent. The layout has two panes: a sidebar
(navigation and Alex chats) and a main pane (tabs, the page or chat, and a status bar).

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

## Plain-language layer (Orders, Needs action, Team performance)

The logistics team's main pages (`/`, `/needs-action`, `/team`, plus the summary panel on
`/orders/[id]`) speak in orders and stages, not obligations. Components live in
`src/components/orders/`; the spec is `docs/OPS_DASHBOARD.md`.

- **Stages** come only from `STAGE_META` (`src/domain/order-stage.ts`). Show them with
  `StageBadge` (tone + lucide icon + words, never colour alone). Tiles, legend and trend bars
  use the same tones via `TONE_DOT` / `TONE_SOFT`. The `teal` badge tone is a real teal so
  "Out for delivery" is distinguishable from "On the way" (blue).
- **Words to avoid** on these pages: obligation, handover, bucket, SLA, reconcile, allocation.
  Say order, pickup, late, item, AWB. Explain terms with `<Help k="…" />` (texts in
  `src/lib/glossary.ts`) next to column headers, KPI cards and the ALEX controls.
- **Two Alexes.** "Ask Alex" is the in-app chat (`/alex`). "ALEX (OpenClaw)" is the owner's
  order-processing agent; its buttons always read "Send to ALEX" and carry the `Send` / `Bot`
  icons. Never merge the two in copy.
- **Send to ALEX** is permission-aware: checkboxes and buttons render only for
  `openclaw.send` (admin, Operations Manager); everyone else sees a one-line hint. The dialog
  lists exactly which orders go, which are skipped and why, what ALEX receives (no customer
  data) and whether ALEX is connected, demo or not connected yet.
- **Store tags** on these pages use `StoreTag long` ("ME · UAE", "KSA · Saudi").
- **Mobile:** the orders table switches to cards below `lg`; dialogs are native `<dialog>`
  sized `min(640px, 100vw - 1.5rem)` with a scrolling body and a fixed footer.
