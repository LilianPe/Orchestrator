import type { NetworkLevel } from '../adapters/sandbox/types.js';
import type { Approvers } from '../core/diff-class.js';
import type { LogicalState } from '../core/types.js';
import type { PickupCheck, Post, ReviewLens } from '../core/workflow.js';
import { NETWORK_RANK } from '../network/levels.js';
import { hashCanonical } from '../runtime/workflow-version.js';
import { checkBudgets, type BudgetCaps } from './budget.js';

/** A preset (ORC-187): typed steps chained by `next`, every way back bounded by a counter. */
export interface Preset {
  name: string;
  entry: string;
  steps: Step[];
  /** Limits of the failure edges, per run. Past the limit, the run is Blocked. */
  counters: Record<string, { limit: number }>;
  /** Same command, same failure, unchanged diff: past `limit` occurrences the run is Blocked with this cause. */
  sameFailure: { limit: number; cause: 'boucle' };
  /** An attempt that writes nothing on its stream for this long is stopped, the run Blocked (ORC-136): the lease only says that its container lives. */
  silentRun: { minutes: number };
  /** The longest an attempt of an agent step may run, whatever it writes (`limits.per_run.duration` of the former pack): past it, a limit. */
  attempt: { minutes: number };
  /**
   * How long the human messages for the agent at work are regrouped before the run they start (ORC-180, ORC-392): an
   * instruction In Progress, a round of feedback in Human Review. A reply to a block resumes at once.
   */
  regroup: { minutes: number };
  /**
   * The guard's deterministic inputs (ORC-206): what the launch checks of the ticket before its first step that writes, or
   * hands to `intake`'s end when intake runs first. A failed check asks the ticket's author to complete it.
   */
  guard: { checks: PickupCheck[] };
  /**
   * Where a red CI goes, from any step while the PR is open (the merge gate included): it is the failure of
   * a push, and it never restarts `fix` outside this counter.
   */
  redCi: FailureEdge;
  /**
   * Where a conflict with the default branch goes (ORC-146), from the same steps as `redCi`: the engine starts the rebase
   * step, on the same counter, and no agent at work on another step resolves it.
   */
  conflict: FailureEdge;
  /**
   * Where a frozen test a step that writes code cannot pass goes (ORC-499): back to the step that writes the tests, which corrects it
   * or refuses, on its counter. Past it, or at the second refusal, a human answers. Absent: the conflict is a question for a human.
   */
  frozenConflict?: FailureEdge;
  /**
   * Who approves a diff of each class (ORC-198): the authz actions (ORC-186) its approval takes, whose roles are the matrix's.
   * Every class takes a human's `done_merge`: the factory never merges on its own.
   */
  approvers: Approvers;
  /**
   * `rapide` (ORC-231): nobody answers, as for a closed ticket replayed. No human gate; what `clarify` would ask is assumed and
   * written in the spec, which the preset approves itself. Reserved to `factory/fantome`.
   */
  level?: 'rapide';
  /**
   * The logical state each step shows while it works or waits (ORC-382), the step → status table frozen with the preset's version
   * (decided 15/11): a step moves the ticket when the chain reaches it, to the Linear status `Workflow.states` names for it. A step
   * whose status has no name there (`spec`, when `factory.yml` turns it off) moves nothing, nor does `todo`, a human's status.
   */
  statuses: Readonly<Record<string, StepStatus>>;
  /** What the end of each step posts in the ticket's session (ORC-391), frozen with the preset as its statuses are. */
  posts: Readonly<Record<string, Post>>;
}

/** The logical states a step can show (ORC-382): `done` is a human's merge decision, `cancelled` read on the Linear type. */
export const STEP_STATUSES = ['todo', 'spec', 'dev', 'ai_review', 'human_review'] as const satisfies readonly LogicalState[];
export type StepStatus = (typeof STEP_STATUSES)[number];

export interface FailureEdge {
  goto: string;
  counter: string;
}

