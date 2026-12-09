import Link from "next/link";
import { Fragment } from "react";

/**
 * Minimal, safe renderer for Alex output: paragraphs, "- " bullets, **bold**, _italic_ and
 * links. Only in-app links (starting with "/") become anchors; anything else is shown as
 * text. No HTML is ever injected.
 */
function inline(text: string, key: string) {
  const parts: React.ReactNode[] = [];
  const re = /\[([^\]]+)\]\(([^)\s]+)\)|\*\*([^*]+)\*\*|_([^_]+)_/g;
  let last = 0;
  let m: RegExpExecArray | null;
  let i = 0;
  while ((m = re.exec(text))) {
    if (m.index > last) parts.push(text.slice(last, m.index));
    if (m[1]) {
      const href = m[2];
      parts.push(
        href.startsWith("/") && !href.startsWith("//") ? (
          <Link key={`${key}-${i++}`} href={href} className="font-medium text-teal underline decoration-teal/40 underline-offset-2 hover:decoration-teal">
            {m[1]}
          </Link>
        ) : (
          <span key={`${key}-${i++}`}>{m[1]}</span>
        ),
      );
    } else if (m[3]) parts.push(<strong key={`${key}-${i++}`}>{m[3]}</strong>);
    else if (m[4]) parts.push(<em key={`${key}-${i++}`}>{m[4]}</em>);
    last = m.index + m[0].length;
  }
  if (last < text.length) parts.push(text.slice(last));
  return parts;
}

export function Markdown({ text, className }: { text: string; className?: string }) {
  const blocks: React.ReactNode[] = [];
  let list: string[] = [];
  const flush = (k: number) => {
    if (list.length) {
      blocks.push(
        <ul key={`ul-${k}`} className="my-1 list-disc space-y-0.5 pl-5">
          {list.map((l, j) => (
            <li key={j}>{inline(l, `li-${k}-${j}`)}</li>
          ))}
        </ul>,
      );
      list = [];
    }
  };
  text.split("\n").forEach((line, k) => {
    const t = line.trimEnd();
    if (/^\s*[-*•]\s+/.test(t)) list.push(t.replace(/^\s*[-*•]\s+/, ""));
    else {
      flush(k);
      if (t.trim() === "") blocks.push(<Fragment key={`sp-${k}`} />);
      else if (/^#{1,4}\s/.test(t)) blocks.push(<p key={k} className="mt-2 font-semibold">{inline(t.replace(/^#{1,4}\s/, ""), `h-${k}`)}</p>);
      else blocks.push(<p key={k} className="my-1">{inline(t, `p-${k}`)}</p>);
    }
  });
  flush(9999);
  return <div className={className}>{blocks}</div>;
}
