/**
 * The operations board (server components): score strip, filters, and the columns with order
 * and task cards. Cards carry no customer data (order number, store, SKUs and counts only).
 * Text from ALEX and carriers is rendered as plain text.
 *
 * Interactive pieces are small client islands: Send to ALEX (orders in Ready), opening a task
 * card's panel, and Retry sending.
 */
import Link from "next/link";
import { AlertTriangle, ArrowRight, Bot, CheckCircle2, FileDown, Search, Trophy } from "lucide-react";
import { KANBAN_META, KANBAN_STAGES } from "@/domain/kanban";
import type { FunnelGame } from "@/domain/funnel";
import type { KanbanOrderCard, KanbanTaskCard } from "@/services/kanban";
import { Badge, Count, TONE, btn, cx, input, label } from "@/components/ui";
import { SendOneButton } from "@/components/orders/send-to-openclaw";
import { COLUMN_FIRST, boardHref, hoursWords, storeFlag, type BoardColumnView, type BoardParams, type ScoreStrip as Score } from "./board-view";
import { STAGE_HEX, stageLabelFor } from "./stage-style";
import { notifyText } from "./task-rules";
import { OpenTaskButton, RetrySendButton } from "./task-panel";

export interface CardDoc {
  id: string;
  filename: string;
  url: string;
}

// ------------------------------------------------------------------ score strip

export function ScoreStrip({ score, game, params, windowDays }: { score: Score; game: FunnelGame; params: BoardParams; windowDays: number }) {
  const zero = score.stuck === 0;
  const bar = game.clear ? "bg-emerald-400" : game.score >= 70 ? "bg-[#8b83f6]" : game.score >= 40 ? "bg-amber-400" : "bg-red-500";
  return (
    <section aria-label="Score" className="grid gap-3 lg:grid-cols-[minmax(0,1.9fr)_repeat(3,minmax(0,1fr))]">
      {/* The team's scoreboard: stuck now against the goal of zero, and the funnel score and level. */}
      <div className="relative overflow-hidden rounded-xl bg-ink p-4 text-white shadow-sm sm:p-5">
        <div aria-hidden="true" className="pointer-events-none absolute -right-16 -top-24 size-64 rounded-full bg-[radial-gradient(circle,rgba(124,116,242,0.45),transparent_65%)]" />
        <div className="relative flex flex-wrap items-end gap-x-6 gap-y-4 sm:gap-x-8">
          <div className="min-w-0">
            <div className="flex items-center gap-2 text-[13px] font-medium text-white/70">
              <span aria-hidden="true" className={cx("size-2 rounded-full", zero ? "bg-emerald-400" : "bg-red-500")} />
              Stuck now
            </div>
            <div className={cx("tabular mt-1 font-display text-[56px] font-medium leading-none", zero ? "text-emerald-300" : "text-[#ff8a80]")}>{score.stuck}</div>
            <div className="mt-1.5 text-xs text-white/70">{zero ? "Zero stuck – keep it there" : "Goal: zero stuck"}</div>
          </div>
          <div className="min-w-[11rem] flex-1">
            <div className="flex items-baseline justify-between gap-3">
              <span className="inline-flex items-center gap-1.5 text-[13px] font-medium text-white/70">
                <Trophy aria-hidden="true" className="size-3.5 text-amber-300" strokeWidth={2} />
                Team score
              </span>
              <span className="text-xs font-semibold text-white">
                Level {game.level.n} · {game.level.name}
              </span>
            </div>
            <div className="tabular mt-1 font-display text-[32px] font-medium leading-none">
              {game.score}
              <span className="text-base text-white/50"> / 100</span>
            </div>
            <div aria-hidden="true" className="mt-2 grid h-2 grid-cols-5 gap-1">
              {[0, 1, 2, 3, 4].map((i) => {
                const fill = Math.max(0, Math.min(1, (game.score - i * 20) / 20));
                return (
                  <span key={i} className="overflow-hidden rounded-full bg-white/12">
                    <span className={cx("block h-full rounded-full", bar)} style={{ width: `${fill * 100}%` }} />
                  </span>
                );
              })}
            </div>
            <p className="mt-2 text-xs text-white/75">
              {game.clear
                ? "Clear funnel! Nothing is stuck."
                : game.next && game.cardsToNext
                  ? `Clear ${game.cardsToNext} stuck ${game.cardsToNext === 1 ? "card" : "cards"} to reach Level ${game.next.n}.`
                  : "Clear the stuck cards to reach the next level."}
            </p>
          </div>
        </div>
        {!zero && (
          <Link
            href={boardHref({ ...params, stuckOnly: true })}
            className="relative mt-3 inline-flex items-center gap-1 rounded-md text-xs font-semibold text-white underline-offset-4 hover:underline focus-visible:outline-white"
          >
            Show the stuck cards
            <ArrowRight aria-hidden="true" className="size-3.5" />
          </Link>
        )}
      </div>
      <div className="grid grid-cols-3 gap-3 lg:contents">
        <MiniTile label="Oldest stuck" value={score.oldestStuckHours == null ? "–" : hoursWords(score.oldestStuckHours)} dot={score.oldestStuckHours == null ? "bg-emerald-500" : "bg-amber-500"} sub={score.oldestStuckLabel ? score.oldestStuckLabel : "Nothing is stuck"} />
        <MiniTile label="Delivered today" value={score.deliveredToday} dot="bg-emerald-500" sub="Reached Delivered" />
        <MiniTile label="On the board" value={score.cards} dot="bg-zinc-400" sub={`Last ${windowDays} days`} />
      </div>
    </section>
  );
}