export type Effort = 'low' | 'medium' | 'high';
/**
 * What sent the run to `fix`, which picks its skill. `ci`, `review` and `human` come back by a failure edge, on its counter
 * (`redCi`, the review's, the merge gate's). `instruction` (a human's message while the run works, ORC-180) and `relay` (the
 * answer to a question relayed to the agent, ORC-375) take no edge, so no round of any counter; a relay checks and reviews
 * nothing unless it commits.
 */
export type FixCause = 'ci' | 'review' | 'human' | 'instruction' | 'relay';
/** What an agent step writes: only `code` must wait for the frozen tests. Required, so that omitting it never passes. */
export type Writes = 'nothing' | 'spec' | 'tests' | 'code';

interface BaseStep {
  id: string;
  /** Next step on success; null ends the run. */
  next: string | null;
  onFailure?: FailureEdge;
  network?: NetworkLevel;
}

interface AgentFields {
  model: string;
  effort: Effort;
  /** Turn cap of the step; its cap in tokens is `budgets.per_step_tokens` of factory.yml (ORC-216). */
  maxTurns: number;
  network: NetworkLevel;
}

export type Step =
  /** `readOnly`: it reads and searches, no write tool and no shell (`READ_TOOLS`, ORC-367); only a step that writes nothing in its worktree, the spec aside. */
  | (BaseStep & AgentFields & { type: 'agent_step'; writes: Writes; skill?: string; optional?: boolean; readOnly?: boolean })
  | (BaseStep & AgentFields & { type: 'fix'; skills: Record<FixCause, string> })
  /** `lenses`: the angles of the review, run one after the other on the same commit; the last one publishes them all (ORC-183). */
  | (BaseStep & AgentFields & { type: 'review'; skill: string; readOnly: boolean; lenses: ReviewLens[] })
  /**
   * `red`: whether a red not verified sends the step back (`blocking`) or is only recorded (`measure`, ORC-123), on a red step only.
   * Its command is `commands.test` of the repository's `.factory/config.yml`.
   */
  | (BaseStep & { type: 'verify'; mode: 'red' | 'freeze' | 'full'; network: NetworkLevel; red?: 'measure' | 'blocking' })
  | (BaseStep & { type: 'spec_check'; network: NetworkLevel })
  | (BaseStep & { type: 'human_gate'; gate: 'spec' | 'merge' })
  | (BaseStep & { type: 'publish'; mode: 'push' | 'merge' })
  /** A step the factory runs itself, with no agent: `after_merge` (ORC-197), the requester told, the changelog entry, then the cleanup. */
  | (BaseStep & { type: 'factory_step'; does: 'after_merge' });

export interface CompileOptions {
  /** Network level chosen by the repository; a step can only narrow it. */
  repoNetwork?: NetworkLevel;
  /**
   * The budgets to check the invariant « budget caps » against (ORC-216): a cap to set, or a worst case over the
   * ticket's, refuses the preset. Absent, as the daemon loads it: the caps are still to calibrate, the structure alone is checked.
   */
  budgets?: BudgetCaps;
}

export interface CompiledPreset {
  preset: Preset;
  /** sha256 of the canonical JSON: the version a run is frozen on. */
  hash: string;
}

export class PresetError extends Error {
  constructor(readonly violations: string[]) {
    super(`invalid preset:\n- ${violations.join('\n- ')}`);
  }
}

