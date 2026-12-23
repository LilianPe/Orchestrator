import type { VisualCapture } from '../checks/visual-proof.js';
import type { RepoConfig } from '../config/repo-config.js';
import type { ReviewLens, RunLimits } from '../core/workflow.js';
import type { Finding } from '../core/agent-output.js';
import type { AttemptLabels } from '../core/attempt-labels.js';
import type { KeptFinding, ReviewDefect } from '../core/audit.js';
import type { Baseline } from '../core/baseline.js';
import type { DryRun } from '../core/dry-run.js';
import { uncheckedMain } from '../core/maturity.js';
import type { GhostJudgment, GhostReplay, GhostTicket } from '../ghost/replay.js';
import type { BlockKind } from '../core/block-cause.js';
import type { DeadLetter, RepairAction } from '../core/dead-letter.js';
import type { OutboxEffect } from '../core/decision.js';
import type { ReviewFinding } from '../core/review.js';
import type { CountedRead } from '../network/reads.js';
import { TRUSTED, type Blocker, type EffectResultPayload, type InputKind, type TimerFired, type QueueName, type FactoryEvent, type OverBudget, type RunOutcome, type Stagnation, type TicketState, type TokenUsage } from '../core/types.js';
import { upcastTicket, type StoredEvent } from '../core/upcast.js';

/**
 * Lease of a claimed outbox row or queue item (ORC-129): 60 s, renewed every 20 s by its holder
 * while the effect runs. A holder that dies leaves the row to another once it expires.
 */
export const LEASE_MS = 60_000;

/** The heartbeat of an attempt (ORC-220): every 30 s, as the MVP doc says. */
export const RUN_BEAT_MS = 30_000;
/** Lease of an attempt: three beats, as for an outbox row (`LEASE_MS`), so one missed beat is no expiry. */
export const RUN_LEASE_MS = 3 * RUN_BEAT_MS;
/**
 * Automatic relaunches after a cut, per ticket and per sliding window (ORC-220): a crash loop must not launch an
 * agent at each restart, without limit and out of the budget's reach. Read by `decide`: changing them changes what
 * a replay of a `run.lost` or a `verify.lost` decides, as any change of the engine does (ORC-174).
 */
export const CUT_RELAUNCHES = 3;
export const CUT_WINDOW_MS = 3_600_000;

export type SessionRole = 'implementer' | 'reviewer' | 'answerer';

export interface RunRecord {
  id: string;
  projectId: string;
  ticketId: string;
  job: string;
  queue: QueueName;
  /** `interrupted`: cut by the shutdown of a daemon from before ORC-344, which stopped its attempts; recover() settles it on the next start. */
  status: 'running' | 'interrupted' | RunOutcome;
  claudeSessionId: string;
  /**
   * Whose session `claudeSessionId` is (ORC-217): the implementer's is the ticket's, resumed across
   * attempts; a reviewer's or an answerer's is fresh. Absent on knowledge runs and older records.
   */
  sessionRole?: SessionRole;
  linearSessionId?: string;
  startedAt: number;
  endedAt?: number;
  costUsd: number;
  turns: number;
  lastText: string;
  token: string;
  cwd: string;
  /** What the attempt ran with, set at creation and never changed after (ORC-226). Absent on older records. */
  labels?: AttemptLabels;
  /**
   * Paths the attempt must not write, set at its launch from what it read (I12, ORC-274) and handed to
   * the runner. Absent on a trusted attempt and on records older than ORC-274.
   */
  sensitivePaths?: readonly string[];
  /** Tokens the runner reported at the end of the attempt (ORC-235); absent when it reported none. */
  tokens?: TokenUsage;
  /** What stopped the attempt, when the detector did (ORC-136). */
  stagnation?: Stagnation;
  /** The runner or its sandbox broke: nothing for the agent to fix (ORC-136). */
  infra?: true;
  /** The limits it was launched with when they are not its job's: the ticket's token budget lowered them (ORC-340). A reattach keeps them. */
  limits?: RunLimits;
  /** The Claude account it was launched on (`claude.active`, ORC-215): a usage limit holds that one, whatever is active by its end. Absent on older records. */
  account?: string;
  /** The subscription's usage limit stopped the attempt (ORC-340). */
  usageLimit?: { resetAt?: number };
  /** The cap of its budget that stopped the attempt (ORC-216): recover() sends it again with its result. */
  overBudget?: OverBudget;
  /** Renewed by the heartbeat while the attempt lives (ORC-220, `renewRun`); absent on older records. */
  leaseUntil?: number;
  /**
   * The fencing token of its lease (ORC-344): raised by each daemon that takes the attempt over (`claimRun`), checked at
   * each write of its holder (`renewRun`, `putRun`), so that a daemon that lost it writes nothing more. Absent: 0.
   */
  leaseToken?: number;
  /** What the attempt was given to read (ORC-220): a relaunch of its step reads the same, the feedback it consumed included. */
  input?: { kind: InputKind; text: string };
  /**
   * `.factory/config.yml` as its launch read it (ORC-209 C): what checks the attempt afterwards (its red check,
   * `verify` on the host) reads this one, not what the default branch holds by then. Absent on older records.
   */
  repoConfig?: RepoConfig;
  /** The deterministic checks of the ticket that failed at the launch of an `intake` run (ORC-206), for its guard. Absent when none failed. */
  pickup?: string[];
  /** The tickets not done it was « blocked by » at the launch of an `intake` run (ORC-363), for its guard. Absent when none. */
  blockedBy?: Blocker[];
  /** The head of its worktree at the launch of the workflow's relay job (ORC-375), which its end compares. Absent for any other job. */
  startHead?: string;
  /** The fingerprint of the files that decide how the application starts, read at a `build` launch (ORC-406). Absent when unread. */
  startFingerprint?: string;
  /** Whether its `build` launch asked the agent to search a start recipe (ORC-386, ORC-406): its check reads this decision. */
  previewSearch?: boolean;
}