function MiniTile({ label: text, value, sub, dot }: { label: string; value: number | string; sub: string; dot: string }) {
  return (
    <div className="min-w-0 rounded-xl border border-line bg-surface p-3 sm:p-4">
      <div className="flex items-start gap-1.5 text-xs font-medium leading-tight text-muted sm:text-[13px]">
        <span aria-hidden="true" className={cx("mt-1 size-2 shrink-0 rounded-full", dot)} />
        <span>{text}</span>
      </div>
      <div className="tabular mt-2 font-display text-[26px] font-medium leading-none text-ink sm:text-[36px]">{value}</div>
      <div className="mt-1.5 text-xs leading-snug text-muted">{sub}</div>
    </div>
  );
}

// ------------------------------------------------------------------ filters

export function BoardFilters({ params, stores, filtered, tasks, alex = true }: { params: BoardParams; stores: { id: string; label: string }[]; filtered: boolean; tasks: boolean; alex?: boolean }) {
  return (
    <form method="get" action="/" role="search" aria-label="Filter the board" className="flex flex-wrap items-end gap-3 rounded-xl border border-line bg-surface p-3">
      {stores.length > 1 && (
        <div className="min-w-[9rem]">
          <label htmlFor="board-store" className={label}>
            Store
          </label>
          <select id="board-store" name="store" defaultValue={params.store} className={cx(input, "mt-1")}>
            <option value="all">All my stores</option>
            {stores.map((s) => (
              <option key={s.id} value={s.id}>
                {s.label}
              </option>
            ))}
          </select>
        </div>
      )}
      <div className="min-w-[12rem] flex-1">
        <label htmlFor="board-q" className={label}>
          Search
        </label>
        <input id="board-q" type="search" name="q" defaultValue={params.q} maxLength={60} placeholder={tasks ? "Order number, task code (T-12) or AWB" : "Order number or AWB"} className={cx(input, "mt-1")} />
      </div>
      {params.stage && (
        <div className="min-w-[9rem]">
          <label htmlFor="board-stage" className={label}>
            Column
          </label>
          <select id="board-stage" name="stage" defaultValue={params.stage} className={cx(input, "mt-1")}>
            <option value="">All columns</option>
            {KANBAN_STAGES.map((st) => (
              <option key={st} value={st}>
                {stageLabelFor(st, KANBAN_META[st].label, alex)}
              </option>
            ))}
          </select>
        </div>
      )}
      <label className="inline-flex items-center gap-2 py-2 text-sm text-ink">
        <input type="checkbox" name="stuck" value="1" defaultChecked={params.stuckOnly} className="size-4 accent-accent" />
        Stuck only
      </label>
      <div className="flex gap-2">
        <button type="submit" className={btn.secondary}>
          <Search className="size-4" aria-hidden="true" strokeWidth={1.75} />
          Apply
        </button>
        {filtered && (
          <Link href={boardHref({ store: params.store })} className={btn.ghost}>
            Clear
          </Link>
        )}
      </div>
    </form>
  );
}

// ------------------------------------------------------------------ cards

