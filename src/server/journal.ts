import type { OutboxEffect } from '../core/decision.js';
import { describe } from '../core/run-detail.js';
import { heldByOther } from '../core/reduce.js';
import type { FactoryEvent, LogicalState, TicketState } from '../core/types.js';
import { upcast, type StoredEvent } from '../core/upcast.js';
import { EFFECT_REACH } from '../runtime/outbox.js';
import type { OutboxRow, RunRecord } from '../store/types.js';

/** An event of the journal as the dashboard shows it (ORC-496): its label in the factory's words first, its type second. */
export interface JournalEntry {
  id: string;
  type: string;
  at: number;
  label: string;
  /** An effect of a project without effects (a replay, ORC-231) that would have gone out: kept, never sent. */
  kept: boolean;
}

/** A run of events of one step (a job), in journal order; `step` null when no event before them in the window names one. */
export interface JournalStep {
  step: string | null;
  entries: JournalEntry[];
}

/** Where the ticket is now, read from its state, not guessed from its last event. */
export type JournalStatus =
  | { kind: 'blocked'; step: string | null; reason: string }
  | { kind: 'working'; step: string }
  | { kind: 'checking'; step: string }
  | { kind: 'starting'; step: string }
  | { kind: 'queued'; step: string }
  | { kind: 'done' }
  | { kind: 'cancelled' }
  | { kind: 'waiting'; state: LogicalState };

/** A ticket's part of the journal; `ticketId` null for the factory's own events (a pause), which have no status. */
export interface JournalTicket {
  projectId: string;
  ticketId: string | null;
  title: string | null;
  status: JournalStatus | null;
  steps: JournalStep[];
}

export interface JournalInput {
  /** The journal's recent events, most recent first, as `recentEvents` reads them: their order is the journal's, `at` can tie. */
  events: readonly FactoryEvent[];
  tickets: readonly TicketState[];
  /** The outbox rows of those tickets: what each `effect.done` carried out. */
  effects: readonly OutboxRow[];
  /** The runs the tickets name as active or being checked. */
  runs: readonly RunRecord[];
  noEffect: (projectId: string) => boolean;
  /** The time of the read: a launch whose hold is over no longer starts anything (ORC-359). */
  now: number;
}

/** What each effect is, in a few words. Every kind is listed, so a new one does not compile until it has its words. */
const EFFECT_WORDS: Record<OutboxEffect['kind'], string> = {
  start_run: 'run start',
  stop_run: 'run stop',
  run_verify: 'check',
  publish: 'publication',
  move: 'move',
  labels: 'labels',
  comment: 'comment',
  block_comment: 'block comment',
  ack: 'acknowledgement',
  activity: 'session activity',
  publish_spec: 'spec publication',
  post_output: 'output',
  review: 'review',
  link_pr: 'PR link',
  reconcile: 'read of Linear and GitHub',
  merge: 'merge',
  take_over: 'take-over',
  close_take_over: 'end of take-over',
  publish_bundle: 'bundle publication',
  after_merge: 'after-merge step',
  cleanup: 'cleanup',
  set_paused: 'pause switch',
  settle: 'settle',
};

const isKind = (kind: string): kind is OutboxEffect['kind'] => Object.hasOwn(EFFECT_WORDS, kind);
const wordsOf = (kind: string) => (isKind(kind) ? EFFECT_WORDS[kind] : kind);

/** The step an event belongs to, when it names one: its `job`, or the job of the effect it reports. */
function stepOf(e: FactoryEvent, effects: ReadonlyMap<string, OutboxRow>): string | undefined {
  if (e.type === 'effect.done' || e.type === 'effect.failed') {
    const effect = effects.get(e.payload.effectId)?.effect;
    return effect && 'job' in effect && typeof effect.job === 'string' ? effect.job : undefined;
  }
  const job = (e.payload as { job?: unknown }).job;
  return typeof job === 'string' ? job : undefined;
}