/**
 * An armed timer (ORC-161): a kind and what it carries (`TimerFired`), due at `fireAt`. One timer per
 * `key` (`<ticket>:<slot>`): a decision that arms the same key again pushes it back.
 */
export type TimerRecord = TimerFired & {
  key: string;
  projectId: string;
  ticketId: string;
  fireAt: number;
  /** Id of the event whose decision armed the timer (ORC-149): a failed effect of that decision disarms it. */
  armedBy?: string;
};

/**
 * Whether the start a mark (`QueueItem.startMark`, an outbox effect's) names was handled (ORC-277). A launch writes the
 * mark with its run's id before it puts the run on the ticket and writes it; an outbox effect sets it to `1` once its
 * start is handled. A run id whose run was never written is a launch cut before it, which nothing launched: the start
 * runs again. A written run, even never started by the runner, is recover()'s (`run.lost`: its step started again by a
 * start of its own, a question to ask again): this start never launches it again.
 */
export async function startHandled(store: Pick<Store, 'getMeta' | 'getRun'>, mark: string): Promise<boolean> {
  const value = await store.getMeta(mark);
  if (value === undefined) return false;
  return value === '1' || (await store.getRun(value)) !== undefined;
}

/**
 * Whether a queue item of the ticket that `matches` is still the queue's to start (ORC-339): handed out or not, but
 * not one whose start is handled already (its run written), a leftover the next drain drops.
 */
export async function queueHolds(store: Pick<Store, 'queuedItems' | 'getMeta' | 'getRun'>, projectId: string, ticketId: string, matches: (q: QueueItem) => boolean = () => true): Promise<boolean> {
  for (const q of await store.queuedItems(projectId, ticketId)) {
    if (matches(q) && !(q.startMark !== undefined && (await startHandled(store, q.startMark)))) return true;
  }
  return false;
}

/** A queue item's place by priority: 1 (urgent) first, 0 (none) after 4 (low). */
export const queueRank = (priority: number): number => (priority === 0 ? 5 : priority);

export interface QueueItem {
  projectId: string;
  ticketId: string;
  job: string;
  queue: QueueName;
  input?: InputKind;
  inputText?: string;
  linearSessionId?: string;
  resume?: boolean;
  /** Those its start was decided with; the launch adds them when what the run reads then is untrusted (ORC-274). */
  sensitivePaths?: readonly string[];
  /** The lost attempt whose step it starts again (ORC-220). */
  relaunchOf?: string;
  /** The session that asked for it, told if its launch is refused (ORC-540). */
  askedBy?: string;
  priority: number;
  enqueuedAt: number;
  /**
   * The start mark its launch writes its run's id in (ORC-277), for an item queued by an outbox
   * effect: a launch cut before the item left the queue is not launched again when handed out.
   */
  startMark?: string;
  /** Its starts that failed on a passing error so far (ORC-339): past a bound, the ticket is blocked. */
  failedStarts?: number;
}

/** A workflow definition and its hash (`workflowHash`): what a ticket's run is frozen on (ORC-149). */
export interface WorkflowVersion {
  hash: string;
  definition: unknown;
}

/** What a decision writes, besides the journal row of its event and the inbox mark. */
export interface DecisionPlan {
  /** The new projection of the ticket; undefined leaves it unwritten (unmanaged ticket, global event). */
  ticket?: TicketState;
  /** Written to the outbox in this order, with ids `ticket:seq:i` (i from 1). */
  effects: OutboxEffect[];
  timers: TimerRecord[];
  /** Deletes the ticket's armed timers before writing `timers` (a stop of the ticket's work). */
  clearTimers: boolean;
  /** Why the decision did nothing, logged after the commit (a fenced result, an unmanaged ticket). */
  note?: string;
  /** The decider's clock (`updatedAt` of the projection, base of the timers), recorded for replay (ORC-174). */
  at?: number;
  /** Why `decide` decided so (`Decision.trace`), recorded for replay (ORC-174). */
  trace?: string[];
}

/**
 * What the decision transaction recorded of a committed decision (ORC-174), beside its journal
 * row: its inputs (the projection read under the lock, the frozen workflow version, the clock) and
 * its outputs (the new projection, the outbox effects, the timers). The replay oracle runs the
 * decision again from the inputs and compares the outputs, bit for bit.
 */
export interface DecisionRecord {
  eventId: string;
  projectId: string;
  ticketId?: string;
  seq: number;
  /** `DecisionPlan.at`; absent when nothing decided (an event of an unknown project). */
  at?: number;
  /** The workflow version the decision ran on; empty when nothing decided (an unknown project). */
  workflowHash: string;
  /** The projection read under the ticket's lock, before the decision. */
  before?: TicketState;
  ticket?: TicketState;
  effects: OutboxEffect[];
  timers: TimerRecord[];
  clearTimers: boolean;
  trace?: string[];
}

/** The hash a decision ran on: the frozen version, or none when the request had no workflow (an unknown project). */
export function decidedOn(req: DecisionRequest, frozen: WorkflowVersion): string {
  return req.workflow.hash === '' ? '' : frozen.hash;
}

/** The record of a committed decision, written in its transaction (ORC-174). */
export function decisionRecord(event: FactoryEvent, seq: number, known: TicketState | undefined, workflowHash: string, plan: DecisionPlan): DecisionRecord {
  return {
    eventId: event.id,
    projectId: event.projectId,
    ...(event.ticketId === undefined ? {} : { ticketId: event.ticketId }),
    seq,
    ...(plan.at === undefined ? {} : { at: plan.at }),
    workflowHash,
    ...(known === undefined ? {} : { before: known }),
    ...(plan.ticket === undefined ? {} : { ticket: plan.ticket }),
    effects: plan.effects,
    timers: plan.timers,
    clearTimers: plan.clearTimers,
    ...(plan.trace === undefined ? {} : { trace: plan.trace }),
  };
}

