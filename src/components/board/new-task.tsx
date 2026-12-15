"use client";
/**
 * "New task card" (openclaw.send): a form for work the team gives to ALEX, e.g. "Create AWB for
 * a free item (FOC)". The browser checks the form first (task-rules.ts validateTaskForm); the
 * server action createTaskAction checks everything again, encrypts the recipient and, with
 * "Create and send to ALEX", sends the card to ALEX right away.
 *
 * Error messages name the field only and never repeat the recipient's details.
 */
import { useEffect, useId, useRef, useState, useTransition } from "react";
import { Minus, Plus, Send, X } from "lucide-react";
import { createTaskAction } from "@/app/actions/ops-tasks";
import type { ActionResult } from "@/components/action-form";
import { btn, cx, input, label } from "@/components/ui";
import { TASK_INSTRUCTION_MAX, TASK_LINES_MAX, TASK_TITLE_MAX, validateTaskForm, type TaskFormError, type TaskFormField, type TaskFormValues } from "./task-rules";

export interface NewTaskStore {
  id: string;
  label: string;
  /** Carriers that ship for this store ("smsa" | "geohaul"). */
  carriers: ("smsa" | "geohaul")[];
}

const CARRIER_LABEL = { smsa: "SMSA", geohaul: "GeoHaul" } as const;
const EMPTY_RECIPIENT = { name: "", phone: "", address: "", city: "", country: "" };

export function NewTaskButton({ stores, defaultStore }: { stores: NewTaskStore[]; defaultStore: string | null }) {
  const [open, setOpen] = useState(false);
  const [n, setN] = useState(0);
  const [last, setLast] = useState<ActionResult>(null);
  const btnRef = useRef<HTMLButtonElement>(null);
  if (!stores.length) return null;
  return (
    <div className="flex flex-col items-start gap-1 sm:items-end">
      <button ref={btnRef} type="button" className={btn.primary} onClick={() => setOpen(true)} aria-haspopup="dialog">
        <Plus className="size-4" aria-hidden="true" strokeWidth={1.9} />
        New task card
      </button>
      {last?.message && (
        <p role="status" aria-live="polite" className={cx("max-w-[30rem] text-xs sm:text-right", last.ok ? "text-emerald-800" : "text-red-800")}>
          {last.message}
        </p>
      )}
      {open && (
        <NewTaskDialog
          key={n}
          stores={stores}
          defaultStore={defaultStore && stores.some((s) => s.id === defaultStore) ? defaultStore : stores[0].id}
          onClose={(r) => {
            setOpen(false);
            if (r) {
              setLast(r);
              setN((x) => x + 1);
            }
            requestAnimationFrame(() => btnRef.current?.focus());
          }}
        />
      )}
    </div>
  );
}