function StuckLine({ reason, tone }: { reason: string | null; tone: "red" | "amber" | null }) {
  return (
    <p className={cx("mt-2 flex items-start gap-1.5 rounded-md px-2 py-1 text-xs font-semibold", TONE[tone === "amber" ? "amber" : "red"])}>
      <AlertTriangle className="mt-px size-3.5 shrink-0" aria-hidden="true" strokeWidth={2} />
      <span>
        <span className="sr-only">Stuck: </span>
        {reason ?? "Stuck"}
      </span>
    </p>
  );
}

function Skus({ skus, more }: { skus: { sku: string; qty: number }[]; more?: number }) {
  if (!skus.length) return null;
  return (
    <ul className="mt-2 flex flex-wrap gap-1" aria-label="SKUs">
      {skus.map((l) => (
        <li key={l.sku} className="rounded bg-chip px-1.5 py-px font-mono text-[11.5px] text-ink-3">
          {l.sku} × {l.qty}
        </li>
      ))}
      {!!more && <li className="px-1 text-[11.5px] text-muted">+{more} more</li>}
    </ul>
  );
}

/** Cards carry a stripe in their column's colour (`--stage` on the column); stuck cards turn red (amber for pre-order hold). */
const cardClass =
  "relative overflow-hidden rounded-xl border bg-surface p-3 pl-3.5 text-sm shadow-[0_1px_2px_rgba(24,24,27,0.04)] transition-[border-color,box-shadow,transform] hover:-translate-y-px hover:shadow-[0_4px_12px_-4px_rgba(24,24,27,0.12)] focus-within:border-zinc-400 motion-reduce:hover:translate-y-0 before:absolute before:inset-y-0 before:left-0 before:w-1";

function cardTone(stuck: boolean, tone: "red" | "amber" | null, calm: string) {
  if (!stuck) return cx(calm, "before:bg-[var(--stage)] hover:border-zinc-300");
  return tone === "amber"
    ? "border-amber-300 bg-[linear-gradient(180deg,#ffffff_55%,#fffaf0)] before:bg-amber-400 hover:border-amber-400"
    : "border-red-300 bg-[linear-gradient(180deg,#ffffff_55%,#fff6f6)] shadow-[0_0_0_3px_rgba(220,38,38,0.07)] before:bg-red-500 hover:border-red-400";
}

function AgeText({ hours, stuck, tone }: { hours: number; stuck: boolean; tone: "red" | "amber" | null }) {
  return (
    <span className={cx("tabular shrink-0 text-xs", stuck ? (tone === "amber" ? "font-semibold text-[#8a5300]" : "font-semibold text-[#a1231f]") : "text-muted")} title="Time in this column">
      {hoursWords(hours)}
    </span>
  );
}

export function OrderCard({ card, canSend }: { card: KanbanOrderCard; canSend: boolean }) {
  const shownUnits = card.skus.reduce((a, s) => a + s.qty, 0);
  const flag = storeFlag(card.storeId);
  return (
    <li className={cx(cardClass, cardTone(card.stuck, card.stuckTone, "border-line"))}>
      <div className="flex items-center justify-between gap-2">
        <div className="flex min-w-0 items-center gap-1.5">
          <Link
            href={`/orders/${card.id}`}
            className="truncate font-mono font-semibold text-ink after:absolute after:inset-0 after:rounded-xl after:content-[''] focus-visible:outline-none focus-visible:after:outline-2 focus-visible:after:outline-offset-2 focus-visible:after:outline-accent"
            aria-label={`${flag} order ${card.orderNumber}${card.stuck ? ", stuck" : ""}`}
          >
            {card.orderNumber}
          </Link>
          <Badge tone={card.storeId === "me" ? "blue" : "dark"} title={card.storeId === "me" ? "ME store (UAE)" : card.storeId === "ksa" ? "KSA store (Saudi Arabia)" : undefined}>
            {flag}
          </Badge>
        </div>
        <AgeText hours={card.ageHours} stuck={card.stuck} tone={card.stuckTone} />
      </div>
      {card.skus.length ? <Skus skus={card.skus} more={Math.max(0, card.itemCount - shownUnits) || undefined} /> : <p className="mt-1 line-clamp-2 text-xs text-muted">{card.items}</p>}
      {card.awb && (
        <p className="mt-2 text-xs text-muted">
          AWB <span className="font-mono text-ink-3">{card.awb}</span>
        </p>
      )}
      {card.stuck ? <StuckLine reason={card.stuckReason} tone={card.stuckTone} /> : card.late ? <p className="mt-2 text-xs font-medium text-[#a1231f]">Late</p> : null}
      {canSend && card.stage === "ready" && (
        <div className="relative z-10 mt-2">
          <SendOneButton orderId={card.id} orderNumber={card.orderNumber} storeId={card.storeId} />
        </div>
      )}
    </li>
  );
}