/** A journal row of a ticket and, when a decision transaction journaled it (ORC-174), its decision. */
export interface JournalEntry {
  /** As journaled: an older engine may have written it in an older `schemaVersion`. */
  event: StoredEvent;
  decision?: DecisionRecord;
}

/**
 * One event's decision transaction (ORC-149). The store takes the ticket's lock, checks the inbox
 * row is the next one of its ticket, reads the projection and the workflow version the ticket is
 * frozen on, calls `decide` (pure, synchronous), then writes the journal, the projection, the
 * outbox, the timers and the inbox mark in one transaction: all of it, or nothing.
 */
export interface DecisionRequest {
  /** The event of inbox row `event.id`, as journaled (snapshot filled). */
  event: FactoryEvent;
  /** The project's workflow now: a ticket without a frozen version is frozen on it. */
  workflow: WorkflowVersion;
  /**
   * The other projects of the ticket's Linear team: one holding the ticket refuses a claim on it (`TicketHeldError`, ORC-316).
   * None with or for a project that replays closed tickets, which holds nothing against the others (ORC-497).
   */
  peers?: readonly string[];
  decide(ticket: TicketState | undefined, workflow: WorkflowVersion): DecisionPlan;
}

/**
 * A decision refused: it lays claim to a ticket another project of its team holds (`claims`, ORC-291, ORC-316).
 * Retried, it would be refused again: the worker sets the event aside at once.
 */
export class TicketHeldError extends Error {
  constructor(ticketId: string, readonly holder: string, writer: string) {
    super(`ticket ${ticketId} is held by project ${holder}: refused, a decision for project ${writer} lays claim to it`);
  }
}

export type DecisionOutcome =
  | {
      status: 'committed';
      seq: number;
      effectIds: string[];
      known: TicketState | undefined;
      plan: DecisionPlan;
      /**
       * Pending rows of the ticket a stop cancelled (ORC-150): held back by their backoff, they do
       * not hold a stop of the ticket's work (`clearTimers`); they go `failed`, with no result event.
       */
      preempted: string[];
    }
  /** Already journaled (an older engine journaled it before marking it): marked processed, nothing else. */
  | { status: 'duplicate' }
  /** No longer pending: another worker processed it. */
  | { status: 'processed' }
  /**
   * Not this row's turn: an older row of the ticket is still pending, or an effect of the ticket is
   * unfinished (running, or pending; one held back by its backoff only holds events that do not stop
   * the ticket's work).
   */
  /** `backoff`: held by an effect in backoff only; a later row of the ticket (a stop) may still pass. */
  | { status: 'waiting'; reason: string; backoff?: true };

/** An outbox row written by a decision (ORC-149), executed after the commit. */
export interface OutboxRow {
  /** `ticket:seq:i`; the ticket part is `*` for an event without a ticket. */
  id: string;
  projectId: string;
  ticketId?: string;
  eventId: string;
  seq: number;
  i: number;
  effect: OutboxEffect;
  /**
   * `pending` (new, or waiting for its retry), `running` (claimed), `done`, `dead` (out of
   * attempts, ORC-150), `failed` (skipped: an earlier effect of its decision went dead).
   */
  status: 'pending' | 'running' | 'done' | 'failed' | 'dead';
  /** Claims so far, this one included: a claim whose lease expired (its worker died) counts too. */
  attempts: number;
  /** The last failure of the effect (a retried or dead row). */
  error?: string;
  /** The claim token of a running row, set by `claimEffect`: only its holder may renew or settle it. */
  lease?: string;
}

/**
 * What an executed effect reports beyond success (ORC-162): `deduplicated` when it found the effect
 * already made by an earlier execution and wrote nothing, `dropped` when it was not to be made any more (ORC-515), `ref`
 * for the object made or found.
 */
export type EffectOutcome = Pick<EffectResultPayload, 'deduplicated' | 'dropped' | 'ref'>;

/**
 * The inbox event that carries an outbox row's result back to the worker (ORC-150), written in the
 * transaction that settles the row: `effect:<id>`, `effect.done` or `effect.failed` (dead).
 */
export function effectResult(
  row: Pick<OutboxRow, 'id' | 'projectId' | 'ticketId' | 'eventId' | 'effect' | 'attempts'>,
  at: number,
  error?: string,
  outcome?: EffectOutcome,
): FactoryEvent {
  const base: EffectResultPayload = { effectId: row.id, kind: row.effect.kind, eventId: row.eventId, attempts: row.attempts, ...outcome };
  const head = { ...TRUSTED, id: `effect:${row.id}`, at, projectId: row.projectId, ...(row.ticketId === undefined ? {} : { ticketId: row.ticketId }) };
  if (error === undefined) return { ...head, type: 'effect.done', payload: base };
  const askedBy = row.effect.kind === 'start_run' ? (row.effect.askedBy ?? row.effect.linearSessionId) : undefined;
  return { ...head, type: 'effect.failed', payload: { ...base, error, ...(askedBy ? { askedBy } : {}) } };
}

/**
 * What the measures of a ticket are computed from (ORC-235): facts the store keeps anyway, plus
 * the time each inbox event was acked.
 */
export interface MeasureFacts {
  /** The ticket's dev session as its projection knows it: the factory may have linked it, which the journal does not hold. */
  devSession: string | undefined;
  /** The ticket's journal, in order. */
  events: FactoryEvent[];
  /** The ticket's attempts, oldest first. */
  runs: RunRecord[];
  /** The ticket's decision outbox rows, in order. */
  effects: OutboxRow[];
  /** Ack time of the ticket's inbox events that were acked (`markAcked`), by event id. */
  acks: Record<string, number>;
  /** The ticket's events whose decision traced a relaunch the wait keeps (`LIFT_ON_WAIT`, ORC-440), in no order. */
  liftedOnWait: string[];
}

