/** Why a ticket waits for a human, in the order the Flow shows the causes (ORC-297). */
export const BLOCK_CAUSES = ['question', 'contested', 'conflict', 'red', 'infra', 'limit', 'loop', 'failed', 'pickup', 'repo_config', 'dead_letter', 'pr_closed', 'human_push', 'stopped', 'other'] as const;
export type BlockCause = (typeof BLOCK_CAUSES)[number];

/**
 * What a block is, set on `ticket.blocked` by the code that builds it (ORC-345): the engine decides on it, the Flow
 * classes by it, and the reason is only shown. A cause, or one of the kinds the engine tells apart within a cause:
 * `asked`, a question the agent asks during its run, whose reason says no more than its cause; `stuck`, a pending job
 * no settle could start (ORC-339), which a reply starts; `ci_bound`, the red-CI bound (ORC-270), which a green CI lifts;
 * `budget`, a step or a ticket past its budget in tokens or in turns (ORC-216); `paused`, a run paused from the dashboard
 * (ORC-301), a stop that says so; `taken_over`, a run a human took over from the dashboard (ORC-234), a stop too, whose
 * work goes on in a container of the human's or comes back as a bundle.
 * `human_push`: a human pushed to the ticket's branch, and the agent's work is paused while `verify` checks the push (ORC-159).
 * `environment`: a `verify` whose failing tests all fail on the base commit too (ORC-501), a breakdown of the factory's
 * environment that `factory ghost` counts apart.
 */
export type BlockKind = BlockCause | 'asked' | 'stuck' | 'ci_bound' | 'budget' | 'paused' | 'taken_over' | 'environment';

const WITHIN: Partial<Record<BlockKind, BlockCause>> = { asked: 'question', stuck: 'infra', environment: 'infra', ci_bound: 'limit', budget: 'limit', paused: 'stopped', taken_over: 'stopped' };

/** The cause the Flow shows a block under; `other` for a ticket blocked without a kind, never a guess. */
export const causeOf = (kind: BlockKind | undefined): BlockCause => {
  const cause = kind && (WITHIN[kind] ?? kind);
  // A kind this version does not know (written by a newer one) still shows its ticket, under `other`.
  return cause && (BLOCK_CAUSES as readonly string[]).includes(cause) ? (cause as BlockCause) : 'other';
};

/** A cause of the Pareto of the blocks (ORC-300): its moves into Blocked, their share of all, and the share up to it. */
export interface ParetoCause {
  cause: BlockCause;
  count: number;
  share: number;
  cumulative: number;
}

/** The causes of moves into Blocked, by their kinds, most frequent first; a tie in the Flow's order of the causes. */
export function blockPareto(kinds: readonly (BlockKind | undefined)[]): ParetoCause[] {
  const counts = new Map<BlockCause, number>();
  for (const k of kinds) {
    const cause = causeOf(k);
    counts.set(cause, (counts.get(cause) ?? 0) + 1);
  }
  const sorted = BLOCK_CAUSES.filter((c) => counts.has(c)).sort((a, b) => counts.get(b)! - counts.get(a)!);
  let upTo = 0;
  return sorted.map((cause) => {
    const count = counts.get(cause)!;
    upTo += count;
    return { cause, count, share: count / kinds.length, cumulative: upTo / kinds.length };
  });
}

/** The kinds whose reason says no more than their cause: the Flow does not repeat it under it (ORC-332). */
export const restatesCause = (kind: BlockKind | undefined): boolean => kind === 'stopped' || kind === 'asked';

/** A ticket a human took over (ORC-234), and holds still. */
export const isTakenOver = (t: { blocked?: boolean; blockKind?: BlockKind } | undefined): boolean => !!t?.blocked && t.blockKind === 'taken_over';

/** The reason of a stop: the label of its cause in the Flow too. */
export const STOPPED = 'Stopped on request';
/** The reason of a run paused from the dashboard (ORC-301), shown under the cause of a stop. */
export const PAUSED = 'Paused from the dashboard';
/** The reason of a run taken over from the dashboard (ORC-234), shown under the cause of a stop. */
export const TAKEN_OVER = 'Taken over from the dashboard';
/** The reason of a question the agent asks during its run: the label of its cause in the Flow too. */
export const AGENT_QUESTION = 'Question asked by the agent';

/** The head of the block of `clarify` questions left unanswered 72 h (ORC-210), of kind `question`. */
export const CLARIFY_EXPIRED = 'No answer to the questions after 72 h:';
/** The reason of an `intake` whose result carries no assessment (ORC-206): the ticket does not start. */
export const NO_ASSESSMENT = 'Intake returned no assessment of the ticket.';

/** The head of a launch refused on the repository's `.factory/config.yml` (ORC-209 C): the repository's to fix. */
export const REPO_CONFIG_REFUSED = 'Repository configuration to fix: ';

/** A red check that gave no verdict on the tests (ORC-495): it could not run, or the repository's config gave it nothing to run. Blocked in both modes, never measured. */
export const RED_NO_VERDICT: ReadonlySet<string> = new Set(['infra', 'repo_config']);

/** The head of a launch refused on the ticket's token budget (`budgets.per_ticket_tokens`, ORC-340). */
export const TICKET_TOKENS_REACHED = 'Token budget of the ticket reached: ';
