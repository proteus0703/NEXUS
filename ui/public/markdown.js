// @ts-check
// A small Markdown subset for conversation text. Pure: it turns a string into plain data (blocks and runs of text) and never
// produces markup, so whatever an agent writes can only ever become text nodes. Links and HTML are deliberately left as text.

/** @typedef {{ type: "text" | "code" | "strong" | "em", text: string }} Inline */
/** @typedef {{ type: "p" | "quote", inline: Inline[] }} TextBlock */
/** @typedef {{ type: "h", level: number, inline: Inline[] }} HeadingBlock */
/** @typedef {{ type: "ul" | "ol", items: Inline[][] }} ListBlock */
/** @typedef {{ type: "code", lang: string, text: string }} CodeBlock */
/** @typedef {TextBlock | HeadingBlock | ListBlock | CodeBlock} Block */

const LIMIT = 20_000;
const INLINE = /`[^`\n]+`|\*\*[^*\n]+\*\*|\*[^*\s](?:[^*\n]*[^*\s])?\*/g;

/** @param {string} text @returns {Inline[]} */
export function parseInline(text) {
  /** @type {Inline[]} */
  const out = [];
  let at = 0;
  for (const m of text.matchAll(INLINE)) {
    const token = m[0];
    const start = m.index ?? 0;
    if (start > at) out.push({ type: "text", text: text.slice(at, start) });
    if (token.startsWith("`")) out.push({ type: "code", text: token.slice(1, -1) });
    else if (token.startsWith("**")) out.push({ type: "strong", text: token.slice(2, -2) });
    else out.push({ type: "em", text: token.slice(1, -1) });
    at = start + token.length;
  }
  if (at < text.length) out.push({ type: "text", text: text.slice(at) });
  return out;
}

/** @param {string} source @returns {Block[]} */
export function parseMarkdown(source) {
  const lines = String(source).slice(0, LIMIT).split(/\r?\n/);
  /** @type {Block[]} */
  const blocks = [];
  /** @type {{ type: "p" | "quote", lines: string[] } | null} */
  let para = null;
  /** @type {ListBlock | null} */
  let list = null;
  const flush = () => {
    if (para) blocks.push({ type: para.type, inline: parseInline(para.lines.join(" ")) });
    if (list) blocks.push(list);
    para = null;
    list = null;
  };
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i] ?? "";
    const fence = /^```\s*([A-Za-z0-9+#._-]{0,20})/.exec(line);
    if (fence) {
      flush();
      /** @type {string[]} */
      const code = [];
      while (++i < lines.length && !(lines[i] ?? "").startsWith("```")) code.push(lines[i] ?? "");
      blocks.push({ type: "code", lang: fence[1] ?? "", text: code.join("\n") });
      continue;
    }
    if (line.trim() === "") { flush(); continue; }
    const heading = /^(#{1,4})\s+(.*)$/.exec(line);
    if (heading) { flush(); blocks.push({ type: "h", level: (heading[1] ?? "#").length, inline: parseInline(heading[2] ?? "") }); continue; }
    const item = /^\s*(?:([-*+])|\d{1,3}[.)])\s+(.*)$/.exec(line);
    if (item) {
      const type = item[1] ? "ul" : "ol";
      if (para || (list && list.type !== type)) flush();
      list ??= { type, items: [] };
      list.items.push(parseInline(item[2] ?? ""));
      continue;
    }
    const quote = /^>\s?(.*)$/.exec(line);
    const type = quote ? "quote" : "p";
    if (list || (para && para.type !== type)) flush();
    para ??= { type, lines: [] };
    para.lines.push(quote ? quote[1] ?? "" : line.trim());
  }
  flush();
  return blocks;
}