/**
 * One request the egress proxy journaled (`EgressEntry`, ORC-213), as stored (ORC-296): `at` in ms; never its path nor the proxy's reason,
 * which names it: it can hold a secret. A read that moves a public counter keeps its package and version, or its asset (ORC-370), flagged
 * `suspicious` when refused past the run's cap, `unusual` when the repository's lockfiles did not declare it.
 */
export interface EgressRecord {
  at: number;
  method: string;
  host: string;
  port?: number;
  ok: boolean;
  up: number;
  down: number;
  read?: CountedRead;
  flag?: 'suspicious' | 'unusual';
}

/** One refusal of the pack's PreToolUse hook (ORC-285), as stored (ORC-296): a known rule; never the command nor the path refused, which can hold a secret. */
export interface RefusalRecord {
  at: number;
  tool: string;
  rule: string;
}

/**
 * The security log of a sandboxed run (ORC-296), read from its two journals when its sandbox is
 * destroyed: the proxy's (the daemon's) and the hook's (written from the sandbox, untrusted). `at`: when
 * it was read. `skipped`: lines left out, malformed or forged.
 */
export interface SecurityLog {
  runId: string;
  projectId: string;
  ticketId: string;
  at: number;
  egress: EgressRecord[];
  refusals: RefusalRecord[];
  skipped: { egress: number; refusals: number };
}

/** What a store keeps of a security log (ORC-296): its fields alone, so a command or a path handed with it is never written. */
export function keptSecurityLog(log: SecurityLog): SecurityLog {
  return {
    runId: log.runId,
    projectId: log.projectId,
    ticketId: log.ticketId,
    at: log.at,
    egress: log.egress.map(({ at, method, host, port, ok, up, down, read, flag }) => ({
      at, method, host, ...(port === undefined ? {} : { port }), ok, up, down,
      ...(read ? { read: { kind: read.kind, name: read.name, item: read.item } } : {}), ...(flag ? { flag } : {}),
    })),
    refusals: log.refusals.map(({ at, tool, rule }) => ({ at, tool, rule })),
    skipped: { egress: log.skipped.egress, refusals: log.skipped.refusals },
  };
}

/**
 * A file the factory made and kept for a ticket (ORC-176: a visual-proof capture), on the daemon's disk out of any mount of
 * the agent's runner, known by its hash. `attemptId`: the run it was made for.
 */
export interface Artifact {
  id: string;
  ticketId: string;
  attemptId?: string;
  kind: string;
  path: string;
  sha256: string;
  createdAt: number;
}

/**
 * The kind of the artifact a kept `publish` leaves (ORC-231): the PR a project without effects would have opened, which the blind
 * judging of the replay reads. The other kept effects are `kept:<kind>`.
 */
export const KEPT_PR = 'kept:pr';

/**
 * An entry of the changelog (ORC-197): what a merged PR delivered, appended by the `after_merge` step and never changed. `id`: its
 * merge's, as the inbox names the `pr.merged` event, its idempotency key. `summary`: what changed, as the published work said it (the ticket's title
 * when none did); where: `page`, the page the visual proof shot, and `paths`, the paths of the diff that asked for it; `at`: when
 * GitHub merged it.
 */
export interface ChangelogEntry {
  id: string;
  projectId: string;
  ticketId: string;
  title: string;
  summary: string;
  prNumber: number;
  prUrl: string;
  mergeSha?: string;
  page?: string;
  paths: string[];
  visualProof: ChangelogProof;
  at: number;
}

/** The visual proof of a changelog entry (ORC-176): the captures before and after, each by the artifact kept of it, or why there are none. */
export type ChangelogProof =
  | { status: 'taken'; captures: (VisualCapture & { artifactId: string })[] }
  | { status: 'not_applicable' }
  | { status: 'unavailable'; reason: string };

/**
 * A test of a project's repository a human listed as flaky (ORC-164): failing, `verify` marks it indicative. `test`, as
 * `verify` names it (`<file> > <full name>`, a pytest node id); `coversFrozen`, the human decided it may be indicative
 * while frozen for a ticket too; `addedBy` and `addedAt`, who decided, and when.
 */
export interface KnownFlakyTest {
  projectId: string;
  test: string;
  coversFrozen: boolean;
  reason: string;
  addedBy: string;
  addedAt: number;
}

/** A point of a project's maturity report, as `factory init` detected it (ORC-410): `key` names it, `value` is what was found. */
export interface MaturityPoint {
  key: string;
  title: string;
  value: string;
}

/**
 * A maturity card (ORC-410): a point of the report, stored to be approved by a person on the dashboard. `detectedAt`, when
 * init last detected it, or for `main` a dry run on the default branch set it (ORC-437); `approvedBy` and `approvedAt`, who approved this value, and when, absent until then.
 */
export interface MaturityCard extends MaturityPoint {
  projectId: string;
  detectedAt: number;
  approvedBy?: string;
  approvedAt?: number;
}

/**
 * A point detected `at`, as a card: with the approval of the card it replaces when that one had the same value (ORC-410),
 * never on the `main` card not checked yet (ORC-437: one approved before the rule loses it).
 */
export function maturityCard(projectId: string, p: MaturityPoint, at: number, before: MaturityCard | undefined): MaturityCard {
  const kept = before?.value === p.value && !uncheckedMain(p) && before.approvedBy !== undefined && before.approvedAt !== undefined ? { approvedBy: before.approvedBy, approvedAt: before.approvedAt } : {};
  return { projectId, key: p.key, title: p.title, value: p.value, detectedAt: at, ...kept };
}

