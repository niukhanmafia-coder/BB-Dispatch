/**
 * Conservative estimate of a GraphQL Admin document's REQUESTED query cost, which Shopify
 * checks before running it against the 1,000-point single-query limit
 * (https://shopify.dev/docs/apps/build/apis/graphql-admin/rate-limits: scalars 0, objects 1,
 * connections sized by first/last, mutations 10). Connections are counted as
 * 2 + first × node cost and every selection with sub-fields as 1 — an upper bound, because
 * `nodes`/`pageInfo` wrappers are counted as objects too.
 */
export const SHOPIFY_SINGLE_QUERY_LIMIT = 1000;

export function estimateQueryCost(doc: string, vars: Record<string, number> = {}): number {
  const src = doc.slice(doc.indexOf("{"));
  let pos = 0;
  const ws = () => {
    while (pos < src.length && /\s/.test(src[pos])) pos++;
  };
  const selection = (): number => {
    pos++;
    let total = 0;
    for (;;) {
      ws();
      if (pos >= src.length) throw new Error("unbalanced selection");
      if (src[pos] === "}") return pos++, total;
      // Inline fragment (`... on Order { … }`): costs what its fields cost.
      const frag = /^\.\.\.\s*on\s+[A-Za-z_]\w*\s*/.exec(src.slice(pos));
      if (frag) {
        pos += frag[0].length;
        if (src[pos] === "{") total += selection();
        continue;
      }
      const name = /^[A-Za-z_]\w*/.exec(src.slice(pos))?.[0];
      if (!name) throw new Error(`cannot parse at ${src.slice(pos, pos + 20)}`);
      pos += name.length;
      ws();
      let first: number | null = null;
      if (src[pos] === "(") {
        const end = src.indexOf(")", pos);
        const args = src.slice(pos, end);
        const lit = /\b(?:first|last):\s*(\d+)/.exec(args);
        const v = /\b(?:first|last):\s*\$(\w+)/.exec(args);
        // nodes(ids: $ids): one object per id (the caller passes the number of ids).
        const ids = /\bids:\s*\$(\w+)/.exec(args);
        if (lit) first = Number(lit[1]);
        else if (v) first = vars[v[1]] ?? 250;
        else if (ids) first = vars[ids[1]] ?? 250;
        pos = end + 1;
        ws();
      }
      if (src[pos] === "{") {
        const child = selection();
        total += first !== null ? 2 + first * child : 1 + child;
      }
    }
  };
  return selection() + (/^\s*mutation/.test(doc) ? 10 : 0);
}

/** Largest page size whose estimated requested cost stays under `limit` (at least 1). */
export function maxPageSizeFor(doc: string, variable: string, limit: number, cap = 50): number {
  let n = 1;
  while (n < cap && estimateQueryCost(doc, { [variable]: n + 1 }) < limit) n++;
  return n;
}
