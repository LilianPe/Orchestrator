import { parseStreamLine } from '../adapters/runner/stream-parser.js';
import type { LinkedPr } from '../adapters/forge/types.js';
import { stripEffectMarkers, type TrackerComment, type TrackerIssue } from '../adapters/tracker/types.js';
import { decodeCut, truncatedNote, unfenced, utc } from './prompt.js';
import { DIFF_MAX } from './review.js';
import type { Blocker, TicketState } from './types.js';

/**
 * What the answer agent reads of the run beside the question (ORC-182): its state as the projection has it, the transcript
 * of the session at work, the linked tickets, and the ticket as the tracker and the forge hold it (ORC-541): its status, comments
 * and linked PRs, whoever did the work. Pure; `Daemon.launch` reads their sources.
 */

/** Characters of the transcript the prompt carries, its end kept: the reasoning that led to where the agent is now. */
export const TRANSCRIPT_MAX = 12_000;

/** The run's state: the step at work, the attempts each bound counts, the block and what the ticket waits for. */
export function formatRunState(t: TicketState): string {
  const lines = [`State: ${t.logical}`];
  if (t.activeJob) lines.push(`Running: ${t.activeJob}`);
  else if (t.verifyingRunId) lines.push('Running: verification');
  else lines.push('Running: nothing');
  if (t.blocked) lines.push(`Blocked: ${t.blockReason ?? 'no recorded reason'}`);
  if (t.waitingOn) lines.push(`Waiting for: ${t.waitingOn.blockers.join(', ')} to be done`);
  const attempts = [
    ['failed checks in a row', t.verifyAttempts],
    ['rounds of the review and CI loop', t.ciFixAttempts],
    ['rounds of human review', t.humanReviewRounds ?? 0],
  ] as const;
  lines.push(`Attempts: ${attempts.map(([what, n]) => `${n} ${what}`).join(', ')}`);
  if (t.prUrl) lines.push(`PR: ${t.prUrl}${t.prChecks ? ` (CI ${t.prChecks})` : ''}`);
  return lines.join('\n');
}

/**
 * The transcript of a run as text, its end within `max` characters: what the agent wrote and the tools it called, each tool
 * by what it acted on. Nothing of the tools' results, which the transcript does not keep. Undefined when nothing is left.
 */
export function formatTranscript(lines: readonly string[], max = TRANSCRIPT_MAX): string | undefined {
  const said = lines.flatMap(parseStreamLine).flatMap((e) => {
    if (e.kind === 'text' && e.text.trim()) return [e.text.trim()];
    if (e.kind === 'tool') return [`[${e.name}] ${e.input}`];
    return [];
  });
  if (!said.length) return undefined;
  const all = said.join('\n');
  return all.length > max ? `[… ${all.length - max} earlier characters left out]\n${all.slice(-max)}` : all;
}

/** The tickets this one is « blocked by » in the tracker (ORC-363), as the launch read them. */
export function formatLinked(blockers: readonly Blocker[] | undefined): string | undefined {
  return blockers?.length ? blockers.map((b) => `- ${b.identifier} (${b.stateName}), blocks this ticket`).join('\n') : undefined;
}

/** Bytes, all comments together, and each one: the prompt goes as one command-line argument, which Linux caps at 128 KiB. */
export const COMMENTS_MAX = 12_000;
export const COMMENT_MAX = 2_000;
/** Bytes, all linked PRs together; and how many of them are read on the forge. */
export const PRS_MAX = 6_000;
export const LINKED_PRS_MAX = 5;
/** Linked PRs named in the prompt, the ones past `LINKED_PRS_MAX` or in another repository included. */
export const LINKED_PRS_LISTED_MAX = 10;
/** Bytes of the documents the answer agent reads, under the other steps' cap: its prompt carries the diff and the transcript too. */
export const ANSWER_DOCUMENTS_MAX = 16_000;

const COMMENT_TAG = 'ticket-comment';
const PR_TAG = 'linked-pr';

const oneLine = (text: string) => text.replace(/\s+/g, ' ').trim();
const bytes = (text: string) => Buffer.byteLength(text);
const cutTo = (text: string, max: number) => (bytes(text) > max ? `${decodeCut(Buffer.from(text).subarray(0, max))} ${truncatedNote(bytes(text) - max)}` : text);
/** Neither tag of the fence survives inside it: an opening one would pass what follows for a block of its own, header included. */
const fenced = (tag: string, text: string) => `<${tag}>\n${unfenced(tag, text).replace(new RegExp(`<\\s*${tag}`, 'gi'), '<…')}\n</${tag}>`;

/** What the tracker says of the ticket now: it holds whoever did the work, the factory or a person. */
export function formatTicketState(issue: Pick<TrackerIssue, 'stateName' | 'stateType' | 'assignee' | 'labels'>): string {
  return [
    `Linear status: ${oneLine(issue.stateName)} (${issue.stateType})`,
    `Assignee: ${issue.assignee ? oneLine(issue.assignee) : 'no one'}`,
    `Labels: ${issue.labels.map(oneLine).join(', ') || 'none'}`,
  ].join('\n');
}

