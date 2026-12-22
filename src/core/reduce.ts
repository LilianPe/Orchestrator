import { isDeepStrictEqual } from 'node:util';
import { causeOf } from './block-cause.js';
import { liftDeadLetterBlock, repairedEvent } from './dead-letter.js';
import { CREATES_TICKET, newTicketState, UNBLOCKED, type InternalEvent, type FactoryEvent, type FeedbackItem, type IssueSnapshot, type PendingJob, type TicketState } from './types.js';

const MAX_QUESTION_SESSIONS = 50;

const MAX_ANSWERED_MESSAGES = 50;

const MAX_HUMAN_PUSHES = 50;
const MAX_LEFT_HEADS = 20;

/**
 * Only a run that writes, or the spec it drafted, empties the human inbox, and a ticket may never see one. What already had its answer (a
 * question of a thread, a command) stays within a bound, its oldest dropped: it is in the journal, and was answered. What waits for the agent is never dropped (I6).
 */
function withinBound(inbox: FeedbackItem[]): FeedbackItem[] {
  const answered = (i: FeedbackItem) => i.source === 'thread' || i.kind === 'command';
  let excess = inbox.filter(answered).length - MAX_ANSWERED_MESSAGES;
  return excess <= 0 ? inbox : inbox.filter((i) => !answered(i) || excess-- <= 0);
}

/**
 * What a start is, in the shape of a pending job (ORC-339): its job and all it starts it with. Read off anything that
 * carries those fields (a queue item, a start's options): an absent field and an empty one are the same start.
 */
export function pendingOf(start: PendingJob): PendingJob {
  return {
    job: start.job,
    ...(start.input ? { input: start.input } : {}),
    ...(start.inputText !== undefined ? { inputText: start.inputText } : {}),
    ...(start.resume ? { resume: true } : {}),
    ...(start.sensitivePaths?.length ? { sensitivePaths: [...start.sensitivePaths] } : {}),
    ...(start.relaunchOf ? { relaunchOf: start.relaunchOf } : {}),
    ...(start.askedBy ? { askedBy: start.askedBy } : {}),
  };
}

/** Another dev launch that holds the ticket before its `run.started` (ORC-359), its hold not over at `now`; `runId`'s own is not another. */
export const heldByOther = (t: TicketState, now: number, runId?: string): TicketState['launching'] =>
  t.launching && t.launching.runId !== runId && t.launching.until > now ? t.launching : undefined;

/** The same pending job, every field of it (ORC-339): a store's JSON may keep the keys in another order. */
export const samePending = (a: PendingJob | undefined, b: PendingJob | undefined): boolean =>
  !!a && !!b && isDeepStrictEqual({ ...pendingOf(a), askedBy: undefined }, { ...pendingOf(b), askedBy: undefined });

/** The start of the active run goes with it, when it had one: a ticket that never held one keeps its shape. */
const ended = (t: TicketState, active: boolean): Partial<TicketState> => (active && t.activeStart ? { activeStart: undefined } : {});

/** What tells a message of the inbox from another (ORC-339): its author, its moment, its source and its words. */
const itemKey = (i: FeedbackItem): string => JSON.stringify([i.authorId ?? i.author, i.at, i.source, i.body]);

/** A human takes a delivered ticket back: it is no longer merged, and dev work may start again (I8 b ends). */
function reopened(t: TicketState): TicketState {
  return t.prState === 'MERGED' ? { ...t, prState: undefined } : t;
}

/**
 * The ticket's branch made anew on the default branch (ORC-358): its mark and the pushes humans made to it were the old
 * branch's, and would refuse the trusted commits of the new one. The session that read under the mark is not resumed
 * (`newSession`): it would carry what it read onto a branch that no longer says so. A ticket the mark has not read yet
 * keeps its state: its runs are read once, fail closed. The ticket itself when there is nothing to end.
 */
export function branchAnew(t: TicketState): TicketState {
  if (typeof t.untrustedSince === 'string') return { ...t, untrustedSince: null, humanPushes: undefined, ...(t.claudeSessionId ? { newSession: true } : {}) };
  return t.humanPushes ? { ...t, humanPushes: undefined } : t;
}

/**
 * The head a push went over is left behind (ORC-466), the factory's push or a human's; the head it puts the branch on is not,
 * whatever it was before. A push that names none (before ORC-338 or ORC-438) or makes the branch leaves none.
 */
function leftBehind(t: TicketState, e: FactoryEvent): TicketState {
  if (e.type !== 'push.human' && e.type !== 'publish.done') return t;
  const { sha, before } = e.payload;
  const kept = (t.leftHeads ?? []).filter((h) => h !== sha && h !== before);
  const left = before && before !== sha && !/^0+$/.test(before) ? [...kept, before].slice(-MAX_LEFT_HEADS) : kept;
  return left.length || t.leftHeads ? { ...t, leftHeads: left } : t;
}