/** Checks the invariants of the core and hashes the preset; throws a PresetError listing every violation. */
export function compilePreset(preset: Preset, options: CompileOptions = {}): CompiledPreset {
  const repoNetwork = options.repoNetwork ?? 'limited';
  const byId = new Map(preset.steps.map((s) => [s.id, s]));
  const violations: string[] = [];

  if (!byId.has(preset.entry)) violations.push(`entry ${preset.entry} is not a step`);
  if (byId.size !== preset.steps.length) violations.push('step ids must be unique');
  for (const [name, { limit }] of Object.entries(preset.counters)) {
    if (!isPositiveInt(limit)) violations.push(`counter ${name}: limit must be a positive integer`);
  }
  if (!isPositiveInt(preset.sameFailure.limit)) violations.push('sameFailure: limit must be a positive integer');
  if (!isPositiveInt(preset.silentRun.minutes)) violations.push('silentRun: minutes must be a positive integer');
  if (!isPositiveInt(preset.attempt.minutes)) violations.push('attempt: minutes must be a positive integer');
  if (!isPositiveInt(preset.regroup.minutes)) violations.push('regroup: minutes must be a positive integer');
  checkEdge('redCi', preset.redCi);
  checkEdge('conflict', preset.conflict);
  if (preset.frozenConflict) checkEdge('frozenConflict', preset.frozenConflict);
  for (const [id, status] of Object.entries(preset.statuses)) {
    if (!byId.has(id)) violations.push(`statuses: ${id} is not a step`);
    if (!(STEP_STATUSES as readonly string[]).includes(status)) violations.push(`statuses of ${id}: ${status} is not a status a step shows (${STEP_STATUSES.join(', ')})`);
  }
  for (const id of Object.keys(preset.posts)) if (!byId.has(id)) violations.push(`posts: ${id} is not a step`);
  for (const [cls, actions] of Object.entries(preset.approvers)) {
    if (!actions.includes('done_merge')) violations.push(`approvers of ${cls}: a human done_merge is required, the factory never merges on its own`);
  }

  for (const s of preset.steps) {
    const where = `step ${s.id}`;
    if (s.next !== null && !byId.has(s.next)) violations.push(`${where}: next ${s.next} is not a step`);
    if (s.onFailure) checkEdge(where, s.onFailure);
    if (s.network) {
      if (s.network === 'full') violations.push(`${where}: network full is reserved for setup`);
      else if (NETWORK_RANK[s.network] > NETWORK_RANK[repoNetwork]) {
        violations.push(`${where}: network ${s.network} is wider than the repository level ${repoNetwork}`);
      }
    }
    if (s.type === 'verify' && s.network !== 'none') violations.push(`${where}: a verify step must run with network none`);
    if (s.type === 'verify' && (s.mode === 'red') !== (s.red !== undefined)) violations.push(`${where}: a red step, and only it, says whether its red is measured or blocking`);
    if (s.type === 'review') {
      if (!s.readOnly) violations.push(`${where}: a review step must be read-only`);
      if (NETWORK_RANK[s.network] > NETWORK_RANK['claude-api']) violations.push(`${where}: a review step runs with network claude-api at most`);
      if (s.lenses.length === 0 || new Set(s.lenses).size !== s.lenses.length) violations.push(`${where}: a review step needs its lenses, each once`);
    }
    if (s.type === 'agent_step' && !s.writes) violations.push(`${where}: an agent step must declare what it writes`);
    // The spec goes through `submit_result` (ORC-212): nothing in the worktree.
    if (s.type === 'agent_step' && s.readOnly && s.writes !== 'nothing' && s.writes !== 'spec') violations.push(`${where}: a read-only step writes nothing in its worktree`);
    if (preset.level === 'rapide' && s.type === 'human_gate') violations.push(`${where}: a preset at level rapide has no human gate, nobody answers`);
    if (isAgentStep(s) && !isPositiveInt(s.maxTurns)) {
      violations.push(`${where}: maxTurns must be a positive integer`);
    }
  }

  // Bounded cycles: every failure edge carries a counter, so the success edges alone must not loop.
  const cycle = findCycle(preset, byId);
  if (cycle) violations.push(`unbounded cycle through ${cycle.join(' → ')}`);

  // Tests frozen before the build: no step that writes code is reachable while skipping every freeze.
  const writers = preset.steps.filter((s) => s.type === 'fix' || (s.type === 'agent_step' && s.writes === 'code'));
  const unfrozen = reachable(preset, byId, [preset.entry], (s) => s.type === 'verify' && s.mode === 'freeze');
  for (const s of writers) if (unfrozen.has(s.id)) violations.push(`step ${s.id}: reachable without freezing the tests first`);

  // Merge gate: from written code, a merge is only reachable through a human merge gate.
  const ungated = reachable(preset, byId, writers.map((s) => s.id), (s) => s.type === 'human_gate' && s.gate === 'merge');
  for (const s of preset.steps) {
    if (s.type === 'publish' && s.mode === 'merge' && ungated.has(s.id)) violations.push(`step ${s.id}: reachable from written code without a merge gate`);
  }

  // The worst case walks the graph: only on a preset whose structure holds.
  if (violations.length === 0 && options.budgets) violations.push(...checkBudgets(preset, options.budgets).violations);
  if (violations.length > 0) throw new PresetError(violations);
  return { preset, hash: hashCanonical(preset) };

  function checkEdge(where: string, edge: FailureEdge) {
    if (!byId.has(edge.goto)) violations.push(`${where}: goto ${edge.goto} is not a step`);
    if (!Object.hasOwn(preset.counters, edge.counter)) violations.push(`${where}: counter ${edge.counter} is not declared`);
  }
}