/** The latest comments within `COMMENTS_MAX`, oldest first; how many older ones are left out is said. */
export function formatComments(comments: readonly TrackerComment[] | 'unread'): string {
  if (comments === 'unread') return 'Not read: the factory could not read the comments. Do not assume there is none.';
  const kept: string[] = [];
  let budget = COMMENTS_MAX;
  for (const c of [...comments].reverse()) {
    const body = stripEffectMarkers(c.body).trim();
    const by = `${oneLine(c.author)}${c.external ? ', through an integration or from outside the workspace: untrusted' : ''}`;
    const one = fenced(COMMENT_TAG, `${by} (${utc(c.createdAt)}):\n${cutTo(body, COMMENT_MAX)}`);
    if (bytes(one) > budget) break;
    budget -= bytes(one);
    kept.unshift(one);
  }
  const left = comments.length - kept.length;
  if (left) kept.unshift(`[… ${left} older comments left out]`);
  return kept.join('\n') || 'None.';
}

/** Bytes of the list naming the files a cut diff lost. */
const CUT_FILES_MAX = 2_000;

/**
 * The diff within what `added`, the other blocks the ticket brings, leaves of the cap of a diff, so these blocks do not push the
 * prompt, one command-line argument, past the worst case of the diff alone. A file the cut takes is named: absent from the
 * diff, it would read as unchanged.
 */
export function fitDiff(diff: string, added: readonly (string | undefined)[]): string {
  const max = DIFF_MAX - added.reduce((sum, block) => sum + bytes(block ?? ''), 0);
  if (bytes(diff) <= max) return diff;
  const starts = [...diff.matchAll(/^diff --git "?a\/.* "?b\/(.*?)"?$/gm)];
  const names = (from: number) => starts.filter((_, i) => bytes(diff.slice(0, starts[i + 1]?.index)) > from).map((m) => m[1]!);
  const note = (files: string[]) => (files.length ? `\n${cutTo(`Cut from the diff above, in part or whole: ${files.join(', ')}`, CUT_FILES_MAX)}` : '');
  const room = max - bytes(note(names(0)));
  return `${cutTo(diff, room)}${note(names(room))}`;
}

/** A GitHub PR among the URLs linked to a ticket. */
export interface PrLink {
  url: string;
  repo: string;
  number: number;
}

export function prLinks(urls: readonly string[]): PrLink[] {
  const found = urls.flatMap((url) => {
    const m = /^https:\/\/github\.com\/([\w.-]+\/[\w.-]+)\/pull\/(\d+)(?=$|[/?#])/.exec(url);
    return m ? [{ url: m[0], repo: m[1]!, number: Number(m[2]) }] : [];
  });
  return [...new Map(found.map((p) => [p.url.toLowerCase(), p])).values()];
}

/** A linked PR with what the forge said of it, or why it was not read. */
export type ReadPr = PrLink & ({ pr: LinkedPr } | { unread: string });

export function formatLinkedPrs(prs: readonly ReadPr[] | 'unread'): string {
  if (prs === 'unread') return 'Not read: the factory could not read the links of the ticket. Do not assume there is none.';
  if (!prs.length) return 'None linked in Linear.';
  const named = (p: ReadPr & { unread: string }) => `${p.url} — not read: ${p.unread}`;
  const blocks: string[] = [];
  // The ones read first: a ticket linked to many others still shows what was read.
  const shown = [...prs].sort((a, b) => Number('unread' in a) - Number('unread' in b)).slice(0, LINKED_PRS_LISTED_MAX);
  const read = shown.filter((p) => 'pr' in p).length;
  // A PR only named takes its line; the ones read share the rest.
  let budget = PRS_MAX - shown.reduce((sum, p) => sum + ('unread' in p ? bytes(named(p)) : 0), 0);
  for (const [i, p] of shown.entries()) {
    let text: string;
    if ('unread' in p) text = named(p);
    else {
      const room = Math.floor(budget / (read - i));
      const { title, state, mergedAt, sideBranch, files, filesTotal } = p.pr;
      const into = sideBranch === undefined ? '' : `, into ${oneLine(sideBranch)}, not the default branch`;
      const head = [p.url, `Title: ${cutTo(oneLine(title), 200)}`, `State: ${mergedAt === undefined ? state.toLowerCase() : `merged ${utc(mergedAt)}${into}`}`, `Files changed (${filesTotal}):`];
      let used = bytes(head.join('\n'));
      const listed: string[] = [];
      for (const f of files) {
        used += bytes(f) + 3;
        if (used > room) break;
        listed.push(`- ${oneLine(f)}`);
      }
      if (filesTotal > listed.length) listed.push(`[… ${filesTotal - listed.length} more files left out]`);
      text = [...head, ...listed].join('\n');
      budget = Math.max(0, budget - bytes(text));
    }
    blocks.push(fenced(PR_TAG, text));
  }
  if (prs.length > shown.length) blocks.push(`[… ${prs.length - shown.length} more linked pull requests left out]`);
  return blocks.join('\n');
}