function external(state: TicketState, e: FactoryEvent): TicketState {
  const t = leftBehind(state, e);
  switch (e.type) {
    case 'ticket.delegated':
      return reopened({ ...t, delegated: true, linearSessionId: t.linearSessionId ?? e.payload.linearSessionId });
    case 'ticket.undelegated':
      return { ...t, delegated: false };
    case 'push.human':
      // The commit `verify` last found green is the factory's own publication, not a human's (ORC-159): it carries
      // whatever a human pushed before, and a branch put back on it by a human holds nothing of theirs to carry.
      if (e.payload.sha === t.verifiedSha) return t.humanHead ? { ...t, humanHead: null } : t;
      // What a human pushed is theirs (ORC-338): the newest pushes are kept, once each. Every check now asks for it (ORC-159).
      return { ...t, humanHead: e.payload.sha, humanPushes: [...(t.humanPushes ?? []).filter((p) => p.after !== e.payload.sha), { ...(e.payload.before ? { before: e.payload.before } : {}), after: e.payload.sha }].slice(-MAX_HUMAN_PUSHES) };
    case 'session.mentioned':
    case 'command': {
      const id = e.payload.linearSessionId;
      if (id === t.linearSessionId) return t;
      return { ...t, questionSessionIds: [...t.questionSessionIds.filter((s) => s !== id), id].slice(-MAX_QUESTION_SESSIONS) };
    }
    case 'status.changed': {
      // Cancelled (ORC-170): nothing waits for a human any longer, and the replies kept for a next run are dropped.
      // Any human move, a cancel or an unmapped status included, ends the status the factory put the ticket in.
      // A cancel also ends a wait for the ticket's repo: delegated and unblocked, it would hold this repo (ORC-291).
      if (e.payload.cancelled) return { ...t, ...(t.awaitingRepo ? { delegated: false, awaitingRepo: null } : {}), ...UNBLOCKED, logical: 'cancelled', humanInbox: [], recordedStatus: undefined };
      if (isOwnMoveEcho(t, e)) return t;
      const to = e.payload.to;
      if (!to) return { ...t, recordedStatus: undefined };
      // A human moves a merged ticket anywhere but done (the factory's own moves are no status.changed): it is
      // reopened, out of done or, when the factory's move to done failed, out of the status it stayed in.
      const next = { ...t, logical: to, recordedStatus: undefined };
      return to === 'done' ? next : reopened(next);
    }
    case 'run.finished': {
      const active = t.activeRunId === e.payload.runId;
      return {
        ...t,
        costUsd: t.costUsd + e.payload.costUsd,
        activeRunId: active ? undefined : t.activeRunId,
        activeJob: active ? undefined : t.activeJob,
        ...ended(t, active),
      };
    }
    case 'run.lost':
      return t.activeRunId === e.payload.runId ? { ...t, activeRunId: undefined, activeJob: undefined, ...ended(t, true) } : t;
    case 'publish.done':
      // Out on the forge, after a check that asked for the human's last push: the branch carries it from now on (ORC-159).
      // A rebase of the trunk (ORC-146) then rewrites it as the factory's own history.
      if (e.payload.runId !== t.verifyingRunId) return t;
      return { ...t, verifyingRunId: undefined, ...(t.humanHead ? { humanHead: null } : {}) };
    case 'verify.passed':
    case 'verify.failed':
    case 'verify.errored':
    case 'publish.refused':
      return e.payload.runId === t.verifyingRunId ? { ...t, verifyingRunId: undefined } : t;
    case 'pr.merged':
      return { ...t, prState: 'MERGED', prNumber: e.payload.number, prUrl: e.payload.url };
    default:
      return t;
  }
}