function NewTaskDialog({ stores, defaultStore, onClose }: { stores: NewTaskStore[]; defaultStore: string; onClose: (r: ActionResult) => void }) {
  const ref = useRef<HTMLDialogElement>(null);
  const uid = useId();
  const id = (f: string) => `${uid}-${f}`;
  const [store, setStore] = useState(defaultStore);
  const [kind, setKind] = useState<"foc_awb" | "other">("foc_awb");
  const [lines, setLines] = useState<{ key: number; sku: string; qty: string }[]>([{ key: 0, sku: "", qty: "1" }]);
  const nextKey = useRef(1);
  const [errors, setErrors] = useState<TaskFormError[]>([]);
  const [result, setResult] = useState<ActionResult>(null);
  const [pending, start] = useTransition();
  const [title, setTitle] = useState("");
  const [instruction, setInstruction] = useState("");

  const carriers = stores.find((s) => s.id === store)?.carriers ?? [];
  const err = (f: TaskFormField) => errors.find((e) => e.field === f)?.message;
  const describe = (f: TaskFormField) => (err(f) ? id(`err-${f}`) : undefined);

  useEffect(() => {
    const d = ref.current;
    if (d && !d.open) d.showModal();
  }, []);

  const close = () => {
    ref.current?.close();
    onClose(result?.ok ? result : null);
  };

  const onSubmit = (e: React.FormEvent<HTMLFormElement>) => {
    e.preventDefault();
    const form = e.currentTarget;
    const submitter = (e.nativeEvent as SubmitEvent).submitter as HTMLButtonElement | null;
    const fd = new FormData(form);
    fd.set("push", submitter?.value === "1" ? "1" : "0");
    const values: TaskFormValues = {
      kind,
      store,
      title,
      instruction,
      carrier: String(fd.get("carrier") ?? ""),
      lines: lines.map((l) => ({ sku: l.sku, qty: l.qty })),
      recipient: {
        name: String(fd.get("recipient_name") ?? ""),
        phone: String(fd.get("recipient_phone") ?? ""),
        address: String(fd.get("recipient_address") ?? ""),
        city: String(fd.get("recipient_city") ?? ""),
        country: String(fd.get("recipient_country") ?? ""),
      },
    };
    const found = validateTaskForm(values, stores.map((s) => s.id));
    setErrors(found);
    setResult(null);
    if (found.length) {
      requestAnimationFrame(() => document.getElementById(id("errors"))?.focus());
      return;
    }
    start(async () => {
      try {
        const r = await createTaskAction(null, fd);
        setResult(r);
        if (r?.ok) {
          ref.current?.close();
          onClose(r);
        }
      } catch {
        setResult({ ok: false, message: "Could not reach the server. Nothing was saved. Try again." });
      }
    });
  };

  const field = (f: TaskFormField) => ({ "aria-invalid": err(f) ? true : undefined, "aria-describedby": describe(f) });
  const fieldError = (f: TaskFormField) =>
    err(f) ? (
      <p id={id(`err-${f}`)} className="mt-1 text-xs text-red-800">
        {err(f)}
      </p>
    ) : null;

  return (
    <dialog
      ref={ref}
      aria-labelledby={id("title")}
      onCancel={(e) => {
        e.preventDefault();
        close();
      }}
      className="m-auto w-[min(680px,calc(100vw-1.5rem))] max-w-none rounded-2xl border border-line bg-surface p-0 text-ink shadow-2xl backdrop:bg-black/30"
    >
      <form onSubmit={onSubmit} noValidate className="flex max-h-[min(90dvh,880px)] flex-col">
        <header className="flex items-start justify-between gap-3 border-b border-line-2 px-5 py-4">
          <div className="min-w-0">
            <h2 id={id("title")} className="text-[17px] font-semibold leading-tight text-ink">
              New task card
            </h2>
            <p className="mt-0.5 text-xs text-muted">Work for ALEX that is not a Shopify order, e.g. an AWB for a free item.</p>
          </div>
          <button type="button" onClick={close} className={btn.icon} aria-label="Close">
            <X className="size-4" aria-hidden="true" />
          </button>
        </header>

        <div className="quiet-scroll min-h-0 flex-1 space-y-4 overflow-y-auto px-5 py-4 text-sm">
          {errors.length > 0 && (
            <div id={id("errors")} tabIndex={-1} role="alert" className="rounded-lg border border-red-200 bg-[#fdecec] p-3 text-[#a1231f] focus:outline-none">
              <p className="font-medium">Please fix {errors.length === 1 ? "this" : `these ${errors.length} things`}:</p>
              <ul className="mt-1 list-disc pl-5 text-xs">
                {errors.map((e, i) => (
                  <li key={`${e.field}-${i}`}>{e.message}</li>
                ))}
              </ul>
            </div>
          )}

          <fieldset>
            <legend className={label}>Type of task</legend>
            <div className="mt-1 flex flex-wrap gap-2">
              {(
                [
                  ["foc_awb", "Create AWB for a free item (FOC)"],
                  ["other", "Other task"],
                ] as const
              ).map(([v, text]) => (
                <label key={v} className={cx("inline-flex cursor-pointer items-center gap-2 rounded-lg border px-3 py-2 text-sm", kind === v ? "border-accent-line bg-accent-soft/50" : "border-line")}>
                  <input type="radio" name="kind" value={v} checked={kind === v} onChange={() => setKind(v)} className="accent-accent" />
                  {text}
                </label>
              ))}
            </div>
          </fieldset>

          <div className="grid gap-3 sm:grid-cols-2">
            <div>
              <label htmlFor={id("store")} className={label}>
                Store
              </label>
              <select id={id("store")} name="store" className={cx(input, "mt-1")} value={store} onChange={(e) => setStore(e.target.value)} {...field("store")}>
                {stores.map((s) => (
                  <option key={s.id} value={s.id}>
                    {s.label}
                  </option>
                ))}
              </select>
              {fieldError("store")}
            </div>
            <div>
              <label htmlFor={id("carrier")} className={label}>
                Carrier
              </label>
              <select id={id("carrier")} name="carrier" className={cx(input, "mt-1")} defaultValue="" key={store} {...field("carrier")}>
                <option value="">Let ALEX choose</option>
                {carriers.map((c) => (
                  <option key={c} value={c}>
                    {CARRIER_LABEL[c]}
                  </option>
                ))}
              </select>
              {fieldError("carrier")}
            </div>
          </div>

          <div>
            <label htmlFor={id("t")} className={label}>
              Title (required)
            </label>
            <input id={id("t")} name="title" className={cx(input, "mt-1")} value={title} onChange={(e) => setTitle(e.target.value)} maxLength={TASK_TITLE_MAX} placeholder="e.g. FOC for influencer – 1 bottle washer" required {...field("title")} />
            {fieldError("title")}
          </div>

          <div>
            <label htmlFor={id("i")} className={label}>
              Instruction for ALEX
            </label>
            <textarea id={id("i")} name="instruction" rows={3} className={cx(input, "mt-1 resize-y")} value={instruction} onChange={(e) => setInstruction(e.target.value)} maxLength={TASK_INSTRUCTION_MAX} placeholder="e.g. Create AWB for FOC. Ship today." {...field("instruction")} />
            <div className="flex justify-between gap-2">
              {fieldError("instruction")}
              <span className="tabular ml-auto text-[11px] text-subtle">
                {instruction.length}/{TASK_INSTRUCTION_MAX}
              </span>
            </div>
          </div>

          <fieldset>
            <legend className={label}>SKUs and quantities{kind === "foc_awb" ? " (at least one)" : ""}</legend>
            <ul className="mt-1 space-y-2">
              {lines.map((l, i) => (
                <li key={l.key} className="flex items-start gap-2">
                  <div className="min-w-0 flex-1">
                    <label htmlFor={id(`sku-${l.key}`)} className="sr-only">
                      SKU, line {i + 1}
                    </label>
                    <input
                      id={id(`sku-${l.key}`)}
                      name="sku"
                      className={cx(input, "font-mono uppercase placeholder:normal-case placeholder:font-sans")}
                      value={l.sku}
                      onChange={(e) => setLines((xs) => xs.map((x) => (x.key === l.key ? { ...x, sku: e.target.value } : x)))}
                      placeholder="SKU, e.g. FDM-0001"
                      autoCapitalize="characters"
                      spellCheck={false}
                      maxLength={64}
                      {...field(`sku-${i}`)}
                    />
                    {fieldError(`sku-${i}`)}
                  </div>
                  <div className="w-24 shrink-0">
                    <label htmlFor={id(`qty-${l.key}`)} className="sr-only">
                      Quantity, line {i + 1}
                    </label>
                    <input
                      id={id(`qty-${l.key}`)}
                      name="qty"
                      type="number"
                      inputMode="numeric"
                      min={1}
                      max={999}
                      step={1}
                      className={cx(input, "tabular")}
                      value={l.qty}
                      onChange={(e) => setLines((xs) => xs.map((x) => (x.key === l.key ? { ...x, qty: e.target.value } : x)))}
                      {...field(`qty-${i}`)}
                    />
                    {fieldError(`qty-${i}`)}
                  </div>
                  <button type="button" className={btn.icon} onClick={() => setLines((xs) => (xs.length > 1 ? xs.filter((x) => x.key !== l.key) : [{ key: nextKey.current++, sku: "", qty: "1" }]))} aria-label={`Remove line ${i + 1}`}>
                    <Minus className="size-4" aria-hidden="true" />
                  </button>
                </li>
              ))}
            </ul>
            {fieldError("lines")}
            {lines.length < TASK_LINES_MAX && (
              <button type="button" className={cx(btn.small, "mt-2")} onClick={() => setLines((xs) => [...xs, { key: nextKey.current++, sku: "", qty: "1" }])}>
                <Plus className="size-3.5" aria-hidden="true" />
                Add a SKU
              </button>
            )}
          </fieldset>

          <fieldset className="rounded-lg border border-line p-3">
            <legend className="px-1 text-xs font-medium text-muted">Recipient{kind === "foc_awb" ? " (required for an AWB)" : " (optional)"}</legend>
            <div className="grid gap-3 sm:grid-cols-2">
              {(
                [
                  ["name", "Name", "text"],
                  ["phone", "Phone", "tel"],
                  ["address", "Address", "text"],
                  ["city", "City", "text"],
                  ["country", "Country", "text"],
                ] as const
              ).map(([k, text, type]) => (
                <div key={k} className={k === "address" ? "sm:col-span-2" : undefined}>
                  <label htmlFor={id(`r-${k}`)} className={label}>
                    {text}
                  </label>
                  <input id={id(`r-${k}`)} name={`recipient_${k}`} type={type} autoComplete="off" className={cx(input, "mt-1")} defaultValue={EMPTY_RECIPIENT[k]} maxLength={k === "address" ? 300 : 100} {...field(`recipient_${k}`)} />
                  {fieldError(`recipient_${k}`)}
                </div>
              ))}
            </div>
            <p className="mt-2 text-[11px] leading-relaxed text-subtle">
              Saved encrypted and wiped 30 days after the task closes or is delivered. ALEX reads them through its own secure login; they are never put in the message to ALEX.
            </p>
          </fieldset>

          <p className="rounded-lg border border-accent-line bg-accent-soft/50 p-3 text-xs leading-relaxed text-ink-3">
            <strong className="text-ink">What ALEX receives in the message:</strong> the task code, store, title, SKUs and your instruction, and a link to read the task. ALEX creates the AWB with its own tools and reports it back here.
          </p>
        </div>

        <footer className="flex flex-wrap items-center justify-end gap-2 border-t border-line-2 px-5 py-3">
          {/* In the footer, not at the end of the scrolling body, so it is seen right where the button was pressed. */}
          {result && !result.ok && (
            <p role="alert" className="w-full rounded-lg border border-red-200 bg-[#fdecec] px-3 py-2 text-sm text-[#a1231f]">
              {result.message}
            </p>
          )}
          <button type="button" onClick={close} className={btn.ghost}>
            Cancel
          </button>
          <button type="submit" name="push" value="0" className={btn.secondary} disabled={pending}>
            Save as New
          </button>
          <button type="submit" name="push" value="1" className={btn.primary} disabled={pending} aria-busy={pending}>
            <Send className="size-4" aria-hidden="true" strokeWidth={1.9} />
            {pending ? "Working…" : "Create and send to ALEX"}
          </button>
        </footer>
      </form>
    </dialog>
  );
}