/**
 * The approval of a card of the `value` a person saw (ORC-410): `'changed'` when the card holds another; `'unchecked'` for
 * the `main` card not checked yet (ORC-437), approved or not; a card already approved stands as it is.
 */
export function approvedCard(stored: MaturityCard, value: string, by: string, at: number): MaturityCard | 'changed' | 'unchecked' {
  if (stored.value !== value) return 'changed';
  if (uncheckedMain(stored)) return 'unchecked';
  return stored.approvedBy === undefined ? { ...stored, approvedBy: by, approvedAt: at } : stored;
}

/** The findings one AI review lens made on a ticket's published commit (ORC-183): `runId`, the lens's run; `at`, when they were kept. */
export interface FindingsRecord {
  projectId: string;
  ticketId: string;
  sha: string;
  lens: ReviewLens;
  runId: string;
  at: number;
  findings: readonly Finding[];
}

/**
 * What the security logs hold over a period (ORC-296): requests per host, refusals per rule, most first. `runs`
 * (ORC-300): each run with an entry in the period, its requests, refused requests and hook refusals there, the most
 * refused first.
 */
export interface SecurityStats {
  hosts: { host: string; requests: number; refused: number }[];
  rules: { rule: string; refusals: number }[];
  runs: { runId: string; projectId: string; ticketId: string; requests: number; refused: number; refusals: number }[];
}

/**
 * A move of a ticket into Blocked (ORC-300), wherever it was made: by a decision (its projection blocked, and not before
 * it), or outside one by the daemon (a launch error, a refused pickup), which journals nothing; such a move is
 * found by the next decision of the ticket (its `before` blocked, the decision before it left the ticket free) or, when
 * none came since, by the projection. `at`: the decision's clock, or the blocked ticket's `updatedAt` for a move outside
 * a decision (a later change outside a decision, a session linked, pushes it back). `kind`: the typed kind, got back
 * from its reason for a block written before ORC-345 (`upcastTicket`), as the Flow reads it.
 */
export interface BlockEntry {
  projectId: string;
  ticketId: string;
  at: number;
  kind: BlockKind;
}

/** The order of `SecurityStats.runs`: refused requests and hook refusals together, most first, then by run id. */
export const byMostRefused = (a: SecurityStats['runs'][number], b: SecurityStats['runs'][number]): number =>
  b.refused + b.refusals - (a.refused + a.refusals) || a.runId.localeCompare(b.runId);

/** The move into Blocked of a blocked ticket, at `at`. */
export const blockEntry = (t: TicketState, at: number): BlockEntry => ({ projectId: t.projectId, ticketId: t.ticketId, at, kind: upcastTicket(t).blockKind ?? 'other' });

/**
 * The moves into Blocked (`BlockEntry`) the decisions and the projections hold: `decisions` in each ticket's order, those
 * without a projection left out. What MemoryStore computes in memory; Postgres the same in SQL.
 */
export function blockMoves(decisions: DecisionRecord[], tickets: TicketState[]): BlockEntry[] {
  const key = (projectId: string, ticketId: string) => `${projectId}/${ticketId}`;
  const blockedAfter = new Map<string, boolean>();
  const moves: BlockEntry[] = [];
  for (const d of decisions) {
    if (!d.ticket || d.at === undefined) continue;
    const k = key(d.projectId, d.ticket.ticketId);
    if (d.before?.blocked && !blockedAfter.get(k)) moves.push(blockEntry(d.before, d.before.updatedAt));
    if (d.ticket.blocked && !d.before?.blocked) moves.push(blockEntry(d.ticket, d.at));
    blockedAfter.set(k, d.ticket.blocked);
  }
  for (const t of tickets) if (t.blocked && !blockedAfter.get(key(t.projectId, t.ticketId))) moves.push(blockEntry(t, t.updatedAt));
  return moves;
}

/** The store's id of an armed timer: `key` is per ticket, and each project's copy of the ticket has its own timers (ORC-316). */
export const timerRowId = (t: Pick<TimerRecord, 'projectId' | 'key'>): string => `${t.projectId}:${t.key}`;

/**
 * The meta key of the last pause or resume accepted (ORC-335), `1` for a pause: written with its inbox row by `appendInbox`, it
 * holds the starts before the pause's `set_paused` has run, as a ticket's lane may launch one before the instance's decides it.
 */
export const PAUSE_ACCEPTED = 'pause-accepted';

/** The value `appendInbox` writes under `PAUSE_ACCEPTED` for an event: undefined for one that neither pauses nor resumes. */
export function pauseAcceptedValue(e: FactoryEvent | StoredEvent): '1' | '0' | undefined {
  return e.type === 'control.pause' ? '1' : e.type === 'control.resume' ? '0' : undefined;
}

/** The inbox event of a timer's firing (ORC-161), written by `fireTimer`: its id `timer:<key>:<fireAt>` names that firing, once. */
export function timerEvent(t: TimerRecord, at: number): FactoryEvent<'timer.fired'> {
  return {
    ...TRUSTED,
    id: `timer:${t.key}:${t.fireAt}`,
    type: 'timer.fired',
    at,
    projectId: t.projectId,
    ticketId: t.ticketId,
    payload: { kind: t.kind, payload: t.payload } as FactoryEvent<'timer.fired'>['payload'],
  };
}

/** A queue item handed out under a lease (ORC-150): it stays in the queue until its start is recorded. */
/** A queued item put back after a start that failed (ORC-339): counted, and handed out again only from `notBefore` on. */
export interface QueueRetry {
  failedStarts: number;
  notBefore: number;
}

export interface QueueClaim {
  id: string;
  lease: string;
  item: QueueItem;
}

/**
 * The state port. Asynchronous because Postgres is (ORC-132): `PgStore` implements it, the only store of a daemon
 * (ORC-178); `MemoryStore` in the tests, in memory.
 */