function internal(t: TicketState, e: InternalEvent): TicketState {
  switch (e.type) {
    case 'ticket.blocked':
      return { ...t, blocked: true, blockReason: e.reason, blockKind: e.kind, blockedEvent: e.eventId, blockedJob: e.job };
    case 'ticket.unblocked':
      return { ...t, ...UNBLOCKED };
    case 'ticket.patched':
      return { ...t, ...e.patch };
    case 'relay.added':
      return { ...t, relayed: [...(t.relayed ?? []), e.question] };
    case 'relay.done': {
      const left = (t.relayed ?? []).filter((r) => r.handedTo !== e.runId);
      return { ...t, relayed: left.length ? left : undefined };
    }
    case 'relay.dropped':
      return { ...t, relayed: undefined };
    case 'feedback.appended':
      return { ...t, humanInbox: withinBound([...t.humanInbox, e.item]) };
    case 'work.cancelled':
      return { ...t, pendingJob: undefined, verifyingRunId: undefined, nextJob: undefined };
    case 'verify.started':
      return { ...t, verifyingRunId: e.runId };
    case 'status.recorded':
      // The commit under human review is the one shown at this move; any other move leaves it unreviewed.
      return { ...t, logical: e.to, recordedStatus: e.to, reviewSha: e.to === 'human_review' ? e.reviewSha : undefined };
    case 'session.linked':
      return { ...t, linearSessionId: e.linearSessionId };
    case 'pending.set':
      return { ...t, pendingJob: e.job };
    case 'pending.cleared':
      return e.job && !samePending(t.pendingJob, e.job) ? { ...t } : { ...t, pendingJob: undefined };
    case 'launch.reserved': {
      // One launch at a time (ORC-359): not over a run, nor over another launch whose hold is not over.
      const held = heldByOther(t, e.at, e.runId);
      return t.activeRunId || (held && held.runId !== e.over) ? { ...t } : { ...t, launching: { runId: e.runId, start: pendingOf(e.start), until: e.until } };
    }
    case 'launch.released':
      return t.launching?.runId === e.runId ? { ...t, launching: undefined } : { ...t };
    case 'workspace.prepared':
      return { ...(e.newBranch ? branchAnew(t) : t), worktreePath: e.path, port: e.port, branch: e.branch ?? t.branch };
    case 'workspace.released':
      return { ...t, worktreePath: undefined, port: undefined };
    case 'run.started': {
      // Another launch took the ticket first (a settle whose lease went to another worker, ORC-339): one dev run at a
      // time, this one does not take it, nor marks it. The launch sees it and lets go.
      // Nor a launch whose hold another one took over (ORC-359).
      if (e.queue === 'dev' && ((t.activeRunId && t.activeRunId !== e.runId) || (t.launching && t.launching.runId !== e.runId))) return { ...t };
      // The first untrusted run in the ticket's worktree marks its branch, for good (ORC-338). Over `null` only, the read
      // that found no untrusted run before; a ticket never read (the launch reads it first) takes its whole branch: fail closed.
      const mark = !e.untrusted ? t.untrustedSince : t.untrustedSince === null ? e.untrusted.head : (t.untrustedSince ?? '');
      const next = { ...t, ...(mark === undefined ? {} : { untrustedSince: mark }) };
      if (e.queue !== 'dev') return next;
      // A ticket whose session read under a mark its branch no longer holds takes the new one (ORC-358).
      const takesNew = e.ticketSession !== false && !!t.newSession;
      const claudeSessionId = takesNew ? e.claudeSessionId : e.ticketSession === false ? t.claudeSessionId : (t.claudeSessionId ?? e.claudeSessionId);
      // The run that starts the pending job takes it off the ticket in the same write, whoever launched it (settle,
      // the queue, a decision): never both, never neither (ORC-339). The same job with another input, or the relaunch of
      // a lost attempt, is not it.
      const startsPending = !!e.starts && samePending(t.pendingJob, e.starts);
      return {
        ...next,
        activeRunId: e.runId,
        activeJob: e.job,
        claudeSessionId,
        ...(takesNew ? { newSession: undefined } : {}),
        ...(e.starts ? { activeStart: pendingOf(e.starts) } : {}),
        ...(startsPending ? { pendingJob: undefined } : {}),
        ...(t.launching ? { launching: undefined } : {}),
      };
    }
    case 'feedback.consumed': {
      if (!e.items) return { ...t, humanInbox: [] };
      const read = new Set(e.items.map(itemKey));
      return { ...t, humanInbox: t.humanInbox.filter((i) => !read.has(itemKey(i))) };
    }
    case 'feedback.held': {
      const held = new Set(e.items.map(itemKey));
      return { ...t, humanInbox: t.humanInbox.map((i) => (held.has(itemKey(i)) ? { ...i, [e.mark]: true } : i)) };
    }
    case 'relay.handed':
      return { ...t, relayed: (t.relayed ?? []).map((r) => (e.runIds.includes(r.runId) ? { ...r, handedTo: e.to } : r)) };
    case 'run.cleared':
      return { ...t, activeRunId: undefined, activeJob: undefined, ...ended(t, true) };
    case 'untrusted.read':
      // Only once, and never over a mark a run set meanwhile.
      return t.untrustedSince === undefined ? { ...t, untrustedSince: e.since } : t;
  }
}

/** A ticket the factory does not track yet starts from the snapshot its creating event carries. */
function tracked(e: FactoryEvent): TicketState | undefined {
  const issue = CREATES_TICKET.has(e.type) ? (e.payload as { issue?: IssueSnapshot }).issue : undefined;
  if (!issue || !e.ticketId) return undefined;
  return newTicketState(e.projectId, e.ticketId, issue.title, issue.logical, e.at, issue.priority);
}