function entryOf(e: FactoryEvent, effects: ReadonlyMap<string, OutboxRow>, noEffect: (projectId: string) => boolean): JournalEntry {
  const base = { id: e.id, type: e.type, at: e.at, kept: false };
  if (e.type === 'effect.failed') {
    const { kind, error, queued } = e.payload;
    return { ...base, label: queued ? `${wordsOf(kind)} held in the queue, nothing lost (${error})` : `failed: ${wordsOf(kind)} (${error})` };
  }
  if (e.type !== 'effect.done') return { ...base, label: describe(e) || e.type };
  const { kind } = e.payload;
  const effect = effects.get(e.payload.effectId)?.effect;
  const words = effect?.kind === 'move' ? `move to ${effect.to}` : wordsOf(kind);
  const outside = isKind(kind) && EFFECT_REACH[kind] === 'outside';
  if (outside && noEffect(e.projectId)) return { ...base, kept: true, label: `kept (replay), not sent: ${words}` };
  if (e.payload.dropped) return { ...base, label: `${words} dropped: the ticket left Done` };
  if (e.payload.deduplicated) return { ...base, label: `${words} found already made, not sent again` };
  if (effect?.kind === 'start_run') return { ...base, label: `${effect.job} started` };
  if (effect?.kind === 'run_verify') return { ...base, label: `check of ${effect.job} started` };
  if (effect?.kind === 'move') return { ...base, label: `moved to ${effect.to}` };
  return { ...base, label: outside ? `sent: ${words}` : `done: ${words}` };
}

function statusOf(t: TicketState, runs: ReadonlyMap<string, RunRecord>, now: number): JournalStatus {
  if (t.blocked) return { kind: 'blocked', step: t.blockedJob ?? null, reason: t.blockReason ?? 'no reason recorded' };
  if (t.logical === 'done') return { kind: 'done' };
  if (t.logical === 'cancelled') return { kind: 'cancelled' };
  const active = t.activeRunId ? (t.activeJob ?? runs.get(t.activeRunId)?.job) : undefined;
  if (active) return { kind: 'working', step: active };
  const checked = t.verifyingRunId ? runs.get(t.verifyingRunId)?.job : undefined;
  if (checked) return { kind: 'checking', step: checked };
  // A hold that is over starts nothing, as the engine reads it (`heldByOther`): a launch lost before its run started.
  const launching = heldByOther(t, now);
  if (launching) return { kind: 'starting', step: launching.start.job };
  // Its next step asked for, waiting for a slot in its queue.
  if (t.pendingJob) return { kind: 'queued', step: t.pendingJob.job };
  return { kind: 'waiting', state: t.logical };
}

const keyOf = (projectId: string, ticketId: string | undefined) => `${projectId}/${ticketId ?? ''}`;

/**
 * The journal as the dashboard shows it (ORC-496): by ticket, the one heard of last first, each headed by where it is now, then its
 * events in journal order, cut into the steps they belong to. An event that names no step stays in the step before it.
 */
export function journalView(input: JournalInput): JournalTicket[] {
  const effects = new Map(input.effects.map((r) => [r.id, r]));
  const runs = new Map(input.runs.map((r) => [r.id, r]));
  const tickets = new Map(input.tickets.map((t) => [keyOf(t.projectId, t.ticketId), t]));
  const recentFirst = input.events.map((e) => upcast(e as StoredEvent));
  // Read most recent first, the tickets fall in the order they were heard of last.
  const groups = new Map<string, JournalTicket>();
  for (const e of recentFirst) {
    const key = keyOf(e.projectId, e.ticketId);
    if (groups.has(key)) continue;
    const t = tickets.get(key);
    groups.set(key, { projectId: e.projectId, ticketId: e.ticketId ?? null, title: t?.title ?? null, status: t ? statusOf(t, runs, input.now) : null, steps: [] });
  }
  for (const e of [...recentFirst].reverse()) {
    const steps = groups.get(keyOf(e.projectId, e.ticketId))!.steps;
    const current = steps.at(-1);
    const step = stepOf(e, effects) ?? current?.step ?? null;
    const entry = entryOf(e, effects, input.noEffect);
    if (current && current.step === step) current.entries.push(entry);
    else steps.push({ step, entries: [entry] });
  }
  return [...groups.values()];
}