export function TaskCard({ card, docs, canSend }: { card: KanbanTaskCard; docs: CardDoc[]; canSend: boolean }) {
  // Delivery status only matters until ALEX has answered: cards in New and Sent to ALEX.
  const n = card.stage === "new" || card.stage === "sent_to_alex" ? notifyText(card.stage, card.notifyStatus) : null;
  const flag = storeFlag(card.storeId);
  return (
    <li className={cx(cardClass, cardTone(card.stuck, card.stuckTone, "border-accent-line"))}>
      <div className="flex items-center justify-between gap-2">
        <div className="flex min-w-0 items-center gap-1.5">
          <span className="font-mono font-semibold text-accent-dark">{card.code}</span>
          <Badge tone="violet">
            <Bot className="size-3" aria-hidden="true" strokeWidth={2} />
            Task
          </Badge>
          <Badge tone={card.storeId === "me" ? "blue" : "dark"}>{flag}</Badge>
        </div>
        <AgeText hours={card.ageHours} stuck={card.stuck} tone={card.stuckTone} />
      </div>
      <div className="mt-1.5">
        <OpenTaskButton taskId={card.id} code={card.code} title={card.title} />
      </div>
      <Skus skus={card.lines.slice(0, 5)} more={card.lines.length > 5 ? card.lines.length - 5 : undefined} />
      {card.awb && (
        <p className="mt-2 text-xs text-muted">
          AWB <span className="font-mono text-ink-3">{card.awb}</span>
        </p>
      )}
      {n && (
        <p className="mt-2">
          <Badge tone={n.tone}>{n.text}</Badge>
        </p>
      )}
      {card.resultNote && (
        // ALEX's note is data: plain text, clipped.
        <p className="mt-2 line-clamp-2 break-words text-xs text-ink-3" title={card.resultNote}>
          <span className="font-medium">ALEX:</span> {card.resultNote}
        </p>
      )}
      {docs.length > 0 && (
        <ul className="relative z-10 mt-2 space-y-0.5" aria-label="Files from ALEX">
          {docs.slice(0, 3).map((d) => (
            <li key={d.id} className="min-w-0">
              <a href={d.url} download className="inline-flex max-w-full items-center gap-1 text-xs font-medium text-link hover:underline">
                <FileDown className="size-3.5 shrink-0" aria-hidden="true" strokeWidth={1.75} />
                <span className="truncate">{d.filename}</span>
              </a>
            </li>
          ))}
          {docs.length > 3 && <li className="text-xs text-muted">+{docs.length - 3} more files</li>}
        </ul>
      )}
      {card.stuck && <StuckLine reason={card.stuckReason} tone={card.stuckTone} />}
      {canSend && card.stage === "sent_to_alex" && card.notifyStatus === "failed" && (
        <div className="mt-2">
          <RetrySendButton taskId={card.id} code={card.code} />
        </div>
      )}
    </li>
  );
}

// ------------------------------------------------------------------ columns

function ColumnCards({ col, canSend, docs }: { col: BoardColumnView; canSend: boolean; docs: Map<string, CardDoc[]> }) {
  const render = (c: BoardColumnView["shown"][number]) =>
    c.type === "order" ? <OrderCard key={`o-${c.id}`} card={c} canSend={canSend} /> : <TaskCard key={`t-${c.id}`} card={c} docs={docs.get(c.id) ?? []} canSend={canSend} />;
  const first = col.shown.slice(0, COLUMN_FIRST);
  const rest = col.shown.slice(COLUMN_FIRST);
  return (
    <div className="quiet-scroll min-h-0 flex-1 overflow-y-auto p-2">
      {col.shown.length === 0 ? (
        <p className="px-2 py-6 text-center text-xs text-muted">Nothing here</p>
      ) : (
        <>
          <ol className="space-y-2">{first.map(render)}</ol>
          {rest.length > 0 && (
            <details className="mt-2">
              <summary className="cursor-pointer rounded-lg px-2 py-1.5 text-xs font-medium text-link hover:bg-hover focus-visible:outline-2 focus-visible:outline-accent">Show {rest.length} more</summary>
              <ol className="mt-2 space-y-2">{rest.map(render)}</ol>
            </details>
          )}
          {col.hidden > 0 && <p className="mt-2 px-2 text-xs text-muted">{col.hidden} more not shown. Use search or “Stuck only” to find them.</p>}
        </>
      )}
    </div>
  );
}