function isExternal(e: FactoryEvent | InternalEvent): e is FactoryEvent {
  return 'id' in e;
}

/**
 * A repair (ORC-175) lifts the block of its dead-lettered event, not another one, then records the
 * facts of the event it replays or forces, as that event would on the unblocked ticket.
 */
function repaired(state: TicketState | undefined, e: FactoryEvent<'dead_letter.repaired'>): TicketState | undefined {
  const base = liftDeadLetterBlock(state, e.payload.eventId);
  const event = repairedEvent(e);
  return event ? reduce(base, event) : base;
}

/**
 * The factory's own move come back as a change, its actor not told (ORC-148, ORC-346: Linear not connected yet, a pass
 * between the write and its record): a move to the status the factory put the ticket in, while it is still there and no
 * human moved it since. It records nothing (`reduce`) and
 * decides nothing (`decide`). Only a status the factory recorded: `logical` alone may be a fallback (an unmapped
 * Linear status reads as todo), and a human move to it is a move.
 */
export function isOwnMoveEcho(t: TicketState | undefined, e: FactoryEvent | InternalEvent): boolean {
  if (e.type !== 'status.changed' || !t?.recordedStatus) return false;
  const { to, cancelled } = (e as FactoryEvent<'status.changed'>).payload;
  return !cancelled && to === t.recordedStatus && t.logical === t.recordedStatus;
}

/**
 * Whether `event` moved the ticket on, and so ends its `clarify` round (ORC-210): its timers then find nothing to do.
 * Only what changes its work: a block, an undelegation or a delegation again, a new code run, a move to another state or a cancel. An event that starts no
 * work (a move recorded to the state it is in, a `work.cancelled` of a failed effect) leaves the wait as it is.
 */
function movesOn(state: TicketState, next: TicketState, event: FactoryEvent | InternalEvent): boolean {
  switch (event.type) {
    // A delegation again starts the ticket's work afresh: the cut step is not resumed behind it.
    case 'ticket.blocked':
    case 'ticket.undelegated':
    case 'ticket.delegated':
      return true;
    case 'run.started':
      return event.queue === 'dev';
    case 'status.changed':
      return !!event.payload.cancelled || next.logical !== state.logical;
    case 'status.recorded':
      return next.logical !== state.logical;
    default:
      return false;
  }
}

/**
 * Whether something happened to the ticket that what it was last told no longer covers (ORC-536): work ran, a human stopped
 * it, or it is over. An undelegation alone is not one: it is how a ticket where nothing ran is delegated again.
 */
function endsSeries(state: TicketState, next: TicketState, event: FactoryEvent | InternalEvent): boolean {
  if (event.type === 'run.started') return event.queue === 'dev' && next.activeRunId === event.runId;
  if (event.type === 'verify.started') return true;
  if (event.type === 'ticket.blocked') return causeOf(event.kind) === 'stopped';
  return next.logical !== state.logical && (next.logical === 'done' || next.logical === 'cancelled');
}

/**
 * Whether `event` ends the wait on blockers (ORC-363): a block (a human's stop), an undelegation, or a dev run started all the
 * same. A move or a delegation again do not: the blockers still hold, and the wait holds back the run they would start.
 */
export function endsWait(event: FactoryEvent | InternalEvent): boolean {
  if (event.type === 'run.started') return event.queue === 'dev';
  return event.type === 'ticket.blocked' || event.type === 'ticket.undelegated';
}

/** Pure: applies one event to a ticket's state and returns the new state; the input is never mutated. */
export function reduce(state: TicketState | undefined, event: FactoryEvent | InternalEvent): TicketState | undefined {
  if (isExternal(event) && event.type === 'dead_letter.repaired') return repaired(state, event);
  if (!state) {
    const created = isExternal(event) ? tracked(event) : undefined;
    return created && external(created, event as FactoryEvent);
  }
  const next = isExternal(event) ? external(state, event) : internal(state, event);
  const ended = next ? LAPSES.filter(([w, ends]) => next[w] && ends(state, next, event)) : [];
  return ended.length ? { ...next!, ...Object.fromEntries(ended.map(([w]) => [w, null])) } : next;
}

/**
 * What of a ticket lapses, and on what: `clarify`'s answers (ORC-210) when the ticket moves on, its timers then finding
 * nothing to do; the wait on blockers (ORC-363) only on what `endsWait` names; what it was last told (ORC-536) on `endsSeries`.
 */
const LAPSES: ReadonlyArray<readonly ['clarify' | 'waitingOn' | 'acked' | 'toldBlock', (state: TicketState, next: TicketState, event: FactoryEvent | InternalEvent) => boolean]> = [
  ['clarify', movesOn],
  ['waitingOn', (_state, _next, event) => endsWait(event)],
  ['acked', endsSeries],
  ['toldBlock', endsSeries],
];
