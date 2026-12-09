import Link from "next/link";
import { Fragment } from "react";

/**
 * Minimal, safe renderer for Alex output: paragraphs, "- " bullets, **bold**, _italic_ and
 * links. Only in-app links (starting with "/") become anchors; anything else is shown as
 * text. No HTML is ever injected.
 */
function inline(text: string, key: string) {
  const parts: React.ReactNode[] = [];
  const re = /\[([^\]]+)\]\(([^)\s]+)\)|\*\*([^*]+)\*\*|_([^_]+)_|`([^`]+)`/g;
  let last = 0;
  let m: RegExpExecArray | null;
  let i = 0;
  while ((m = re.exec(text))) {
    if (m.index > last) parts.push(text.slice(last, m.index));
    if (m[1]) {
      const href = m[2];
      parts.push(
        href.startsWith("/") && !href.startsWith("//") ? (
          <Link key={`${key}-${i++}`} href={href} className="font-medium text-link hover:underline">
            {m[1]}
          </Link>
        ) : (
          <span key={`${key}-${i++}`}>{m[1]}</span>
        ),
      );
    } else if (m[3]) parts.push(<strong key={`${key}-${i++}`}>{m[3]}</strong>);
    else if (m[4]) parts.push(<em key={`${key}-${i++}`}>{m[4]}</em>);
    else if (m[5]) parts.push(<code key={`${key}-${i++}`} className="rounded bg-chip px-1 py-0.5 font-mono text-[0.88em]">{m[5]}</code>);
    last = m.index + m[0].length;
  }
  if (last < text.length) parts.push(text.slice(last));
  return parts;
}

const SEP = /^\s*\|?\s*:?-{2,}:?\s*(\|\s*:?-{2,}:?\s*)*\|?\s*$/;
const cells = (row: string) =>
  row
    .trim()
    .replace(/^\|/, "")
    .replace(/\|$/, "")
    .split("|")
    .map((c) => c.trim());

function Table({ rows, k }: { rows: string[]; k: number }) {
  const head = cells(rows[0]);
  const align = cells(rows[1]).map((c) => (c.endsWith(":") ? (c.startsWith(":") ? "center" : "right") : "left") as "left" | "right" | "center");
  const body = rows.slice(2).map(cells);
  const cls = (i: number) => (align[i] === "right" ? "text-right" : align[i] === "center" ? "text-center" : "text-left");
  return (
    <div className="my-3 overflow-x-auto rounded-xl border border-line bg-surface">
      <table className="w-full text-[14px]">
        <thead>
          <tr>
            {head.map((h, i) => (
              <th key={i} scope="col" className={`whitespace-nowrap border-b border-line px-3.5 py-2 text-xs font-medium text-muted ${cls(i)}`}>
                {inline(h, `th-${k}-${i}`)}
              </th>
            ))}
          </tr>
        </thead>
        <tbody>
          {body.map((r, j) => (
            <tr key={j}>
              {head.map((_, i) => (
                <td key={i} className={`border-t border-line-2 px-3.5 py-2.5 align-top ${i === 0 ? "font-medium text-ink" : ""} ${cls(i)}`}>
                  {inline(r[i] ?? "", `td-${k}-${j}-${i}`)}
                </td>
              ))}
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}

export function Markdown({ text, className }: { text: string; className?: string }) {
  const blocks: React.ReactNode[] = [];
  let list: string[] = [];
  const flush = (k: number) => {
    if (list.length) {
      blocks.push(
        <ul key={`ul-${k}`} className="my-2 list-disc space-y-1 pl-5 marker:text-subtle">
          {list.map((l, j) => (
            <li key={j}>{inline(l, `li-${k}-${j}`)}</li>
          ))}
        </ul>,
      );
      list = [];
    }
  };
  const lines = text.split("\n");
  for (let k = 0; k < lines.length; k++) {
    const t = lines[k].trimEnd();
    // Pipe table: header row, separator row, then body rows.
    if (t.includes("|") && k + 1 < lines.length && SEP.test(lines[k + 1])) {
      flush(k);
      const rows = [t, lines[k + 1]];
      let j = k + 2;
      while (j < lines.length && lines[j].includes("|") && lines[j].trim() !== "") rows.push(lines[j++]);
      blocks.push(<Table key={`t-${k}`} rows={rows} k={k} />);
      k = j - 1;
      continue;
    }
    if (/^\s*[-*•]\s+/.test(t)) list.push(t.replace(/^\s*[-*•]\s+/, ""));
    else {
      flush(k);
      if (t.trim() === "") blocks.push(<Fragment key={`sp-${k}`} />);
      else if (/^#{1,4}\s/.test(t)) blocks.push(<p key={k} className="mb-1 mt-3 font-semibold text-ink">{inline(t.replace(/^#{1,4}\s/, ""), `h-${k}`)}</p>);
      else blocks.push(<p key={k} className="my-1.5">{inline(t, `p-${k}`)}</p>);
    }
  }
  flush(9999);
  return <div className={className}>{blocks}</div>;
}