function StuckBadge({ n, amber }: { n: number; amber: boolean }) {
  return (
    <span
      title="Cards stuck in this column"
      className={cx(
        "tabular inline-flex items-center gap-1.5 whitespace-nowrap rounded-full px-2 py-0.5 text-[11.5px] font-bold leading-4",
        amber ? "bg-amber-400 text-amber-950 shadow-[0_2px_8px_-2px_rgba(245,158,11,0.7)]" : "bg-red-600 text-white shadow-[0_2px_8px_-2px_rgba(220,38,38,0.7)]",
      )}
    >
      <span aria-hidden="true" className="relative flex size-1.5">
        <span className={cx("absolute inline-flex size-full animate-ping rounded-full opacity-75", amber ? "bg-amber-950" : "bg-white")} />
        <span className={cx("relative inline-flex size-1.5 rounded-full", amber ? "bg-amber-950" : "bg-white")} />
      </span>
      {n} stuck
    </span>
  );
}

export function BoardColumns({ columns, filtered, canSend, docs, hideAlexWords }: { columns: BoardColumnView[]; filtered: boolean; canSend: boolean; docs: Map<string, CardDoc[]>; hideAlexWords: boolean }) {
  return (
    <div role="region" aria-label="Board columns. Scroll sideways to see every stage." tabIndex={0} className="quiet-scroll -mx-1 flex snap-x snap-mandatory gap-3 overflow-x-auto px-1 pb-3 focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-accent sm:snap-none">
      {columns.map((col) => {
        const help = hideAlexWords && (col.stage === "ready" || col.stage === "sent_to_alex") ? (col.stage === "ready" ? "Paid and checked. Needs an AWB." : "The AWB is being created.") : col.help;
        const headId = `col-${col.stage}`;
        const step = KANBAN_META[col.stage].order + 1;
        const canStick = col.stage !== "delivered";
        return (
          <section
            key={col.stage}
            aria-labelledby={headId}
            style={{ "--stage": STAGE_HEX[col.stage] } as React.CSSProperties}
            className="flex max-h-[max(26rem,calc(100dvh-13rem))] w-[min(19rem,84vw)] shrink-0 snap-start flex-col overflow-hidden rounded-xl border border-line bg-pane"
          >
            <header className="sticky top-0 z-20 border-b border-line-2 bg-[color-mix(in_srgb,var(--stage)_7%,var(--color-pane))] px-3 pb-2 pt-0">
              <div aria-hidden="true" className="-mx-3 mb-2.5 h-1 bg-[var(--stage)]" />
              <div className="flex items-center justify-between gap-2">
                <h2 id={headId} className="flex min-w-0 items-center gap-2 text-[13.5px] font-semibold text-ink">
                  <span aria-hidden="true" className="tabular inline-flex size-5 shrink-0 items-center justify-center rounded-md bg-[var(--stage)] text-[11px] font-bold text-white">
                    {col.stage === "exception" ? "!" : step}
                  </span>
                  <span className="truncate">{col.label}</span>
                </h2>
                <div className="flex shrink-0 items-center gap-1.5">
                  {col.matchingStuck > 0 ? (
                    <StuckBadge n={col.matchingStuck} amber={col.stage === "preorder_hold"} />
                  ) : (
                    canStick &&
                    col.matching > 0 && (
                      <span title="Nothing stuck in this column" className="inline-flex items-center gap-1 rounded-full bg-[#e6f6ec] px-1.5 py-0.5 text-[11px] font-semibold leading-4 text-[#17663a]">
                        <CheckCircle2 aria-hidden="true" className="size-3" strokeWidth={2.25} />0 stuck
                      </span>
                    )
                  )}
                  <Count n={col.matching} tone="neutral" label={filtered ? `matching cards (of ${col.total})` : "cards"} />
                </div>
              </div>
              <p className="mt-1 line-clamp-2 text-[11.5px] leading-snug text-muted">{help}</p>
              {filtered && col.matching !== col.total && <p className="mt-0.5 text-[11px] text-subtle">{col.total} in total</p>}
            </header>
            <ColumnCards col={col} canSend={canSend} docs={docs} />
          </section>
        );
      })}
    </div>
  );
}