export interface Store {
  getTicket(projectId: string, ticketId: string): Promise<TicketState | undefined>;
  putTicket(t: TicketState): Promise<void>;
  listTickets(): Promise<TicketState[]>;
  /**
   * The inbox (ORC-147): every event is written here, durably, before anything acts on it. False
   * when an event with this id is already in the inbox, processed or not: the id is the dedup key.
   * A `control.pause` or `control.resume` written sets the meta `PAUSE_ACCEPTED` in the same transaction (ORC-335).
   */
  appendInbox(e: FactoryEvent | StoredEvent): Promise<boolean>;
  /** Whether the inbox already holds an event with this id, processed or not (ORC-336: a redelivered webhook). */
  inboxHas(id: string): Promise<boolean>;
  /** Inbox events not processed yet, oldest first, except the ids in `exclude`. */
  pendingInbox(limit: number, exclude?: readonly string[]): Promise<StoredEvent[]>;
  /** Marks an inbox event processed: `pendingInbox` no longer returns it. */
  markInboxProcessed(id: string): Promise<void>;
  /** The decision transaction of an inbox row (ORC-149): see `DecisionRequest`. */
  decide(req: DecisionRequest): Promise<DecisionOutcome>;
  /**
   * Claims the ticket's first unfinished outbox row, in `seq`, `i` order, under a lease of
   * `leaseMs`, and counts the attempt: a pending row past its backoff, or a running one whose lease
   * expired (its worker died). `busy` when that row cannot be taken now: running under a live
   * lease, being claimed by another executor (`SKIP LOCKED` on Postgres), or waiting for its retry.
   */
  claimEffect(projectId: string, ticketId: string | undefined, leaseMs: number): Promise<OutboxRow | 'busy' | undefined>;
  /**
   * Extends the lease of a running outbox row while its effect runs. False when the row is no
   * longer running under `lease` (its lease expired and another worker claimed it).
   */
  renewEffect(id: string, lease: string, leaseMs: number): Promise<boolean>;
  /**
   * Settles a running outbox row: done, and its result `effect:<id>` (`effect.done`) written to the
   * inbox in the same transaction (ORC-150). Only under the claim token `lease`: false, and nothing
   * changed, when the lease was lost to another worker. Without `lease`: the legacy queue rows of
   * `claim` (Postgres), no inbox event. `at`: the time of the result event (the store's clock by
   * default; the daemon passes its own, the time of every event it writes). `outcome`: what
   * the result carries beyond success, a replay found already made (ORC-162).
   */
  completeEffect(id: string, lease?: string, at?: number, outcome?: EffectOutcome): Promise<boolean>;
  /**
   * A running outbox row failed and has attempts left: back to `pending`, claimable again in
   * `delayMs` (the backoff), with its error. Same guard as `completeEffect`.
   */
  retryEffect(id: string, lease: string, error: string, delayMs: number): Promise<boolean>;
  /**
   * A running outbox row failed for the last time (ORC-150), in one transaction: the row goes
   * `dead` with its error, the later rows of its decision are skipped (`failed`, `settle` aside),
   * the timers its decision armed are deleted, and its result `effect:<id>` (`effect.failed`) is
   * written to the inbox. Same guard as `completeEffect`.
   */
  failEffect(id: string, lease: string, error: string, at?: number): Promise<boolean>;
  /**
   * Tickets whose first unfinished outbox row is claimable: pending and past its backoff, or
   * running under an expired lease.
   */
  effectTickets(): Promise<{ projectId: string; ticketId?: string }[]>;
  /** The decision outbox rows of a ticket (`undefined`: of the events without a ticket), in order. */
  listEffects(projectId: string, ticketId?: string): Promise<OutboxRow[]>;
  /**
   * The journal of a ticket (`undefined`: of the project's events without a ticket), in journal
   * order, each row with the decision recorded with it (ORC-174): what `factory replay` exports.
   */
  ticketJournal(projectId: string, ticketId?: string): Promise<JournalEntry[]>;
  /**
   * Sets aside an inbox row whose decision threw (ORC-175) or that is out of attempts (ORC-320), in one transaction under the ticket's
   * lock: the row is marked processed (it is not retried), its event (the one a failed repair carries,
   * `deadLetteredEvent`) goes to `dead_letter`, open, its failures counted, and the event that blocks
   * its ticket (`deadLetterNotice`) is written to the inbox. False, and nothing written, when the row
   * is no longer pending (another worker processed it). `holder`: the project whose ticket refused
   * the event (`TicketHeldError`), told instead of a ticket blocked (ORC-316).
   */
  deadLetter(row: StoredEvent, error: string, at: number, holder?: string, attempts?: number): Promise<boolean>;
  /** The dead letters, of a ticket (any project) or all of them, open ones first, then oldest first. */
  deadLetters(ticketId?: string): Promise<DeadLetter[]>;
  /** The dead letter of an event, by its id. */
  getDeadLetter(eventId: string): Promise<DeadLetter | undefined>;
  /**
   * Repairs an open dead letter (`factory run repair`), in one transaction: its status becomes the
   * action's, and the repair event (`repairEvent`) is written to the inbox, decided and journaled like
   * any event. `undefined`, and nothing written, when no open dead letter has this event id.
   */
  repairDeadLetter(eventId: string, action: RepairAction, by: string, at: number): Promise<DeadLetter | undefined>;
  /** A workflow version a ticket is frozen on, by hash. */
  getWorkflowVersion(hash: string): Promise<WorkflowVersion | undefined>;
  /**
   * Read-modify-write of a ticket under its lock, outside a decision (an effect recording what it
   * did): `undefined` when the ticket does not exist (nothing written).
   */
  updateTicket(projectId: string, ticketId: string, f: (t: TicketState) => TicketState): Promise<TicketState | undefined>;
  /** Journals an event. False when an event with this id was already journaled. */
  recordEvent(e: FactoryEvent): Promise<boolean>;
  recentEvents(limit: number, ticketId?: string): Promise<FactoryEvent[]>;
  /**
   * Writes the attempt. Under `fence` (ORC-344), only while its stored `leaseToken` is that one: false, and nothing
   * written, once another daemon took it over.
   */
  putRun(r: RunRecord, fence?: number): Promise<boolean>;
  /**
   * The heartbeat of an attempt (ORC-220): its lease up to `until`. Nothing is written once it is no longer `running`,
   * nor under `fence` once its `leaseToken` is another (ORC-344). True when written.
   */
  renewRun(id: string, until: number, fence?: number): Promise<boolean>;
  /**
   * Takes a running attempt over (ORC-344): its `leaseToken` goes from `fence` to `fence + 1`, which it returns. Undefined
   * when it is no longer running or another took it first: one daemon wins.
   */
  claimRun(id: string, fence: number): Promise<number | undefined>;
  getRun(id: string): Promise<RunRecord | undefined>;
  runsByStatus(status: RunRecord['status']): Promise<RunRecord[]>;
  /** The attempts of one ticket, oldest first: `runs` of `measureFacts`, without the rest of its facts. */
  ticketRuns(projectId: string, ticketId: string): Promise<RunRecord[]>;
  findRunByToken(token: string): Promise<RunRecord | undefined>;
  putTimer(t: TimerRecord): Promise<void>;
  /**
   * The timers due at `now`, oldest first, except those whose arming decision still has an effect
   * to run (ORC-149): a timer never fires before the effects of its decision, and a failed one
   * disarms it. Reading changes nothing: a timer stays due until `fireTimer` fires it.
   */
  dueTimers(now: number): Promise<TimerRecord[]>;
  /**
   * Fires a due timer (ORC-161), in one transaction: writes its event (`timerEvent`, stamped `at`) to
   * the inbox and deletes the timer, both or neither. Only the timer as read: one re-armed for another
   * time (pushed back) or deleted meanwhile (a stop) is left as it is, and nothing is written. True
   * when the inbox got a new row.
   */
  fireTimer(timer: TimerRecord, at: number): Promise<boolean>;
  deleteTimersFor(projectId: string, ticketId: string): Promise<void>;
  /** Deletes the timers armed by the decision of an event (`armedBy`). */
  deleteTimersArmedBy(eventId: string): Promise<void>;
  /** Queues an item (deduped by ticket + job) and returns its id. */
  enqueue(q: QueueItem): Promise<string>;
  /**
   * Hands out the next item of a queue under a lease of `leaseMs` (ORC-150), without taking it out:
   * an item handed out and lost before its start (a crash) is handed out again once the lease
   * expires. Not an item another holder has under a live lease.
   */
  claimQueued(queue: QueueName, leaseMs: number): Promise<QueueClaim | undefined>;
  /** Extends the lease of a handed-out item; false when the claim is no longer its holder's. */
  renewQueued(claim: QueueClaim, leaseMs: number): Promise<boolean>;
  /** The item's start is recorded (or the item is dropped): out of the queue for good. */
  finishQueued(claim: QueueClaim): Promise<boolean>;
  /**
   * The item goes back in line, at its place (no free slot, paused, over budget). `retry`: after a start that failed
   * (ORC-339), its failures so far, kept on the item, and the time before which no drain hands it out again.
   */
  releaseQueued(claim: QueueClaim, retry?: QueueRetry): Promise<boolean>;
  /** Items waiting in line: not handed out, or handed out under a lease that expired (their holder died). */
  listQueue(): Promise<QueueItem[]>;
  /**
   * A ticket's items in a queue, handed-out ones included (ORC-339): an item whose start a crash cut under a live
   * lease is still the queue's to start, not a start to make again.
   */
  queuedItems(projectId: string, ticketId: string): Promise<QueueItem[]>;
  /**
   * Takes the ticket's items out of the queue, of every queue or of `queue` only, handed-out ones
   * included (a stop): their claim then settles nothing.
   */
  removeFromQueue(projectId: string, ticketId: string, queue?: QueueName): Promise<void>;
  /**
   * Records the first sign of life the factory gave for an inbox event (ORC-235): the ack of its
   * webhook, at `at`. A later call leaves the first time.
   */
  markAcked(eventId: string, at: number): Promise<void>;
  /** The facts the measures of a ticket are computed from (ORC-235). */
  measureFacts(projectId: string, ticketId: string): Promise<MeasureFacts>;
  /**
   * The ticket and PR whose journaled merge (`pr.merged`) has `sha` as its merge commit or head
   * (ORC-278): what a revert on the default branch names. The first such merge of the project.
   */
  mergedPrOf(projectId: string, sha: string): Promise<{ ticketId: string; number: number } | undefined>;
  /** Writes a run's security log (ORC-296), once: false, and nothing written, when the run has one already. */
  putSecurityLog(log: SecurityLog): Promise<boolean>;
  /** The security log of a run (ORC-296), its entries in journal order. */
  securityLog(runId: string): Promise<SecurityLog | undefined>;
  /** Keeps an artifact (ORC-176), once by its id: false, and nothing written, when it is kept already. */
  putArtifact(a: Artifact): Promise<boolean>;
  /** A ticket's artifacts, oldest first. */
  artifacts(ticketId: string): Promise<Artifact[]>;
  /** Appends an entry to the changelog (ORC-197), once by its id: false, and nothing written nor changed, when it is there already. */
  appendChangelog(e: ChangelogEntry): Promise<boolean>;
  /** The changelog entries dated in `[since, until)` (ORC-197), of one project when `projectId` is given, the most recent first. */
  changelog(since: number, until: number, projectId?: string): Promise<ChangelogEntry[]>;
  /** A project's known flaky tests (ORC-164), oldest first. */
  knownFlakyTests(projectId: string): Promise<KnownFlakyTest[]>;
  /** Lists a test as known flaky (ORC-164), in place of its entry if it has one. */
  putKnownFlakyTest(t: KnownFlakyTest): Promise<void>;
  /** Takes a test off the list (ORC-164): false when it was not on it. */
  deleteKnownFlakyTest(projectId: string, test: string): Promise<boolean>;
  /** The maturity cards of a project, or of every project by project (ORC-410), in the order init reported them. */
  maturityCards(projectId?: string): Promise<MaturityCard[]>;
  /**
   * The project's cards from a detection (ORC-410), all or none, in place of the previous ones: a card keeps its approval only
   * when its value is unchanged, and a point no longer reported goes.
   */
  putMaturityCards(projectId: string, points: readonly MaturityPoint[], at: number): Promise<void>;
  /**
   * Sets the value of one card of a project, detected `at` (ORC-437: `main` after a dry run on the default branch): its
   * approval kept only when the value is unchanged; false, nothing written, when the project has no such card.
   */
  setMaturityCardValue(projectId: string, key: string, value: string, at: number): Promise<boolean>;
  /**
   * Approves a card of the `value` the person saw (ORC-410): `'changed'`, nothing approved, when the card now holds another;
   * `'unchecked'`, nothing approved, for the `main` card not checked yet (ORC-437); a card already approved keeps its first
   * approval; undefined when the project has no such card.
   */
  approveMaturityCard(projectId: string, key: string, value: string, by: string, at: number): Promise<MaturityCard | 'changed' | 'unchecked' | undefined>;
  /**
   * Freezes a baseline (ORC-230), one row per measure, all or none: false, nothing written, when that period of the project
   * already has one and `replace` is not set; with it, the new one takes the place of the stored one.
   */
  putBaseline(b: Baseline, replace: boolean): Promise<boolean>;
  /** The baseline computed last, whichever project and period (ORC-230); null without one. */
  latestBaseline(): Promise<Baseline | null>;
  /** Keeps a dry run (ORC-408), in place of one with its id. */
  putDryRun(d: DryRun): Promise<void>;
  /**
   * A project's last dry run, by its end: on the forge's default branch, or with `sha` on that commit, whichever way it was asked;
   * undefined without one.
   */
  lastDryRun(projectId: string, sha?: string): Promise<DryRun | undefined>;
  /**
   * Writes a replay of closed tickets (ORC-231), its thresholds with it, once: false, nothing written, when its id is kept already.
   * There is no other write of it: a threshold written before the replay is never changed after (criterion 4, ORC-385).
   */
  putGhostReplay(r: GhostReplay): Promise<boolean>;
  ghostReplay(id: string): Promise<GhostReplay | undefined>;
  /** Every replay, the last started first. */
  ghostReplays(): Promise<GhostReplay[]>;
  /** What the replay recorded of a ticket, replacing what it recorded before. */
  putGhostTicket(t: GhostTicket): Promise<void>;
  /** A replay's tickets, by ticket id. */
  ghostTickets(replayId: string): Promise<GhostTicket[]>;
  /** A grade of the blind judging, once per PR: false, nothing written, when that PR has one already. */
  putGhostJudgment(j: GhostJudgment): Promise<boolean>;
  /** A replay's grades, oldest first. */
  ghostJudgments(replayId: string): Promise<GhostJudgment[]>;
  /** Requests per host and refusals per rule of the entries dated in `[since, until)` (ORC-296). */
  securityStats(since: number, until: number): Promise<SecurityStats>;
  /** The moves into Blocked whose decision is dated in `[since, until)` (ORC-300), oldest first. */
  blocksEntered(since: number, until: number): Promise<BlockEntry[]>;
  /** Keeps a review lens's findings on a commit (ORC-183), in place of what that lens kept there before, in one transaction. */
  putFindings(r: FindingsRecord): Promise<void>;
  /** The findings kept on a ticket's commit, by lens (`correctness` first), each lens's in its own order. */
  findingsOf(projectId: string, ticketId: string, sha: string): Promise<ReviewFinding[]>;
  /** All the findings kept on a ticket (ORC-229), over its commits, each by its row id: oldest kept first, then by lens, in each lens's order. */
  ticketFindings(projectId: string, ticketId: string): Promise<KeptFinding[]>;
  /** Keeps a defect a human entered from review (ORC-229), once by its id: false, and nothing written nor changed, when it is there already. */
  putReviewDefect(d: ReviewDefect): Promise<boolean>;
  /** The defects entered on a ticket (ORC-229), oldest first. */
  ticketDefects(projectId: string, ticketId: string): Promise<ReviewDefect[]>;
  /** The defects entered in `[since, until)` (ORC-229), whatever the project, oldest first. */
  reviewDefects(since: number, until: number): Promise<ReviewDefect[]>;
  getMeta(key: string): Promise<string | undefined>;
  /**
   * A webhook delivery answered before it is written to the inbox (ORC-336), kept until it is: undefined when this call
   * kept it; when one with this key is kept already, its value, and nothing written (ORC-355). A few short-lived rows:
   * the `deliveries` table on Postgres, the meta rows under `delivery:` in MemoryStore.
   */
  receiveDelivery(key: string, value: string): Promise<string | undefined>;
  /** The deliveries kept, in the order received: what a restart writes to the inbox. */
  pendingDeliveries(): Promise<{ key: string; value: string }[]>;
  deleteDelivery(key: string): Promise<void>;
  /** Moves a kept delivery that will not be written aside: no longer pending, kept for an operator, in place of one set aside before. */
  asideDelivery(key: string): Promise<void>;
  /** The deliveries set aside, for an operator (ORC-355). */
  asideDeliveries(): Promise<{ key: string; value: string }[]>;
  setMeta(key: string, value: string): Promise<void>;
  close(): Promise<void>;
}
