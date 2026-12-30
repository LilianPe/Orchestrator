// Agent-written text (a path from the diff, a matched line) quoted in a check summary.

/** A Markdown code span: control characters become `?` (a newline would end the span), and backticks in the text keep it whole. */
export function mdCode(text: string): string {
  const s = text.replace(/\p{Cc}/gu, '?');
  // A span is closed by a run as long as the one that opened it: one more than the longest in the text.
  const fence = '`'.repeat(Math.max(0, ...(s.match(/`+/g) ?? []).map((run) => run.length)) + 1);
  return s.includes('`') ? `${fence} ${s} ${fence}` : `\`${s}\``;
}