function isPositiveInt(n: number): boolean {
  return Number.isInteger(n) && n > 0;
}

/** A step an agent runs: it has a model, an effort and a cap of turns. */
export type AgentStep = Extract<Step, { maxTurns: number }>;

/** The preset's merge gate (ORC-190): its failure edge, when it has one, is the round of human review feedback. */
export const mergeGate = (preset: Preset): Extract<Step, { type: 'human_gate' }> | undefined =>
  preset.steps.find((s): s is Extract<Step, { type: 'human_gate' }> => s.type === 'human_gate' && s.gate === 'merge');

export function isAgentStep(s: Step): s is AgentStep {
  return s.type === 'agent_step' || s.type === 'fix' || s.type === 'review';
}

/** The ways back a step can take: its own failure edge, the red CI's and the conflict's (ORC-146). */
export function failureEdges(s: Step, preset: Preset): FailureEdge[] {
  const out = s.onFailure ? [s.onFailure] : [];
  // A red CI fails a push, and reaches the merge gate while the PR waits there, as a conflict does; a merged PR has no way back.
  if ((s.type === 'publish' && s.mode === 'push') || (s.type === 'human_gate' && s.gate === 'merge')) out.push(preset.redCi, preset.conflict);
  const frozen = frozenConflictEdge(s, preset);
  if (frozen) out.push(frozen);
  return out;
}

/**
 * The way back of a frozen test the code cannot pass (ORC-499): from the step that writes code right after the freeze (`build`),
 * the first to run on the frozen tests. A later one (`rebase`) never goes back to the tests.
 */
export function frozenConflictEdge(s: Step, preset: Preset): FailureEdge | undefined {
  const afterFreeze = preset.steps.some((f) => f.type === 'verify' && f.mode === 'freeze' && f.next === s.id);
  return s.type === 'agent_step' && s.writes === 'code' && afterFreeze ? preset.frozenConflict : undefined;
}

function edges(s: Step, preset: Preset): string[] {
  return [...(s.next === null ? [] : [s.next]), ...failureEdges(s, preset).map((e) => e.goto)];
}

/** Steps reachable from `starts` by success and failure edges, never entering a step that `stops` matches. */
function reachable(preset: Preset, byId: Map<string, Step>, starts: string[], stops: (s: Step) => boolean): Set<string> {
  const seen = new Set<string>();
  const queue = [...starts];
  while (queue.length > 0) {
    const s = byId.get(queue.pop()!);
    if (!s || seen.has(s.id) || stops(s)) continue;
    seen.add(s.id);
    queue.push(...edges(s, preset));
  }
  return seen;
}

/** A cycle of `next` edges, as the list of its steps closed on the first one, or null. */
function findCycle(preset: Preset, byId: Map<string, Step>): string[] | null {
  const done = new Set<string>();
  for (const start of preset.steps) {
    const path: string[] = [];
    for (let id: string | null = start.id; id !== null && byId.has(id) && !done.has(id); id = byId.get(id)!.next) {
      const at = path.indexOf(id);
      if (at >= 0) return [...path.slice(at), id];
      path.push(id);
    }
    for (const id of path) done.add(id);
  }
  return null;
}
