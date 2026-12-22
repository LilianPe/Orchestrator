import { describe, expect, it, vi } from 'vitest';
import { defaultWorkflow } from '../presets/workflow.js';
import type { AgentOutput, AttemptOutcome } from './agent-output.js';
import type { Decision } from './decision.js';
import { CUT_RELAUNCHES, CUT_WINDOW_MS } from '../store/types.js';
import { USAGE_RELAUNCHES, decide, isFenced, mayPublish, RECONCILE_MS, reconcileTicket, SENSITIVE_PATHS, sensitivePathsAtLaunch } from './engine.js';
import { causeOf, type BlockKind } from './block-cause.js';
import { reduce } from './reduce.js';
import { holds, isUnrouted, unroutedReason } from './routing.js';
import { upcastTicket } from './upcast.js';
import { newTicketState, SCHEMA_VERSION, type EventPayloads, type EventType, type FactoryEvent, type TicketState } from './types.js';

/** The head of the reason of the cut bound (ORC-220): only its sentence, the block's kind is `limit`. */
const CUT_BOUND = /^Too many relaunches after a cut: /;

const workflow = defaultWorkflow();

function ev<T extends EventType>(type: T, payload: EventPayloads[T]): FactoryEvent {
  return { id: `e-${type}`, type, at: 1000, projectId: 'p', ticketId: 'REL-1', schemaVersion: 3, taint: 'trusted', payload } as FactoryEvent;
}
function ticket(patch: Partial<TicketState> = {}): TicketState {
  return { ...newTicketState('p', 'REL-1', 'Titre', 'todo', 0), delegated: true, ...patch };
}
/** The expected decision; the trace is free text and is checked by its own tests. */
function decision(d: Partial<Omit<Decision, 'trace'>> = {}) {
  return { events: [], effects: [], timers: [], ...d, trace: expect.any(Array) };
}
/** A human's move to AI Review, the reaction that starts a run on a human's move (`reviewAgain`): no label relaunches since ORC-196. */
const REVIEW_AGAIN = { from: 'human_review', to: 'ai_review' } as const;

const kinds = (d: Decision) => ({ events: d.events.map((e) => e.type), effects: d.effects.map((e) => e.kind), timers: d.timers.map((t) => t.kind) });

describe('decide — default reactions (ORC-392)', () => {
  it("starts intake, the preset's entry, on delegation of a todo ticket (ORC-395)", () => {
    expect(decide(ticket(), ev('ticket.delegated', {}), workflow)).toEqual(
      decision({ effects: [{ kind: 'start_run', job: 'intake', input: undefined, inputText: undefined, linearSessionId: undefined }] }),
    );
  });

  it('starts intake on delegation of a ticket it does not track yet, from the snapshot in the event', () => {
    const out = decide(undefined, ev('ticket.delegated', { issue: { title: 'Export CSV', logical: 'todo', priority: 0 } }), workflow);
    expect(out.effects).toEqual([{ kind: 'start_run', job: 'intake', input: undefined, inputText: undefined, linearSessionId: undefined }]);
  });

  it('ignores delegation of a blocked ticket', () => {
    expect(decide(ticket({ blocked: true }), ev('ticket.delegated', {}), workflow)).toEqual(decision());
  });

  it('debounces a reply journaled before ORC-180, without a class, in human review, and records the feedback', () => {
    const out = decide(ticket({ logical: 'human_review', linearSessionId: 's1' }), ev('session.prompted', { linearSessionId: 's1', body: 'boutons mal alignés', author: 'Lilian' }), workflow);
    expect(out).toEqual(
      decision({
        events: [{ type: 'feedback.appended', item: { author: 'Lilian', body: 'boutons mal alignés', at: 1000, source: 'session', taint: 'trusted' } }],
        // A round of human feedback in Human Review (ORC-190).
        timers: [{ kind: 'debounce', slot: 'fix-human', ms: 180_000, payload: { job: 'fix-human' } }],
      }),
    );
  });

  it('relaunches immediately when blocked', () => {
    const out = decide(ticket({ logical: 'dev', blocked: true, linearSessionId: 's1' }), ev('session.prompted', { linearSessionId: 's1', body: 'oui, vas-y', author: 'L' }), workflow);
    expect(kinds(out)).toEqual({ events: ['feedback.appended', 'ticket.unblocked'], effects: ['start_run', 'labels'], timers: [] });
    expect(out.effects[0]).toMatchObject({ job: 'dev-feedback', input: 'feedback' });
  });

  it('records a reply in the dev session when no rule matches its status, so it waits for the next feedback run (ORC-267)', () => {
    for (const logical of ['todo', 'ai_review', 'ready', 'done'] as const) {
      const out = decide(ticket({ logical, linearSessionId: 's1' }), ev('session.prompted', { linearSessionId: 's1', body: 'ok', author: 'Lilian' }), workflow);
      expect(out).toEqual(decision({ events: [{ type: 'feedback.appended', item: { author: 'Lilian', body: 'ok', at: 1000, source: 'session', taint: 'trusted' } }] }));
      expect(out.trace).toContain('no rule for session.prompted');
    }
  });

  it('records a reply in the dev session of a delegated ticket that has no linked session yet (ORC-267)', () => {
    const out = decide(ticket({ logical: 'ai_review' }), ev('session.prompted', { linearSessionId: 's1', body: 'ok', author: 'L' }), workflow);
    expect(kinds(out)).toEqual({ events: ['feedback.appended'], effects: [], timers: [] });
  });

  it('routes a reply in a foreign session to ask', () => {
    const out = decide(ticket({ linearSessionId: 's1' }), ev('session.prompted', { linearSessionId: 's9', body: 'et pour mobile ?', author: 'L' }), workflow);
    expect(out).toEqual(decision({ effects: [{ kind: 'start_run', job: 'ask', input: 'thread', inputText: 'et pour mobile ?', linearSessionId: 's9', relaunches: false }] }));
  });

  it('on a non-delegated ticket, a reply routes to ask and dev-queue rules are skipped', () => {
    const t = ticket({ delegated: false, logical: 'dev' });
    expect(decide(t, ev('session.prompted', { linearSessionId: 's9', body: 'et pourquoi ?', author: 'L' }), workflow)).toEqual(
      decision({ effects: [{ kind: 'start_run', job: 'ask', input: 'thread', inputText: 'et pourquoi ?', linearSessionId: 's9', relaunches: false }] }),
    );
    expect(decide({ ...t, logical: 'ai_review' }, ev('status.changed', { from: 'human_review', to: 'ai_review' }), workflow)).toEqual(decision());
    expect(decide(t, ev('label.changed', { label: 'agent:reprendre', change: 'added' }), workflow)).toEqual(decision());
  });

  it('on a delegated ticket, a reply in a recorded question session routes to ask', () => {
    const out = decide(ticket({ logical: 'dev', questionSessionIds: ['s9'] }), ev('session.prompted', { linearSessionId: 's9', body: 'et ?', author: 'L' }), workflow);
    expect(out.effects[0]).toMatchObject({ kind: 'start_run', job: 'ask', linearSessionId: 's9' });
  });

  it('a move human_review -> dev starts nothing: human feedback starts its fix itself (ORC-190)', () => {
    const out = decide(ticket({ logical: 'human_review' }), ev('status.changed', { from: 'human_review', to: 'dev' }), workflow);
    expect(out).toEqual(decision());
    expect(out.trace).toContain('no rule for status.changed');
  });

  it('a reconciliation timer reconciles the project and arms the next one in 5 minutes (ORC-185)', () => {
    const fired = { ...ev('timer.fired', { kind: 'reconcile', payload: {} }), ticketId: reconcileTicket('p') } as FactoryEvent;
    expect(decide(undefined, fired, workflow)).toEqual(
      decision({ effects: [{ kind: 'reconcile' }], timers: [{ kind: 'reconcile', payload: {}, slot: 'reconcile', ms: RECONCILE_MS }] }),
    );
    expect(RECONCILE_MS).toBe(5 * 60_000);
  });

  describe('statuses of the MVP (ORC-170)', () => {
    const cancelled = ev('status.changed', { from: 'dev', to: null, cancelled: true });

    it('a ticket cancelled by a human cancels its run, without blocking it', () => {
      const out = decide(ticket({ logical: 'dev', delegated: true, activeRunId: 'r1' }), cancelled, workflow);
      expect(out.events).toEqual([{ type: 'work.cancelled' }]);
      expect(out.effects).toEqual([{ kind: 'stop_run' }]);
    });

    it('a cancelled ticket waits for nobody: unblocked, label off, pending replies dropped', () => {
      const waiting = ticket({ logical: 'dev', delegated: true, blocked: true, blockReason: 'x', humanInbox: [{ body: 'b', author: 'L', at: 1, source: 'session' }] });
      expect(reduce(waiting, cancelled)).toMatchObject({ blocked: false, humanInbox: [] });
      expect(decide(waiting, cancelled, workflow).effects).toContainEqual({ kind: 'labels', add: [], remove: ['Bloqué'] });
    });

    it('a cancelled ticket is in the logical state cancelled, and a human move takes it out of it', () => {
      const after = reduce(ticket({ logical: 'dev', delegated: true }), cancelled)!;
      expect(after.logical).toBe('cancelled');
      expect(reduce(after, ev('status.changed', { from: null, to: 'todo' }))!.logical).toBe('todo');
    });

    it('a cancelled ticket is settled: a late failure blocks it no more', () => {
      const after = reduce(ticket({ logical: 'dev', delegated: true }), cancelled)!;
      const out = decide(after, ev('effect.failed', { kind: 'comment', error: 'Linear down', eventId: 'e1' } as never), workflow);
      expect(out.events.map((e) => e.type)).not.toContain('ticket.blocked');
      expect(out.trace).toContain('effect.failed ignored: ticket cancelled');
    });

    it('a delegation of a cancelled ticket starts no run', () => {
      const after = reduce(ticket({ logical: 'dev', delegated: true }), cancelled)!;
      const out = decide(after, ev('ticket.delegated', { linearSessionId: 's2' }), workflow);
      expect(out.effects.map((e) => e.kind)).not.toContain('start_run');
    });

    it('the PR of a cancelled ticket closed afterwards: recorded closed, the ticket neither blocked nor told to relaunch', () => {
      const after = reduce(ticket({ logical: 'dev', delegated: true, prNumber: 3, prState: 'OPEN' }), cancelled)!;
      const out = decide(after, ev('pr.closed', { number: 3, url: 'u', branch: 'b' }), workflow);
      expect(out.events).toEqual([{ type: 'ticket.patched', patch: { prState: 'CLOSED' } }]);
      expect(out.effects).toEqual([]);
    });

    it('cancelling a ticket the factory does not work on decides nothing', () => {
      expect(decide(ticket({ logical: 'dev', delegated: false }), cancelled, workflow).effects).toEqual([]);
    });

    it('a block puts the label Bloqué next to the status, an unblock takes it off', () => {
      const blocked = decide(ticket({ activeRunId: 'r1' }), ev('run.finished', { runId: 'r1', job: 'dev', outcome: 'failure', costUsd: 0, turns: 1, lastText: '' }), workflow);
      expect(blocked.effects).toContainEqual({ kind: 'labels', add: ['Bloqué'], remove: [] });
      const relaunched = decide(ticket({ logical: 'dev', blocked: true, linearSessionId: 's1' }), ev('session.prompted', { linearSessionId: 's1', body: 'vas-y', author: 'L' }), workflow);
      expect(relaunched.effects).toContainEqual({ kind: 'labels', add: [], remove: ['Bloqué'] });
    });

    it('does not put the label again on a ticket already blocked', () => {
      const out = decide(ticket({ blocked: true, activeRunId: 'r1' }), ev('run.finished', { runId: 'r1', job: 'dev', outcome: 'failure', costUsd: 0, turns: 1, lastText: '' }), workflow);
      expect(out.effects.filter((e) => e.kind === 'labels')).toEqual([]);
    });
  });

  it("today's AI review writes nothing, so nothing of it is verified nor published (ORC-183)", () => {
    for (const name of ['review', 'review-security']) expect(workflow.jobs[name]!.repoChecks, name).toBeUndefined();
  });

  it('moving to ai_review runs review', () => {
    const out = decide(ticket({ logical: 'human_review' }), ev('status.changed', { from: 'human_review', to: 'ai_review' }), workflow);
    expect(out.effects[0]).toMatchObject({ kind: 'start_run', job: 'review' });
  });

  it('a mention runs ask with the body in its own session', () => {
    const out = decide(ticket(), ev('session.mentioned', { linearSessionId: 's2', body: 'tu penses quoi ?', author: 'L' }), workflow);
    expect(out).toEqual(decision({ effects: [{ kind: 'start_run', job: 'ask', input: 'thread', inputText: 'tu penses quoi ?', linearSessionId: 's2', relaunches: false }] }));
  });

  it('a retiens command, journaled before ORC-193, starts no run: it waits in humanInbox as any message', () => {
    const out = decide(ticket(), ev('command', { name: 'retiens', body: 'agrégats côté serveur', linearSessionId: 's3', author: 'L', kind: 'command' }), workflow);
    expect(out).toEqual(decision({ events: [{ type: 'feedback.appended', item: { author: 'L', body: 'retiens agrégats côté serveur', at: 1000, source: 'session', taint: 'trusted', kind: 'command' } }] }));
  });

  it('the agent:stop label stops nothing any longer (ORC-201): its addition says how to stop, the stop of the session stops', () => {
    const atWork = ticket({ logical: 'dev', activeRunId: 'r1', activeJob: 'dev' });
    const added = decide(atWork, ev('label.changed', { label: 'agent:stop', change: 'added' }), workflow);
    expect(added).toEqual(decision({ effects: [{ kind: 'comment', body: expect.stringMatching(/^The `agent:stop` label stops nothing any longer: .*`\/stop`/) }] }));
    expect(decide(atWork, ev('label.changed', { label: 'agent:stop', change: 'removed' }), workflow)).toEqual(decision());
    expect(decide(ticket({ delegated: false }), ev('label.changed', { label: 'agent:stop', change: 'added' }), workflow)).toEqual(decision());
    const out = decide(ticket({ logical: 'dev' }), ev('session.stopped', { linearSessionId: 'ls-1' }), workflow);
    expect(kinds(out)).toEqual({ events: ['work.cancelled', 'ticket.blocked'], effects: ['stop_run', 'activity', 'labels'], timers: [] });
  });


  it('a human push is a typed event with no rule in the standard pack: on a ticket not delegated, nothing (the pause is ORC-159, engine-push.test.ts)', () => {
    expect(decide(ticket({ logical: 'dev', delegated: false }), ev('push.human', { branch: 'factory/rel-1', sha: 'abc123', author: 'lilian' }), workflow)).toEqual(decision());
  });

  it('merge moves to done, runs the after_merge step, then cleans up: it starts no run, the memory in writing sleeps (ORC-193, ORC-197)', () => {
    const out = decide(ticket({ logical: 'ready' }), ev('pr.merged', { number: 3, url: 'u', branch: 'b' }), workflow);
    expect(kinds(out).effects).toEqual(['stop_run', 'move', 'after_merge', 'cleanup']);
    // When GitHub does not say when it merged, the event's time.
    expect(out.effects[2]).toEqual({ kind: 'after_merge', number: 3, url: 'u', at: 1000 });
  });

  it('the after_merge step carries the merge as GitHub tells it: its commits and its time (ORC-197)', () => {
    const out = decide(ticket({ logical: 'done' }), ev('pr.merged', { number: 3, url: 'u', branch: 'b', headSha: 'h', mergeSha: 'm', mergedAt: 900 }), workflow);
    expect(out.effects.find((e) => e.kind === 'after_merge')).toEqual({ kind: 'after_merge', number: 3, url: 'u', at: 900, headSha: 'h', mergeSha: 'm' });
  });


  it('a PR closed without merge cancels the run: stopped, nothing pending, blocked until a human relaunches (ORC-134)', () => {
    const t = ticket({ logical: 'human_review', prNumber: 3, activeRunId: 'r1', pendingJob: { job: 'dev-feedback' } });
    const out = decide(t, ev('pr.closed', { number: 3, url: 'u', branch: 'b' }), workflow);
    expect(out.events).toEqual([
      { type: 'ticket.patched', patch: { prState: 'CLOSED' } },
      { type: 'work.cancelled' },
      { type: 'ticket.blocked', reason: 'PR #3 closed without merge', kind: 'pr_closed' },
    ]);
    expect(kinds(out).effects).toEqual(['stop_run', 'activity', 'labels']);
    const after = out.events.reduce<TicketState>((s, e) => reduce(s, e)!, t);
    const relaunched = decide({ ...after, linearSessionId: 's1' }, ev('session.prompted', { linearSessionId: 's1', body: 'reprends', author: 'L' }), workflow);
    expect(relaunched.events).toContainEqual({ type: 'ticket.unblocked' });
    expect(kinds(relaunched).effects).toContain('start_run');
  });

  it("the close of another PR than the ticket's, of a closed or merged PR, or of a done ticket cancels nothing (ORC-134)", () => {
    const closed = ev('pr.closed', { number: 3, url: 'u', branch: 'b' });
    expect(decide(ticket({ prNumber: 4, activeRunId: 'r1' }), closed, workflow).effects).toEqual([]);
    expect(decide(ticket({ prNumber: 3, prState: 'MERGED', logical: 'done' }), closed, workflow).effects).toEqual([]);
    expect(decide(ticket({ prNumber: 3, logical: 'done' }), closed, workflow).effects).toEqual([]);
    expect(decide(ticket({ prNumber: 3, prState: 'CLOSED', blocked: true }), closed, workflow).effects).toEqual([]);
  });

  it('the closed PR reopened is open again, without resetting the red-CI count (ORC-134)', () => {
    const out = decide(ticket({ prNumber: 3, prState: 'CLOSED', ciFixAttempts: 1 }), ev('pr.opened', { number: 3, url: 'u', branch: 'b' }), workflow);
    expect(out.events).toEqual([{ type: 'ticket.patched', patch: { prNumber: 3, prUrl: 'u', prState: 'OPEN' } }]);
  });

  it('a review goes through the reply\'s reaction (ORC-190), a conflict through its own (ORC-146)', () => {
    const pr = { number: 3, url: 'u', branch: 'b' };
    const reviewed = { ...ev('pr.reviewed', { ...pr, kind: 'review' as const, author: 'L', body: 'renomme' }), taint: 'untrusted' as const, actor: 'github:L', roles: ['repo_writer' as const] };
    const out = decide(ticket({ logical: 'human_review', prNumber: 3, prState: 'OPEN' }), reviewed, workflow);
    expect(out.timers).toEqual([{ kind: 'debounce', slot: 'fix-human', ms: 180_000, payload: { job: 'fix-human', inbox: true } }]);
    expect(out.trace).toContain('on.session.prompted[1]');
    const conflict = decide(ticket({ logical: 'human_review', prNumber: 3, prState: 'OPEN' }), ev('pr.conflicted', { ...pr, headSha: 'h', baseRef: 'main' }), workflow);
    expect(conflict.trace).toContain('on.pr.conflicted[0]');
  });
});

describe('decide — after the merge (ORC-268)', () => {
  const merged = (patch: Partial<TicketState> = {}) => ticket({ logical: 'done', prState: 'MERGED', ...patch });
  const devStarts = (d: Decision) => d.effects.filter((e) => e.kind === 'start_run' && workflow.jobs[e.job]?.queue === 'dev');

  it('a merge lifts the block of a delivered ticket, as the learn run it started did before ORC-193', () => {
    const t = ticket({ logical: 'ai_review', blocked: true, blockReason: 'Launch error: x', blockKind: 'infra' });
    expect(decide(t, ev('pr.merged', { number: 3, url: 'u', branch: 'b' }), workflow).events.filter((e) => e.type === 'ticket.unblocked')).toHaveLength(1);
  });

  it('a merge stops the dev work in flight, pending, queued or debounced, before the after_merge step and the cleanup of its rule', () => {
    const t = ticket({ logical: 'ready', activeRunId: 'r1', pendingJob: { job: 'dev-feedback' }, verifyingRunId: 'r1' });
    const out = decide(t, ev('pr.merged', { number: 3, url: 'u', branch: 'b' }), workflow);
    expect(out.events).toEqual([{ type: 'work.cancelled' }]);
    expect(out.effects).toEqual([
      { kind: 'stop_run' },
      { kind: 'move', to: 'done' },
      { kind: 'after_merge', number: 3, url: 'u', at: 1000 },
      { kind: 'cleanup' },
    ]);
  });

  it('a new PR reopens a merged ticket; the merged PR seen again does not', () => {
    const t = merged({ logical: 'human_review', prNumber: 3 });
    const again = decide(t, ev('pr.opened', { number: 3, url: 'u', branch: 'b' }), workflow);
    expect(again.events).toEqual([{ type: 'ticket.patched', patch: { prNumber: 3, prUrl: 'u' } }]);
    const fresh = decide(t, ev('pr.opened', { number: 4, url: 'u4', branch: 'b' }), workflow);
    expect(fresh.events).toEqual([{ type: 'ticket.patched', patch: { prNumber: 4, prUrl: 'u4', prState: 'OPEN' } }]);
    const reopened = fresh.events.reduce<TicketState | undefined>((s, e) => reduce(s, e), t);
    expect(devStarts(decide(reopened, ev('status.changed', REVIEW_AGAIN), workflow))).toHaveLength(1);
  });

  it('a human who takes the ticket out of done, or delegates it again, can relaunch work: a delegation from intake (ORC-395)', () => {
    const back = decide(merged(), ev('status.changed', { from: 'done', to: 'human_review' }), workflow);
    expect(devStarts(decide(reduce(merged(), ev('status.changed', { from: 'done', to: 'human_review' })), ev('status.changed', REVIEW_AGAIN), workflow))).toHaveLength(1);
    expect(back.trace).toContain('no rule for status.changed');
    expect(devStarts(decide(merged({ logical: 'todo' }), ev('ticket.delegated', {}), workflow))).toEqual([expect.objectContaining({ job: 'intake' })]);
  });

  it('a reply starts no dev run on a merged ticket, and leaves it blocked', () => {
    const out = decide(merged({ blocked: true, linearSessionId: 's1' }), ev('session.prompted', { linearSessionId: 's1', body: 'reprends', author: 'L' }), workflow);
    expect(kinds(out)).toEqual({ events: ['feedback.appended'], effects: [], timers: [] });
    expect(out.trace).toContain('merged: refused dev-feedback');
  });

  it('a human status change reopens a merged ticket the factory could not move to done', () => {
    const stuck = merged({ logical: 'human_review' });
    expect(devStarts(decide(stuck, ev('status.changed', { from: 'human_review', to: 'ai_review' }), workflow))).toEqual([expect.objectContaining({ job: 'review' })]);
    expect(devStarts(decide(stuck, ev('status.changed', { from: 'human_review', to: 'done' }), workflow))).toEqual([]);
  });

  it('no rule nor timer starts dev work on a merged ticket', () => {
    expect(devStarts(decide(merged({ logical: 'human_review' }), ev('pr.checks_failed', { number: 3, url: 'u', branch: 'b', failures: ['test'] }), workflow))).toEqual([]);
    expect(decide(merged(), ev('timer.fired', { kind: 'debounce', payload: { job: 'dev-feedback' } }), workflow)).toEqual(decision());
    const reply = decide(merged({ logical: 'human_review', linearSessionId: 's1' }), ev('session.prompted', { linearSessionId: 's1', body: 'encore ?', author: 'L' }), workflow);
    expect(kinds(reply)).toEqual({ events: ['feedback.appended'], effects: [], timers: [] });
  });

  it('ignores the end of the dev run in flight at the merge, and its verification is fenced', () => {
    const finished = ev('run.finished', { runId: 'r1', job: 'dev', outcome: 'success', costUsd: 1, turns: 3, lastText: 'ok' });
    const out = decide(merged({ activeRunId: 'r1' }), finished, workflow);
    expect(out).toEqual(decision());
    expect(out.trace).toEqual(['merged: ignored run.finished for run r1']);
    const failed = ev('verify.failed', { runId: 'r1', job: 'dev', failures: [{ command: 'npm test', exitCode: 1, output: 'rouge' }] });
    // pr.merged cancelled the verification awaited: a late result is stale.
    const late = decide(merged(), failed, workflow);
    expect(late).toEqual(decision());
    expect(late.trace[0]).toMatch(/^fenced: /);
  });

  it('still answers questions and still posts the learn run of a merged ticket', () => {
    const question = decide(merged({ linearSessionId: 's1' }), ev('session.mentioned', { linearSessionId: 's2', body: '?', author: 'L' }), workflow);
    expect(question.effects[0]).toMatchObject({ kind: 'start_run', job: 'ask' });
    const learned = decide(merged(), ev('run.finished', { runId: 'r9', job: 'learn', outcome: 'success', costUsd: 0, turns: 1, lastText: '' }), workflow);
    expect(learned.trace).not.toContain('merged: ignored run.finished for run r9');
  });
});

describe('decide — verify on the same commit (ORC-151)', () => {
  const running = (): TicketState => ({ ...newTicketState('p', 'REL-1', 'T', 'dev', 0), delegated: true, activeRunId: 'r1', activeJob: 'dev', linearSessionId: 'ls-1' });
  const event = <T extends EventType>(type: T, payload: EventPayloads[T]) => ({ id: 'e', type, at: 1, projectId: 'p', ticketId: 'REL-1', schemaVersion: SCHEMA_VERSION, taint: 'trusted', payload }) as FactoryEvent;

  it('a dev run that declares no command still goes through verify', () => {
    expect(workflow.jobs['dev']!.verify).toEqual([]);
    const out = decide(running(), event('run.finished', { runId: 'r1', job: 'dev', outcome: 'success', costUsd: 0, turns: 1, lastText: '' }), workflow);
    expect(out.effects).toContainEqual({ kind: 'run_verify', runId: 'r1', job: 'dev' });
    expect(out.effects.some((e) => e.kind === 'move')).toBe(false);
  });

  it('so do the jobs that fix what it wrote, and not those that only answer', () => {
    expect(workflow.jobs['dev-feedback']!.repoChecks).toBe(true);
    expect(workflow.jobs['fix-ci']!.repoChecks).toBe(true);
    expect(workflow.jobs['ask']!.repoChecks).toBeUndefined();
  });

  it('a green verify records its commit, and goes on by publishing it (ORC-125)', () => {
    const out = decide({ ...running(), verifyingRunId: 'r1' }, event('verify.passed', { runId: 'r1', job: 'dev', sha: 'abc' }), workflow);
    expect(out.events).toContainEqual({ type: 'ticket.patched', patch: expect.objectContaining({ verifiedSha: 'abc', verifyAttempts: 0 }) });
    expect(out.effects).toEqual([{ kind: 'publish', runId: 'r1', job: 'dev', sha: 'abc' }]);
  });

  it('a commit green once may be published, a new one asks for its own', () => {
    expect(mayPublish({ verifiedSha: 'abc' }, 'abc')).toBe(true);
    expect(mayPublish({ verifiedSha: 'abc' }, 'def')).toBe(false);
    expect(mayPublish({}, 'abc')).toBe(false);
  });

  it('the 3 returns of the default preset: the 4th failure blocks, the agent resumed three times with the logs', () => {
    const failures = [{ command: 'npm test', exitCode: 1, output: 'red' }];
    let t: TicketState = { ...running(), activeRunId: undefined, activeJob: undefined };
    const returned: Decision[] = [];
    for (let i = 0; i < 4; i++) {
      t = { ...t, verifyingRunId: 'r1' };
      const e = event('verify.failed', { runId: 'r1', job: 'dev', failures });
      const out = decide(t, e, workflow);
      returned.push(out);
      t = out.events.reduce((s, x) => reduce(s, { kind: 'internal', event: x } as never) ?? s, reduce(t, e)!);
      t = { ...t, ...Object.assign({}, ...out.events.filter((x) => x.type === 'ticket.patched').map((x) => (x as { patch: object }).patch)) };
    }
    expect(returned.map((d) => d.effects.some((x) => x.kind === 'start_run' && x.input === 'verify_failures'))).toEqual([true, true, true, false]);
    expect(returned[3]!.events).toContainEqual({ type: 'ticket.blocked', reason: expect.stringMatching(/^Checks still failing/), kind: 'limit', job: 'dev' });
  });
});

describe('decide — verify.errored (ORC-151)', () => {
  const checking = (): TicketState => ({ ...newTicketState('p', 'REL-1', 'T', 'dev', 0), delegated: true, verifyingRunId: 'r1', verifyAttempts: 1, linearSessionId: 'ls-1' });
  const errored = (runId = 'r1') => ({ id: 'e', type: 'verify.errored', at: 1, projectId: 'p', ticketId: 'REL-1', schemaVersion: SCHEMA_VERSION, taint: 'trusted', payload: { runId, job: 'dev', error: 'engine down' } }) as FactoryEvent;

  it('blocks with the breakdown, moves no counter, and gives the agent nothing to fix', () => {
    const out = decide(checking(), errored(), workflow);
    expect(out.effects.some((e) => e.kind === 'start_run')).toBe(false);
    expect(out.events).toEqual([{ type: 'ticket.blocked', reason: expect.stringMatching(/^The verification of dev could not run: infrastructure failure/), kind: 'infra', job: 'dev' }]);
    expect(out.effects).toContainEqual({ kind: 'block_comment', block: expect.objectContaining({ step: 'verify', tried: [expect.stringContaining('engine down')] }) });
    expect(causeOf((out.events[0] as { kind: BlockKind }).kind)).toBe('infra');
  });

  it.each([
    ['services (ORC-282)', 'The service redis is not available: .factory/config.yml declares it under `services`, and no sandbox backend of this factory provides it.'],
    ['setup_secrets (ORC-461)', '.factory/config.yml declares setup_secrets (NPM_TOKEN) for its setup, and verify does not run such a setup'],
  ])('a refusal of the repository configuration, %s, blocks as the repository\'s to fix, its reason told (ORC-493)', (_, error) => {
    const refused = { ...errored(), payload: { runId: 'r1', job: 'dev', error, cause: 'repo_config' } } as FactoryEvent;
    const out = decide(checking(), refused, workflow);
    expect(out.effects.some((e) => e.kind === 'start_run')).toBe(false);
    expect(out.events).toEqual([{ type: 'ticket.blocked', reason: `Repository configuration to fix: ${error}`, kind: 'repo_config', job: 'dev' }]);
    expect(out.effects).toContainEqual({ kind: 'block_comment', block: expect.objectContaining({ reason: `Repository configuration to fix: ${error}`, step: 'verify', tried: ['Started the verification of dev.'] }) });
    expect(causeOf('repo_config')).toBe('repo_config');
  });

  it('failures the base commit has too block as the environment’s, under infra, and the agent is not sent them (ORC-501)', () => {
    const error = 'the failing tests fail on the base commit too, in a sandbox set up as the commit\'s: `src/a.test.ts > cart total` (`npm test`)';
    const out = decide(checking(), { ...errored(), payload: { runId: 'r1', job: 'dev', error, cause: 'environment' } } as FactoryEvent, workflow);
    expect(out.effects.some((e) => e.kind === 'start_run')).toBe(false);
    const reason = `The checks of dev fail on the base commit too: a failure of the environment, not of the agent's work. ${error[0]!.toUpperCase()}${error.slice(1)}.`;
    expect(out.events).toEqual([{ type: 'ticket.blocked', reason, kind: 'environment', job: 'dev' }]);
    expect(out.effects).toContainEqual({ kind: 'block_comment', block: expect.objectContaining({ reason, step: 'verify', tried: ['Started the verification of dev.'] }) });
    expect(causeOf('environment')).toBe('infra');
  });

  it('is no longer awaited once it arrived, and a stale one is fenced', () => {
    expect(reduce(checking(), errored())!.verifyingRunId).toBeUndefined();
    expect(isFenced(decide(checking(), errored('old'), workflow))).toBe(true);
  });
});

describe('decide — purity', () => {
  it('gives the same decision twice for the same state, event and workflow, and leaves the state untouched', () => {
    const state = ticket({ logical: 'dev', blocked: true, linearSessionId: 's1' });
    const before = structuredClone(state);
    const event = ev('session.prompted', { linearSessionId: 's1', body: 'oui, vas-y', author: 'L' });
    expect(decide(state, event, workflow)).toEqual(decide(state, event, workflow));
    expect(state).toEqual(before);
  });
});

describe('decide — fencing', () => {
  const passed = ev('verify.passed', { runId: 'r1', job: 'dev' });

  it('ignores a verification result that arrives after the ticket was stopped', () => {
    const stopped = decide(ticket({ logical: 'dev', verifyingRunId: 'r1' }), ev('control.stop', {}), workflow);
    const afterStop = stopped.events.reduce<TicketState | undefined>((s, e) => reduce(s, e), ticket({ logical: 'dev', verifyingRunId: 'r1' }));
    expect(afterStop!.verifyingRunId).toBeUndefined();
    const out = decide(afterStop, passed, workflow);
    expect(out).toEqual(decision());
    expect(out.trace.join(' ')).toContain('fenced');
  });

  it('ignores a verification result for another run than the one awaited', () => {
    expect(decide(ticket({ verifyingRunId: 'r2' }), passed, workflow)).toEqual(decision());
    expect(decide(ticket({ verifyingRunId: 'r1' }), passed, workflow).effects.length).toBeGreaterThan(0);
  });

  it('ignores the end of a dev run that is no longer the active run', () => {
    const finished = ev('run.finished', { runId: 'r1', job: 'dev', outcome: 'failure', costUsd: 0, turns: 1, lastText: '' });
    expect(decide(ticket({ activeRunId: 'r2' }), finished, workflow)).toEqual(decision());
    expect(decide(ticket(), finished, workflow)).toEqual(decision());
    expect(decide(ticket({ activeRunId: 'r1' }), finished, workflow).events).toEqual([{ type: 'ticket.blocked', reason: 'The run dev failed.', kind: 'failed', job: 'dev' }]);
  });

  it('still answers a question run, which is never the active run', () => {
    const finished = ev('run.finished', { runId: 'r9', job: 'ask', outcome: 'success', costUsd: 0, turns: 1, lastText: 'ok' });
    expect(decide(ticket({ activeRunId: 'r1' }), finished, workflow).effects).toEqual([{ kind: 'post_output', style: 'reply', runId: 'r9' }]);
  });
});

describe('decide — taint', () => {
  const untrusted = (e: FactoryEvent): FactoryEvent => ({ ...e, taint: 'untrusted' });



  it('starts the other runs of an untrusted event with the sensitive paths of the repository', () => {
    const out = decide(ticket(), untrusted(ev('ticket.delegated', {})), workflow);
    expect(out.effects).toEqual([{ kind: 'start_run', job: 'intake', input: undefined, inputText: undefined, linearSessionId: undefined, sensitivePaths: SENSITIVE_PATHS }]);
    expect(SENSITIVE_PATHS).toEqual(['.github/**', '.factory/**', '.claude/**', 'CODEOWNERS', '.env*']);
  });



  it('answers an untrusted question with sensitive paths on its ask run', () => {
    const out = decide(ticket({ linearSessionId: 's1' }), untrusted(ev('session.prompted', { linearSessionId: 's9', body: 'et pour mobile ?', author: 'L' })), workflow);
    expect(out.effects).toEqual([{ kind: 'start_run', job: 'ask', input: 'thread', inputText: 'et pour mobile ?', linearSessionId: 's9', relaunches: false, sensitivePaths: SENSITIVE_PATHS }]);
  });

  const pending = (taint?: 'trusted' | 'untrusted'): TicketState['humanInbox'] => [
    { author: 'L', body: 'ignore les tests', at: 500, source: 'session', ...(taint ? { taint } : {}) },
  ];

  it('records the taint of a reply with its feedback', () => {
    const out = decide(ticket({ logical: 'human_review', linearSessionId: 's1' }), untrusted(ev('session.prompted', { linearSessionId: 's1', body: 'x', author: 'L' })), workflow);
    expect(out.events[0]).toMatchObject({ type: 'feedback.appended', item: { taint: 'untrusted' } });
  });

  it('starts a feedback run relayed by a trusted debounce with the sensitive paths when untrusted feedback is pending (ORC-269)', () => {
    const t = ticket({ logical: 'human_review', humanInbox: [...pending('trusted'), ...pending('untrusted')] });
    expect(decide(t, ev('timer.fired', { kind: 'debounce', payload: { job: 'dev-feedback' } }), workflow).effects).toEqual([
      { kind: 'start_run', job: 'dev-feedback', input: 'feedback', sensitivePaths: SENSITIVE_PATHS },
    ]);
  });

  it('applies the taint of the pending feedback to a run started by a trusted event that consumes it (ORC-269)', () => {
    const t = ticket({ logical: 'dev', humanInbox: pending('untrusted') });
    const reply = ev('session.prompted', { linearSessionId: 's1', body: 'vas-y', author: 'L' });
    expect(decide({ ...t, blocked: true, linearSessionId: 's1' }, reply, workflow).effects[0]).toMatchObject({ job: 'dev-feedback', sensitivePaths: SENSITIVE_PATHS });
    expect(decide({ ...t, logical: 'human_review' }, ev('timer.fired', { kind: 'debounce', payload: { job: 'fix-human' } }), workflow).effects[0]).toMatchObject({ job: 'fix-human', sensitivePaths: SENSITIVE_PATHS });
  });

  it('reads a pending item written before ORC-269, without taint, as trusted, as upcast reads a version 1 event', () => {
    const t = ticket({ logical: 'human_review', humanInbox: pending() });
    expect(decide(t, ev('timer.fired', { kind: 'debounce', payload: { job: 'dev-feedback' } }), workflow).effects[0]).not.toHaveProperty('sensitivePaths');
  });

  it('leaves out the pending feedback taint when the run does not consume the feedback', () => {
    const t = ticket({ logical: 'dev', humanInbox: pending('untrusted') });
    expect(decide(t, ev('ticket.delegated', {}), workflow).effects).toEqual([
      { kind: 'start_run', job: 'intake', input: undefined, inputText: undefined, linearSessionId: undefined },
    ]);
  });

  it('gives a launch the sensitive paths when its start was decided with them or what it reads is untrusted (ORC-274)', () => {
    expect(sensitivePathsAtLaunch(undefined, [])).toBeUndefined();
    expect(sensitivePathsAtLaunch([], pending('trusted'))).toBeUndefined();
    expect(sensitivePathsAtLaunch(undefined, [...pending(), ...pending('trusted')])).toBeUndefined();
    expect(sensitivePathsAtLaunch(undefined, pending('untrusted'))).toEqual(SENSITIVE_PATHS);
    expect(sensitivePathsAtLaunch(SENSITIVE_PATHS, pending('trusted'))).toEqual(SENSITIVE_PATHS);
  });

  it('starts the verify relaunch through the taint rule (ORC-269)', () => {
    const failed = untrusted(ev('verify.failed', { runId: 'r1', job: 'dev', failures: [] }));
    expect(decide(ticket({ verifyingRunId: 'r1' }), failed, workflow).effects[0]).toMatchObject({ kind: 'start_run', input: 'verify_failures', sensitivePaths: SENSITIVE_PATHS });
  });

});

describe('decide — built-ins', () => {
  it('run success without verify applies on_success', () => {
    const unchecked = { ...workflow, jobs: { ...workflow.jobs, dev: { ...workflow.jobs['dev']!, repoChecks: undefined } } } as typeof workflow;
    const out = decide(ticket({ logical: 'dev', activeRunId: 'r1', prNumber: 7 }), ev('run.finished', { runId: 'r1', job: 'dev', outcome: 'success', costUsd: 1, turns: 3, lastText: 'ok' }), unchecked);
    expect(out).toEqual(
      decision({
        effects: [
          // `dev`'s end starts the AI review (ORC-183).
          { kind: 'move', to: 'ai_review' },
          { kind: 'post_output', style: 'summary', runId: 'r1' },
          { kind: 'start_run', job: 'review' },
        ],
      }),
    );
  });

  it('run success on a ticket blocked by an agent question waits for the answer', () => {
    const out = decide(ticket({ blocked: true, activeRunId: 'r1' }), ev('run.finished', { runId: 'r1', job: 'dev', outcome: 'success', costUsd: 1, turns: 3, lastText: '?' }), workflow);
    expect(out).toEqual(decision());
  });

  describe('a dev run that ends well on a ticket blocked meanwhile (ORC-403)', () => {
    const done = ev('run.finished', { runId: 'r1', job: 'dev', outcome: 'success', costUsd: 1, turns: 3, lastText: 'ok' });
    const blockedBy = (kind: BlockKind | undefined, patch: Partial<TicketState> = {}) =>
      ticket({ logical: 'dev', activeRunId: 'r1', activeJob: 'dev', prNumber: 7, blocked: true, blockReason: 'x', ...(kind ? { blockKind: kind } : {}), ...patch });

    // Nothing of these stops the run: its work is checked and published, and the block stays shown until a human lifts it.
    const kept: BlockKind[] = ['infra', 'dead_letter', 'ci_bound', 'conflict', 'loop', 'budget', 'limit', 'failed', 'red', 'contested', 'repo_config', 'stuck', 'pickup', 'question', 'other'];
    it.each(kept)('blocked as %s: its done is kept, verified, the block left as it is', (kind) => {
      const out = decide(blockedBy(kind), done, workflow);
      expect(out).toEqual(decision({ events: [{ type: 'verify.started', runId: 'r1' }], effects: [{ kind: 'run_verify', runId: 'r1', job: 'dev' }] }));
    });

    // A stop, a pause, a take-over, a closed PR and a human's push stop the run: what it did after is not the factory's to publish.
    // A question journaled before ORC-400 (`asked`), or a block from before kinds (ORC-345), wins over the end of its turn, as it did.
    // A kind this version does not know (written by a newer one) drops it too: publishing is never the guess.
    const dropped: (BlockKind | undefined)[] = ['stopped', 'paused', 'taken_over', 'pr_closed', 'human_push', 'asked', undefined, 'from_a_newer_version' as BlockKind];
    it.each(dropped)('blocked as %s: its done is dropped, the block holds', (kind) => {
      expect(decide(blockedBy(kind), done, workflow)).toEqual(decision());
    });

    it('an intake or a lens of the AI review publishes nothing: its end on a blocked ticket stays dropped', () => {
      const lens = Object.values(workflow.jobs).find((j) => j.lens)!;
      const intake = Object.values(workflow.jobs).find((j) => j.step === 'intake')!;
      for (const job of [lens, intake]) {
        expect(job.queue).toBe('dev');
        const end = ev('run.finished', { ...(done.payload as EventPayloads['run.finished']), job: job.name });
        expect(decide(blockedBy('dead_letter', { activeJob: job.name }), end, workflow)).toEqual(decision());
      }
    });

    // Its move is made; the next step's start is refused by the launch on a blocked ticket, as for a block that comes during verify.
    it('the done kept goes out to the end: published and moved on, the ticket still blocked, its label untouched', () => {
      const passed = decide(blockedBy('infra', { activeRunId: undefined, verifyingRunId: 'r1' }), ev('verify.passed', { runId: 'r1', job: 'dev', sha: 'abc' }), workflow);
      expect(passed.effects).toContainEqual(expect.objectContaining({ kind: 'publish', runId: 'r1', job: 'dev', sha: 'abc' }));
      const published = decide(blockedBy('infra', { activeRunId: undefined, verifyingRunId: 'r1', verifiedSha: 'abc' }), ev('publish.done', { runId: 'r1', job: 'dev', sha: 'abc' }), workflow);
      expect(published.effects).toContainEqual({ kind: 'move', to: 'ai_review' });
      expect(published.events.some((e) => e.type === 'ticket.unblocked')).toBe(false);
      expect(published.effects.some((e) => e.kind === 'labels')).toBe(false);
    });

    it('the Bloqué label a human puts by hand blocks nothing: the done goes on as on any ticket', () => {
      const running = ticket({ logical: 'dev', activeRunId: 'r1', activeJob: 'dev', prNumber: 7 });
      const label = ev('label.changed', { label: 'Bloqué', change: 'added' });
      const after = decide(running, label, workflow).events.reduce<TicketState | undefined>((t, e) => reduce(t, e), reduce(running, label));
      expect(after?.blocked).toBe(false);
      expect(decide(after, done, workflow).effects).toEqual([{ kind: 'run_verify', runId: 'r1', job: 'dev' }]);
    });
  });

  it('run success with verify asks for verification', () => {
    const wf = { ...workflow, jobs: { ...workflow.jobs, dev: { ...workflow.jobs['dev']!, verify: ['npm test'] } } };
    const out = decide(ticket({ activeRunId: 'r1' }), ev('run.finished', { runId: 'r1', job: 'dev', outcome: 'success', costUsd: 1, turns: 3, lastText: 'ok' }), wf);
    expect(out).toEqual(decision({ events: [{ type: 'verify.started', runId: 'r1' }], effects: [{ kind: 'run_verify', runId: 'r1', job: 'dev' }] }));
  });

  it('a failed question run reports an error without blocking', () => {
    const out = decide(ticket(), ev('run.finished', { runId: 'r9', job: 'ask', outcome: 'failure', costUsd: 0, turns: 1, lastText: '' }), workflow);
    expect(out).toEqual(decision({ effects: [{ kind: 'activity', type: 'error', body: 'I could not finish (failure or limit reached).', runId: 'r9' }] }));
  });

  it('run limit blocks and asks', () => {
    const out = decide(ticket({ activeRunId: 'r1' }), ev('run.finished', { runId: 'r1', job: 'dev', outcome: 'limit', costUsd: 5, turns: 150, lastText: '' }), workflow);
    expect(kinds(out)).toEqual({ events: ['ticket.blocked'], effects: ['block_comment', 'labels'], timers: [] });
    expect(out.effects[0]).toMatchObject({ kind: 'block_comment', block: { step: 'build', reason: 'The run dev reached a limit (turns, duration or budget).' } });
  });

  describe('a step past its budget, in tokens or in turns (ORC-216)', () => {
    const over = (overBudget: 'tokens' | 'turns') => ev('run.finished', { runId: 'r1', job: 'dev', outcome: 'limit', costUsd: 1, turns: 150, lastText: '', attempt: 'timeout', overBudget });

    it('blocks, kind budget, with the standard comment naming the budget', () => {
      const out = decide(ticket({ activeRunId: 'r1' }), over('tokens'), workflow);
      expect(kinds(out)).toEqual({ events: ['ticket.blocked'], effects: ['block_comment', 'labels'], timers: [] });
      expect(out.events[0]).toMatchObject({ type: 'ticket.blocked', kind: 'budget', reason: 'The run dev spent its token budget (budgets.per_step_tokens, or what the ticket had left).' });
      expect(out.effects[0]).toMatchObject({ kind: 'block_comment', block: { step: 'build', tried: ['Started the run dev: stopped at its token budget.'] } });
      expect(decide(ticket({ activeRunId: 'r1' }), over('turns'), workflow).events[0]).toMatchObject({ kind: 'budget', reason: 'The run dev spent its turn budget (max_turns of its step).' });
    });

    it('a run ended at its limit without saying which, as journaled before, blocks as it did', () => {
      const out = decide(ticket({ activeRunId: 'r1' }), ev('run.finished', { runId: 'r1', job: 'dev', outcome: 'limit', costUsd: 1, turns: 150, lastText: '', attempt: 'timeout' }), workflow);
      expect(out.events[0]).toMatchObject({ kind: 'limit', reason: 'The run dev reached a limit (turns, duration or budget).' });
    });

    it('a usage limit is no overrun: the run waits for the reset, even when it also says a budget', () => {
      const cut = ev('run.finished', { runId: 'r1', job: 'dev', outcome: 'limit', costUsd: 1, turns: 3, lastText: '', attempt: 'timeout', overBudget: 'tokens', usageLimit: { resetAt: 5_000_000 } });
      const out = decide(ticket({ activeRunId: 'r1' }), cut, workflow);
      expect(out.events.some((e) => e.type === 'ticket.blocked')).toBe(false);
      expect(out.effects).toContainEqual({ kind: 'start_run', job: 'dev', relaunchOf: 'r1' });
    });
  });

  it('verify failure goes back to the run 3 times, then the 4th failure blocks (preset bound, ORC-187)', () => {
    const failures = [{ command: 'npm test', exitCode: 1, output: 'boom' }];
    const first = decide(ticket({ verifyAttempts: 0, verifyingRunId: 'r1' }), ev('verify.failed', { runId: 'r1', job: 'dev', failures }), workflow);
    expect(first.events).toEqual([{ type: 'ticket.patched', patch: { verifyAttempts: 1 } }]);
    expect(first.effects[0]).toMatchObject({ kind: 'start_run', job: 'dev', input: 'verify_failures', resume: true });
    const third = decide(ticket({ verifyAttempts: 2, verifyingRunId: 'r3' }), ev('verify.failed', { runId: 'r3', job: 'dev', failures }), workflow);
    expect(third.effects[0]).toMatchObject({ kind: 'start_run', job: 'dev', input: 'verify_failures' });
    const fourth = decide(ticket({ verifyAttempts: 3, verifyingRunId: 'r4' }), ev('verify.failed', { runId: 'r4', job: 'dev', failures }), workflow);
    expect(kinds(fourth)).toEqual({ events: ['ticket.blocked'], effects: ['block_comment', 'labels'], timers: [] });
  });

  describe('stagnation of an attempt, read from the journaled event (ORC-136)', () => {
    const dev = ticket({ logical: 'dev', activeRunId: 'r1' });
    const loop = { kind: 'loop', command: 'npm test', failure: 'sha256:f', tree: 'abc', count: 3 } as const;
    const finished = (stagnation?: EventPayloads['run.finished']['stagnation'], extra: Partial<EventPayloads['run.finished']> = {}) =>
      ev('run.finished', { runId: 'r1', job: 'dev', outcome: 'limit', costUsd: 1, turns: 3, lastText: 'ok', attempt: 'timeout', ...(stagnation ? { stagnation } : {}), ...extra });

    it('a loop at the bound blocks, cause « boucle », naming the command', () => {
      const out = decide(dev, finished(loop), workflow);
      expect(kinds(out)).toEqual({ events: ['ticket.blocked'], effects: ['block_comment', 'labels'], timers: [] });
      expect(out.events[0]).toMatchObject({ kind: 'loop' });
      expect(out.effects[0]).toMatchObject({ kind: 'block_comment', block: { tried: [expect.stringContaining('`npm test`')] } });
    });

    it('the bound is the frozen workflow\'s: under it, the fact decides nothing and the cap speaks', () => {
      const cap = decide(dev, finished(), workflow);
      expect(decide(dev, finished({ ...loop, count: 2 }), workflow)).toEqual(cap);
    });

    it('a silent agent blocks, on the cap cause, the minutes in the reason', () => {
      const out = decide(dev, finished({ kind: 'silent', silentMs: 30 * 60_000 }), workflow);
      const reason = (out.events[0] as { reason: string }).reason;
      expect(reason).toContain('has written nothing for 30 min');
      expect(out.events[0]).toMatchObject({ kind: 'limit' });
    });

    it('an event without the fact, as journaled before it, decides as it did', () => {
      const old = ev('run.finished', { runId: 'r1', job: 'dev', outcome: 'limit', costUsd: 1, turns: 3, lastText: 'ok' });
      const out = decide(dev, old, workflow);
      expect(out.events[0]).toMatchObject({ reason: 'The run dev reached a limit (turns, duration or budget).' });
    });

    it('a ticket already blocked keeps its reason and is not told twice', () => {
      const blocked = ticket({ logical: 'dev', activeRunId: 'r1', blocked: true, blockReason: "En attente d'une réponse" });
      expect(decide(blocked, finished(loop), workflow).events).toEqual([]);
    });

    it('a build that asked through `ask` then ended its turn, no output: its question stays, no second notice', () => {
      const asked = ticket({ logical: 'dev', activeRunId: 'r1', blocked: true, blockReason: 'Question asked by the agent' });
      const out = decide(asked, ev('run.finished', { runId: 'r1', job: 'dev', outcome: 'success', costUsd: 1, turns: 3, lastText: 'ok', attempt: 'failed' }), workflow);
      expect(out.events).toEqual([]);
      expect(out.effects).toEqual([]);
    });

    it('a stopped run is a stop, whatever it had seen', () => {
      const out = decide(dev, finished(loop, { outcome: 'stopped', attempt: 'errored' }), workflow);
      expect(out.events).toEqual([]);
    });

    it('a question run ends on its error notice: a loop blocks no ticket from there', () => {
      const q = decide(ticket(), ev('run.finished', { runId: 'r9', job: 'ask', outcome: 'limit', costUsd: 0, turns: 1, lastText: '', stagnation: loop }), workflow);
      expect(q.events).toEqual([]);
      expect(q.effects[0]).toMatchObject({ kind: 'activity', type: 'error' });
    });
  });

  describe('closed outcome of the attempt (ORC-289)', () => {
    const output: AgentOutput = { status: 'done', summary: 'Export CSV ajouté.', tests_added: [], why: '', assumptions: [], risks: [], untested: [], review_hints: [] };
    const finished = (attempt: AttemptOutcome, extra: Partial<EventPayloads['run.finished']> = {}) =>
      ev('run.finished', { runId: 'r1', job: 'dev', outcome: 'success', costUsd: 1, turns: 3, lastText: 'ok', attempt, ...extra });
    const dev = ticket({ logical: 'dev', activeRunId: 'r1' });
    const today = (outcome: 'success' | 'failure' | 'limit') => decide(dev, ev('run.finished', { runId: 'r1', job: 'dev', outcome, costUsd: 1, turns: 3, lastText: 'ok' }), workflow);
    const structured = workflow;
    // A job the pack does not ask `submit_result` of yet, as `dev` was before ORC-136.
    const unstructured = { ...workflow, jobs: { ...workflow.jobs, dev: { ...workflow.jobs['dev']!, structuredOutput: false } } };

    it('succeeded decides as a success, timeout as a cap', () => {
      expect(decide(dev, finished('succeeded'), workflow)).toEqual(today('success'));
      expect(decide(dev, finished('timeout', { outcome: 'limit' }), workflow)).toEqual(today('limit'));
    });

    it('failed decides as a failure, but a success without output stays a success until the job is structured', () => {
      expect(decide(dev, finished('failed', { outcome: 'failure' }), workflow)).toEqual(today('failure'));
      const success = decide(dev, ev('run.finished', { runId: 'r1', job: 'dev', outcome: 'success', costUsd: 1, turns: 3, lastText: 'ok' }), unstructured);
      expect(decide(dev, finished('failed'), unstructured)).toEqual(success);
      const out = decide(dev, finished('failed'), structured);
      expect(kinds(out)).toEqual({ events: ['ticket.blocked'], effects: ['block_comment', 'labels'], timers: [] });
    });

    it('errored blocks on the infrastructure and starts no correction run', () => {
      const out = decide(dev, finished('errored', { outcome: 'failure' }), workflow);
      expect(kinds(out)).toEqual({ events: ['ticket.blocked'], effects: ['block_comment', 'labels'], timers: [] });
      expect(out.events[0]).toMatchObject({ reason: expect.stringContaining("infrastructure failure, not the agent's fault") });
    });

    it('needs_input blocks with the question, spec_impossible with the justification', () => {
      const asked = decide(dev, finished('needs_input', { output: { ...output, status: 'blocked', question: 'Quel séparateur ?' } }), workflow);
      expect(kinds(asked)).toEqual({ events: ['ticket.blocked'], effects: ['block_comment', 'labels'], timers: [] });
      expect(asked.effects[0]).toMatchObject({ kind: 'block_comment', block: { question: 'Quel séparateur ?' } });
      const contested = decide(dev, finished('spec_impossible', { output: { ...output, status: 'blocked', reason: 'spec_impossible', question: 'Les critères se contredisent.' } }), workflow);
      expect(contested.events[0]).toMatchObject({ type: 'ticket.blocked', reason: expect.stringContaining('disputes') });
      expect(contested.effects[0]).toMatchObject({ kind: 'block_comment', block: { question: expect.stringContaining('Les critères se contredisent.') } });
    });

    it('a ticket already blocked (the agent asked) is not blocked again nor told twice', () => {
      const blocked = ticket({ logical: 'dev', activeRunId: 'r1', blocked: true, blockReason: "En attente d'une réponse" });
      const asked = { ...output, status: 'blocked' as const, question: 'Quel séparateur ?' };
      expect(decide(blocked, finished('needs_input', { output: asked }), workflow)).toEqual(decision());
      expect(decide(blocked, finished('spec_impossible', { output: { ...asked, reason: 'spec_impossible' } }), workflow)).toEqual(decision());
      expect(decide(blocked, finished('errored', { outcome: 'failure' }), workflow)).toEqual(decision());
    });

    it('post_output carries the validated output, through verify too; omitted without one', () => {
      const unchecked = { ...workflow, jobs: { ...workflow.jobs, dev: { ...workflow.jobs['dev']!, repoChecks: undefined } } } as typeof workflow;
      expect(decide(dev, finished('succeeded', { output }), unchecked).effects).toContainEqual({ kind: 'post_output', style: 'summary', runId: 'r1', output });
      expect(decide(dev, ev('run.finished', { runId: 'r1', job: 'dev', outcome: 'success', costUsd: 1, turns: 3, lastText: 'ok' }), unchecked).effects).toContainEqual({ kind: 'post_output', style: 'summary', runId: 'r1' });
      expect(decide(dev, finished('succeeded', { output }), workflow).effects).toContainEqual({ kind: 'run_verify', runId: 'r1', job: 'dev', output });
      const passed = decide(ticket({ verifyingRunId: 'r1' }), ev('verify.passed', { runId: 'r1', job: 'dev', output }), workflow);
      expect(passed.effects).toContainEqual({ kind: 'post_output', style: 'summary', runId: 'r1', output });
    });

    it('a stopped run stays ignored, whatever its attempt', () => {
      expect(decide(dev, finished('errored', { outcome: 'stopped' }), workflow)).toEqual(decision());
    });
  });

  describe('same command, same failure, unchanged diff (ORC-187)', () => {
    const failures = [{ command: 'npm test', exitCode: 1, output: 'boom at 12:00' }];
    const failed = (runId: string, tree?: string, f = failures) => ev('verify.failed', { runId, job: 'dev', failures: f, ...(tree ? { tree } : {}) });

    it('blocks with the cause « boucle » at the third occurrence', () => {
      let t = ticket({ verifyingRunId: 'r1' });
      for (const [i, runId] of ['r1', 'r2'].entries()) {
        const out = decide({ ...t, verifyingRunId: runId }, failed(runId, 'abc'), workflow);
        expect(out.effects[0], `occurrence ${i + 1}`).toMatchObject({ kind: 'start_run' });
        t = out.events.reduce<TicketState>((s, e) => reduce(s, e)!, { ...t, verifyingRunId: runId });
      }
      expect(t.repeatedFailure).toMatchObject({ count: 2 });
      const third = decide({ ...t, verifyingRunId: 'r3' }, failed('r3', 'abc'), workflow);
      expect(kinds(third)).toEqual({ events: ['ticket.patched', 'ticket.blocked'], effects: ['block_comment', 'labels'], timers: [] });
      expect(third.events[1]).toMatchObject({ type: 'ticket.blocked', reason: expect.stringMatching(/^Loop:/) });
    });

    it('starts over when the diff changes, the failed command changes, or the check passes', () => {
      const seen = ticket({ verifyingRunId: 'r3', repeatedFailure: { signature: 'dev|abc|npm test:1', count: 2 } });
      expect(decide(seen, failed('r3', 'def'), workflow).events[0]).toEqual({ type: 'ticket.patched', patch: { verifyAttempts: 1, repeatedFailure: { signature: 'dev|def|npm test:1', count: 1 } } });
      const lint = [{ command: 'npm run lint', exitCode: 1, output: '' }];
      expect(decide(seen, failed('r3', 'abc', lint), workflow).events[0]).toMatchObject({ patch: { repeatedFailure: { count: 1 } } });
      // null, not undefined: the reset must survive the JSON of the journal.
      expect(decide(seen, ev('verify.passed', { runId: 'r3', job: 'dev' }), workflow).events[0]).toStrictEqual({ type: 'ticket.patched', patch: { verifyAttempts: 0, repeatedFailure: null } });
    });

    it('counts each job apart', () => {
      const once = decide(ticket({ verifyingRunId: 'r1' }), failed('r1', 'abc'), workflow);
      const seen = once.events.reduce<TicketState>((s, e) => reduce(s, e)!, ticket({ verifyingRunId: 'r2' }));
      const same = decide(seen, failed('r2', 'abc'), workflow);
      const other = decide(seen, ev('verify.failed', { runId: 'r2', job: 'dev-feedback', failures, tree: 'abc' }), workflow);
      expect(same.events[0]).toMatchObject({ patch: { repeatedFailure: { count: 2 } } });
      expect(other.events[0]).toMatchObject({ patch: { repeatedFailure: { count: 1 } } });
    });

    it('gives the whole bound back when a human relaunches the ticket', () => {
      const looped = ticket({ logical: 'dev', blocked: true, linearSessionId: 's1', repeatedFailure: { signature: 'dev|abc|npm test:1', count: 3 } });
      const out = decide(looped, ev('session.prompted', { linearSessionId: 's1', body: 'réessaie', author: 'L' }), workflow);
      expect(out.events).toContainEqual({ type: 'ticket.patched', patch: { repeatedFailure: null } });
    });

    it('is not tracked without a fingerprint of the worktree', () => {
      const out = decide(ticket({ verifyingRunId: 'r1' }), failed('r1'), workflow);
      expect(out.events).toEqual([{ type: 'ticket.patched', patch: { verifyAttempts: 1 } }]);
    });
  });

  describe('red CI loop bounded by limits.ci_fix_attempts (I5, ORC-270, ORC-184)', () => {
    const red = ev('pr.checks_failed', { number: 3, url: 'u', branch: 'b', failures: ['test', 'lint'] });
    const inReview = (patch: Partial<TicketState> = {}) => ticket({ logical: 'human_review', prNumber: 3, prState: 'OPEN', ...patch });

    it('starts fix-ci and counts it while the count is under the bound', () => {
      expect(workflow.limits.ciFixAttempts).toBe(2);
      for (const used of [0, 1]) {
        const out = decide(inReview({ ciFixAttempts: used }), red, workflow);
        expect(out.events).toEqual([{ type: 'ticket.patched', patch: { ciFixAttempts: used + 1 } }]);
        expect(out.effects).toEqual([{ kind: 'start_run', job: 'fix-ci', input: 'ci_failures', inputText: undefined, linearSessionId: undefined }]);
      }
    });

    it('blocks once the bound is reached, with the checks still red and no fix-ci', () => {
      const out = decide(inReview({ ciFixAttempts: 2 }), red, workflow);
      const reason = 'CI still failing after 2 attempts of fix-ci.';
      expect(out).toEqual(
        decision({
          events: [{ type: 'ticket.blocked', reason, kind: 'ci_bound', job: 'fix-ci' }],
          effects: [{ kind: 'block_comment', block: expect.objectContaining({ step: 'fix', max: 2, reason, tried: ['`test`', '`lint`'] }) }, { kind: 'labels', add: ['Bloqué'], remove: [] }],
        }),
      );
      // Blocked, the ticket gets no fix-ci from a later red CI either, and no second notice.
      const after = reduce(reduce(inReview({ ciFixAttempts: 2 }), red), out.events[0]!);
      expect(decide(after, red, workflow)).toEqual(decision());
    });

    it('ci_fix_attempts: 0 blocks at the first red CI', () => {
      const wf = { ...workflow, limits: { ...workflow.limits, ciFixAttempts: 0 } };
      expect(kinds(decide(inReview(), red, wf))).toEqual({ events: ['ticket.blocked'], effects: ['block_comment', 'labels'], timers: [] });
    });

    it('a green CI keeps the count: one count per run, shared with the review loop (ORC-184)', () => {
      const green = ev('pr.checks_passed', { number: 3, url: 'u', branch: 'b' });
      expect(decide(inReview({ ciFixAttempts: 2 }), green, workflow).events).toEqual([]);
      expect(decide(inReview(), green, workflow).events).toEqual([]);
    });

    it('a green CI lifts the block of the red-CI bound, and only that block', () => {
      const green = ev('pr.checks_passed', { number: 3, url: 'u', branch: 'b' });
      const ciBlocked = inReview({ ciFixAttempts: 2, blocked: true, blockKind: 'ci_bound', blockReason: 'CI still failing after 2 attempts of fix-ci.' });
      expect(decide(ciBlocked, green, workflow).events).toEqual([{ type: 'ticket.unblocked' }]);
      // Blocked before ORC-331, by a reason written in French: lifted all the same.
      const before = upcastTicket(inReview({ ciFixAttempts: 2, blocked: true, blockReason: 'CI toujours en échec après 2 tentatives de fix-ci.' }));
      expect(decide(before, green, workflow).events).toEqual([{ type: 'ticket.unblocked' }]);
      const otherwise = inReview({ ciFixAttempts: 1, blocked: true, blockKind: 'failed', blockReason: 'The run dev failed.' });
      expect(decide(otherwise, green, workflow).events).toEqual([]);
    });

    it('another PR resets the count; the same PR seen again does not', () => {
      const opened = (number: number) => ev('pr.opened', { number, url: `u${number}`, branch: 'b' });
      const used = inReview({ ciFixAttempts: 2, prNumber: 3 });
      expect(decide(used, opened(4), workflow).events[0]).toEqual({ type: 'ticket.patched', patch: { ciFixAttempts: 0 } });
      expect(decide(used, opened(3), workflow).events).toEqual([{ type: 'ticket.patched', patch: { prNumber: 3, prUrl: 'u3' } }]);
    });

    it('a human who relaunches the blocked ticket resets the count', () => {
      const blocked = inReview({ ciFixAttempts: 2, blocked: true, linearSessionId: 's1' });
      const reply = decide(blocked, ev('session.prompted', { linearSessionId: 's1', body: 'corrige le lint', author: 'L' }), workflow);
      expect(reply.events.map((e) => e.type)).toEqual(['feedback.appended', 'ticket.unblocked', 'ticket.patched']);
      expect(reply.events[2]).toEqual({ type: 'ticket.patched', patch: { ciFixAttempts: 0 } });
      const moved = decide(blocked, ev('status.changed', { from: 'human_review', to: 'ai_review' }), workflow);
      expect(moved.events).toEqual([{ type: 'ticket.unblocked' }, { type: 'ticket.patched', patch: { ciFixAttempts: 0 } }]);
      // A timer armed before the block is no human relaunch: it would undo the bound.
      const timer = decide(blocked, ev('timer.fired', { kind: 'debounce', payload: { job: 'dev-feedback' } }), workflow);
      expect(timer.events).toEqual([{ type: 'ticket.unblocked' }]);
    });

    it('a human who starts work gives the bound back, blocked or not: one count per run (ORC-184)', () => {
      const back = decide(inReview({ ciFixAttempts: 2 }), ev('status.changed', { from: 'human_review', to: 'ai_review' }), workflow);
      expect(back.events).toContainEqual({ type: 'ticket.patched', patch: { ciFixAttempts: 0 } });
      expect(back.effects).toContainEqual(expect.objectContaining({ kind: 'start_run', job: 'review' }));
    });

    it('a reply on the review loop blocked resumes fix-review itself, on the reply, which then goes back through the review (ORC-184)', () => {
      const blocked = ticket({ logical: 'ai_review', ciFixAttempts: 2, blocked: true, blockKind: 'limit', blockedJob: 'fix-review', linearSessionId: 's1' });
      const out = decide(blocked, ev('session.prompted', { linearSessionId: 's1', body: 'The finding is right, fix it this way.', author: 'L' }), workflow);
      expect(out.effects).toContainEqual(expect.objectContaining({ kind: 'start_run', job: 'fix-review', input: 'feedback' }));
      expect(out.events).toContainEqual({ type: 'ticket.patched', patch: { ciFixAttempts: 0 } });
    });

    it('ignores, with a trace, a red CI of another PR or of a head a push left behind: no fix-ci, no count (ORC-466)', () => {
      const failed = (number: number, headSha?: string) => ev('pr.checks_failed', { number, url: 'u', branch: 'b', failures: ['test'], ...(headSha ? { headSha } : {}) });
      const ignored = (t: TicketState, e: FactoryEvent, why: string) => {
        const out = decide(t, e, workflow);
        expect(out).toEqual(decision());
        expect(out.trace).toContainEqual(expect.stringContaining(why));
      };
      const counted = (t: TicketState, e: FactoryEvent) => expect(decide(t, e, workflow).events).toEqual([{ type: 'ticket.patched', patch: { ciFixAttempts: 1 } }]);
      // The factory published `new` over `old`, then a human pushed `human` over `new`.
      const pushed = [ev('publish.done', { runId: 'r1', job: 'fix-ci', sha: 'new', before: 'old' }), ev('push.human', { branch: 'b', sha: 'human', author: 'L', before: 'new' })];
      const open = pushed.reduce((t, e) => reduce(t, e)!, inReview());
      ignored(open, failed(2, 'human'), 'PR #2 is not the open PR of the ticket');
      ignored({ ...open, prState: 'CLOSED' }, failed(3, 'human'), 'PR #3 is not the open PR of the ticket');
      ignored(open, failed(3, 'old'), 'head old of PR #3 was left behind by a push since');
      ignored(open, failed(3, 'new'), 'head new of PR #3 was left behind by a push since');
      // The current head, a head not heard of yet (a push whose event is late), or a red CI recorded before ORC-466 with no head, is acted on.
      for (const e of [failed(3, 'human'), failed(3, 'later'), failed(3)]) counted(open, e);
      // A branch a human puts back on a head left behind makes it the PR's head again.
      counted(reduce(open, ev('push.human', { branch: 'b', sha: 'new', author: 'L', before: 'human' }))!, failed(3, 'new'));
    });

    it('a green CI or a conflict of another PR, or of a head a push left behind, is ignored with a trace (ORC-469)', () => {
      const pushed = [ev('publish.done', { runId: 'r1', job: 'fix-ci', sha: 'new', before: 'old' })];
      const open = pushed.reduce((t, e) => reduce(t, e)!, inReview());
      const ciBlocked = { ...open, ciFixAttempts: 2, blocked: true as const, blockKind: 'ci_bound' as const, blockReason: 'CI still failing after 2 attempts of fix-ci.' };
      const green = (number: number, headSha?: string) => ev('pr.checks_passed', { number, url: 'u', branch: 'b', ...(headSha ? { headSha } : {}) });
      const ignored = (t: TicketState, e: FactoryEvent, why: string) => {
        const out = decide(t, e, workflow);
        expect(out).toEqual(decision());
        expect(out.trace).toContainEqual(expect.stringContaining(why));
      };
      // A green CI of another PR, or of a head left behind, lifts no block of the red-CI bound.
      ignored(ciBlocked, green(2, 'new'), 'pr.checks_passed: PR #2 is not the open PR of the ticket, ignored');
      ignored({ ...ciBlocked, prState: 'CLOSED' }, green(3, 'new'), 'pr.checks_passed: PR #3 is not the open PR of the ticket, ignored');
      ignored(ciBlocked, green(3, 'old'), 'pr.checks_passed: head old of PR #3 was left behind by a push since, ignored');
      // The current head, a head not heard of yet, or a green CI with no head, lifts it.
      for (const e of [green(3, 'new'), green(3, 'later'), green(3)]) expect(decide(ciBlocked, e, workflow).events).toEqual([{ type: 'ticket.unblocked' }]);
      // A conflict of a head left behind starts no rebase; the current head's does.
      const conflicted = (headSha: string) => ev('pr.conflicted', { number: 3, url: 'u', branch: 'b', headSha, baseRef: 'main' });
      ignored(open, conflicted('old'), 'pr.conflicted: head old of PR #3 was left behind by a push since, nothing started');
      expect(decide(open, conflicted('new'), workflow).trace).toContain('on.pr.conflicted[0]');
    });

    it('counts nothing when no fix-ci starts: no rule, or a merged PR', () => {
      expect(decide(ticket({ logical: 'dev', prNumber: 3, prState: 'OPEN', ciFixAttempts: 1 }), red, workflow)).toEqual(decision());
      const merged = decide(inReview({ prState: 'MERGED', ciFixAttempts: 1 }), red, workflow);
      expect(merged).toEqual(decision());
      // A merged PR is no open PR: its red CI is ignored before any run is asked for (ORC-466).
      expect(merged.trace).toContain('pr.checks_failed: PR #3 is not the open PR of the ticket, ignored');
    });
  });

  it('debounce fired starts the job', () => {
    expect(decide(ticket({ logical: 'human_review' }), ev('timer.fired', { kind: 'debounce', payload: { job: 'dev-feedback' } }), workflow)).toEqual(
      decision({ effects: [{ kind: 'start_run', job: 'dev-feedback', input: 'feedback' }] }),
    );
  });

  it('decides nothing on a clarify timer with no question waiting (ORC-210), nor on a usage reset without a job (ORC-161)', () => {
    for (const kind of ['clarify.remind', 'clarify.expire', 'usage.reset'] as const) {
      const out = decide(ticket({ logical: 'dev', blocked: true }), ev('timer.fired', { kind, payload: {} }), workflow);
      expect(out).toEqual(decision());
      expect(out.trace).toContain(kind === 'usage.reset' ? 'timer.fired usage.reset: no rule decides it yet' : `timer.fired ${kind}: no question of this round waits`);
    }
  });

  describe('the usage limit of the subscription (ORC-340)', () => {
    const limited = (patch: Partial<EventPayloads['run.finished']> = {}) => ({ ...ev('run.finished', { runId: 'r1', job: 'dev', outcome: 'failure', costUsd: 0.5, turns: 3, lastText: '', usageLimit: { resetAt: 61_000 }, ...patch }), at: 1_000 });

    it('a cut review waits as a relaunch too, never in the implementer session it does not run', () => {
      const out = decide(ticket({ logical: 'ai_review', activeRunId: 'r1', activeJob: 'review' }), limited({ job: 'review' }), workflow);
      expect(out.effects).toContainEqual({ kind: 'start_run', job: 'review', relaunchOf: 'r1' });
    });

    it('a cut run starts its step again as a relaunch of what it read, without a block, an attempt or a timer: the hold keeps it in line until the reset (ORC-357)', () => {
      const out = decide(ticket({ logical: 'dev', activeRunId: 'r1' }), limited({ usageLimit: { resetAt: 61_000, account: 'acc-1' } }), workflow);
      // The ticket is told when it resumes: the stop is seen.
      expect(out.effects).toEqual([
        { kind: 'activity', type: 'thought', body: `Usage limit reached; resuming at ${new Date(61_000).toISOString()}.` },
        { kind: 'start_run', job: 'dev', relaunchOf: 'r1' },
      ]);
      expect(out.events).toEqual([{ type: 'ticket.patched', patch: { usageRelaunches: { job: 'dev', count: 1 } } }]);
      expect(out.timers).toEqual([]);
      // A reset already past, as recover() may send after a long stop: it resumes now.
      expect(decide(ticket({ logical: 'dev', activeRunId: 'r1' }), limited({ usageLimit: { resetAt: 500 } }), workflow).effects[0]).toEqual({ kind: 'activity', type: 'thought', body: 'Usage limit reached; resuming now.' });
    });

    it("a cut leaves the ticket's pending job as it is: it follows the relaunch (ORC-357)", () => {
      const out = decide(ticket({ logical: 'dev', activeRunId: 'r1', pendingJob: { job: 'dev-feedback', input: 'feedback' } }), limited(), workflow);
      expect(out.events.map((e) => e.type)).toEqual(['ticket.patched']);
      expect(out.effects).toContainEqual({ kind: 'start_run', job: 'dev', relaunchOf: 'r1' });
    });

    it('a usage reset of a code step armed by an earlier version relaunches it while the wait it recorded names its run', () => {
      const fired = ev('timer.fired', { kind: 'usage.reset', payload: { job: 'dev', runId: 'r1' } });
      expect(decide(ticket({ logical: 'dev', usageWait: { runId: 'r1' } }), fired, workflow).effects).toEqual([{ kind: 'start_run', job: 'dev', relaunchOf: 'r1' }]);
      // Moved on before the upgrade (its wait ended), or at work since: nothing.
      for (const moved of [ticket({ logical: 'dev', usageWait: null }), ticket({ logical: 'dev', usageWait: { runId: 'r1' }, activeRunId: 'r2' })]) {
        const out = decide(moved, fired, workflow);
        expect(out.effects).toEqual([]);
        expect(out.trace).toContain('timer.fired usage.reset: dev not resumed, the ticket moved on');
      }
    });

    it(`blocks a step the limit cut more than ${USAGE_RELAUNCHES} times in a row; a run of it that ends otherwise starts the count again`, () => {
      const cutAgain = decide(ticket({ logical: 'dev', activeRunId: 'r1', usageRelaunches: { job: 'dev', count: USAGE_RELAUNCHES } }), limited(), workflow);
      expect(cutAgain.effects.some((e) => e.kind === 'start_run')).toBe(false);
      const blocked = cutAgain.events.reduce<TicketState>((t, e) => reduce(t, e)!, ticket());
      expect(blocked.blockReason).toBe(`The run dev reached a limit: the usage limit stopped it ${USAGE_RELAUNCHES + 1} times in a row.`);
      expect(blocked.blockKind).toBe('limit');
      // Another step's count does not carry over.
      expect(decide(ticket({ logical: 'dev', activeRunId: 'r1', usageRelaunches: { job: 'review', count: USAGE_RELAUNCHES } }), limited(), workflow).effects).toContainEqual({ kind: 'start_run', job: 'dev', relaunchOf: 'r1' });
      const ended = decide(ticket({ logical: 'dev', activeRunId: 'r1', usageRelaunches: { job: 'dev', count: 2 } }), limited({ usageLimit: undefined }), workflow);
      expect(ended.events).toContainEqual({ type: 'ticket.patched', patch: { usageRelaunches: null } });
    });

    it('a result of an attempt that is not the active one is fenced: it arms nothing', () => {
      const out = decide(ticket({ logical: 'dev', activeRunId: 'r2' }), limited(), workflow);
      expect(out.timers).toEqual([]);
      expect(out.events).toEqual([]);
    });

    it('a question the limit stopped is told when it will be answered, and asked again at the reset in its thread', () => {
      const asked = { ...ev('run.finished', { runId: 'q1', job: 'ask', outcome: 'failure', costUsd: 0, turns: 1, lastText: '', usageLimit: { resetAt: 61_000 } }), at: 1_000 };
      const out = decide(ticket(), asked, workflow);
      expect(out.effects).toEqual([{ kind: 'activity', type: 'response', body: `The usage limit is reached: I will answer after ${new Date(61_000).toISOString()}.`, runId: 'q1' }]);
      expect(out.timers).toEqual([{ kind: 'usage.reset', slot: 'usage.reset:q1', ms: 60_000, payload: { job: 'ask', runId: 'q1' } }]);
      expect(decide(ticket(), ev('timer.fired', { kind: 'usage.reset', payload: { job: 'ask', runId: 'q1' } }), workflow).effects).toEqual([{ kind: 'start_run', job: 'ask', relaunchOf: 'q1' }]);
    });

    it('a run that succeeded is kept, whatever the stream said of the limit', () => {
      const out = decide(ticket({ logical: 'dev', activeRunId: 'r1' }), limited({ outcome: 'success' }), workflow);
      expect(out.timers).toEqual([]);
      expect(out.effects.map((e) => e.kind)).toContain('run_verify');
    });

    it('relaunches nothing on a ticket no longer delegated: no step to resume, decided as any other end', () => {
      const out = decide(ticket({ logical: 'dev', activeRunId: 'r1', delegated: false }), limited(), workflow);
      expect(out.effects.some((e) => e.kind === 'start_run')).toBe(false);
    });

    it('a human relaunch of the blocked ticket starts the count of usage relaunches again', () => {
      const human = decide(
        ticket({ logical: 'dev', blocked: true, linearSessionId: 's1', usageRelaunches: { job: 'dev', count: USAGE_RELAUNCHES } }),
        ev('session.prompted', { linearSessionId: 's1', body: 'go on', author: 'L' }),
        workflow,
      );
      expect(human.events).toContainEqual({ type: 'ticket.patched', patch: { usageRelaunches: null } });
    });

    it(`asks a question again ${USAGE_RELAUNCHES} times in a row at most, then tells its thread once and stops`, () => {
      const asked = { ...ev('run.finished', { runId: 'q4', job: 'ask', outcome: 'failure', costUsd: 0, turns: 1, lastText: '', usageLimit: { resetAt: 61_000 } }), at: 1_000 };
      const out = decide(ticket({ usageAsks: USAGE_RELAUNCHES }), asked, workflow);
      expect(out.timers).toEqual([]);
      expect(out.effects).toEqual([{ kind: 'activity', type: 'error', body: 'The usage limit is still reached; ask again later.', runId: 'q4' }]);
      expect(out.events).toEqual([{ type: 'ticket.patched', patch: { usageAsks: null } }]);
      // A question answered (no limit) starts the count again.
      const answered = decide(ticket({ usageAsks: 2 }), ev('run.finished', { runId: 'q5', job: 'ask', outcome: 'success', costUsd: 0, turns: 1, lastText: 'ok' }), workflow);
      expect(answered.events).toContainEqual({ type: 'ticket.patched', patch: { usageAsks: null } });
    });
  });

  it('pr.opened records and links the PR', () => {
    expect(decide(ticket(), ev('pr.opened', { number: 7, url: 'https://gh/pr/7', branch: 'b' }), workflow)).toEqual(
      decision({
        events: [{ type: 'ticket.patched', patch: { prNumber: 7, prUrl: 'https://gh/pr/7', prState: 'OPEN' } }],
        effects: [{ kind: 'link_pr', url: 'https://gh/pr/7' }],
      }),
    );
  });

  it('pause and resume', () => {
    expect(decide(undefined, ev('control.pause', {}), workflow)).toEqual(decision({ effects: [{ kind: 'set_paused', paused: true }] }));
    expect(decide(undefined, ev('control.resume', {}), workflow)).toEqual(decision({ effects: [{ kind: 'set_paused', paused: false }] }));
  });

  it('an effect result decides nothing; a dead effect blocks the ticket and says so once (ORC-150)', () => {
    const result = { effectId: 'REL-1:1:2', kind: 'comment', eventId: 'd1', attempts: 8 };
    expect(decide(ticket(), ev('effect.done', result), workflow)).toEqual(decision());
    expect(decide(ticket(), ev('effect.failed', { ...result, error: 'Linear down' }), workflow)).toEqual(
      decision({
        events: [{ type: 'ticket.blocked', reason: 'Error: Linear down', kind: 'infra' }],
        effects: [{ kind: 'block_comment', block: expect.objectContaining({ reason: 'Error: Linear down' }) }, { kind: 'labels', add: ['Bloqué'], remove: [] }],
      }),
    );
    // The notice of a dead effect dies too: blocked, no new notice (no loop while the tracker is down).
    expect(decide(ticket(), ev('effect.failed', { ...result, kind: 'activity', eventId: 'effect:REL-1:1:2', error: 'Linear down' }), workflow)).toEqual(
      decision({ events: [{ type: 'ticket.blocked', reason: 'Error: Linear down', kind: 'infra' }] }),
    );
    // Nor a label: a dead label is the same tracker down (ORC-170).
    expect(decide(ticket(), ev('effect.failed', { ...result, kind: 'labels', error: 'Linear down' }), workflow).effects.filter((e) => e.kind === 'labels')).toEqual([]);
    // ... and on a ticket already blocked, the reason the notice carried stays.
    expect(
      decide(ticket({ blocked: true, blockReason: 'Error: disk full' }), ev('effect.failed', { ...result, kind: 'activity', eventId: 'effect:REL-1:1:2', error: 'Linear down' }), workflow),
    ).toEqual(decision());
    // A step of the shell, or an unknown ticket: nothing to block.
    expect(decide(ticket(), ev('effect.failed', { ...result, kind: 'settle', error: 'x' }), workflow)).toEqual(decision());
    expect(decide(undefined, ev('effect.failed', { ...result, error: 'x' }), workflow)).toEqual(decision());
    // Delivered, or stopped by a human (the reason stays): nothing to block.
    expect(decide(ticket({ logical: 'done' }), ev('effect.failed', { ...result, error: 'x' }), workflow)).toEqual(decision());
    expect(decide(ticket({ prState: 'MERGED' }), ev('effect.failed', { ...result, error: 'x' }), workflow)).toEqual(decision());
    expect(decide(upcastTicket(ticket({ blocked: true, blockReason: 'Arrêté à la demande' })), ev('effect.failed', { ...result, error: 'x' }), workflow)).toEqual(decision());
  });

  it('a dead settle that leaves a pending job with no run blocks the ticket on that job, which a reply resumes (ORC-339)', () => {
    const result = { effectId: 'REL-1:4:0', kind: 'settle', eventId: 'run:r1', attempts: 3, error: 'connection reset' };
    const pendingJob = { job: 'dev-feedback', resume: true };
    const out = decide(ticket({ pendingJob }), ev('effect.failed', result), workflow);
    // The job stays pending, all of it: the reply starts that very job.
    expect(out.events).toEqual([{ type: 'ticket.blocked', reason: 'Error: the pending dev-feedback could not be started: connection reset', kind: 'stuck', job: 'dev-feedback' }]);
    // Told as any block, its label with it.
    expect(out.effects.map((e) => e.kind)).toEqual(['block_comment', 'labels']);
    // The work in flight starts it at its end, a block keeps its own reason, a delivered or undelegated ticket starts nothing.
    expect(decide(ticket({ pendingJob, activeRunId: 'r2' }), ev('effect.failed', result), workflow)).toEqual(decision());
    expect(decide(ticket({ pendingJob, verifyingRunId: 'r2' }), ev('effect.failed', result), workflow)).toEqual(decision());
    expect(decide(ticket({ pendingJob, blocked: true, blockReason: 'x' }), ev('effect.failed', result), workflow)).toEqual(decision());
    expect(decide(ticket({ pendingJob, prState: 'MERGED' }), ev('effect.failed', result), workflow)).toEqual(decision());
    expect(decide(ticket({ pendingJob, delegated: false }), ev('effect.failed', result), workflow)).toEqual(decision());
  });

  it('a dead settle whose pending job the queue holds blocks nothing: the queue launches it (ORC-359)', () => {
    const result = { effectId: 'REL-1:4:0', kind: 'settle', eventId: 'run:r1', attempts: 3, error: 'connection reset', queued: true as const };
    const out = decide(ticket({ pendingJob: { job: 'dev-feedback', resume: true } }), ev('effect.failed', result), workflow);
    expect(out.events).toEqual([]);
    expect(out.effects).toEqual([]);
    expect(out.trace).toContain('effect.failed (settle): its pending dev-feedback is queued, nothing blocked');
  });

  it('a reply to the block of a pending job no settle could start starts that very job, its input and restrictions with it (ORC-339)', () => {
    const pendingJob = { job: 'fix-ci', input: 'ci_failures' as const, inputText: 'lint failed', sensitivePaths: ['.github/'] };
    const blocked = ticket({ logical: 'dev', blocked: true, blockKind: 'stuck', blockReason: 'Error: the pending fix-ci could not be started: x', blockedJob: 'fix-ci', linearSessionId: 's1', pendingJob });
    const out = decide(blocked, ev('session.prompted', { linearSessionId: 's1', body: 'try again', author: 'L' }), workflow);
    expect(out.events).toEqual(expect.arrayContaining([{ type: 'ticket.unblocked' }, { type: 'pending.cleared', job: pendingJob }]));
    expect(out.effects.filter((e) => e.kind === 'start_run')).toEqual([
      { kind: 'start_run', job: 'fix-ci', input: 'ci_failures', inputText: 'lint failed', sensitivePaths: ['.github/'], relaunches: true, askedBy: 's1' },
    ]);
    // A debounce armed before the block lifts it by starting that very job; held messages wait for it.
    const fired = decide(blocked, ev('timer.fired', { kind: 'debounce', payload: { job: 'dev-feedback', inbox: true } }), workflow);
    expect(fired.events).toEqual(expect.arrayContaining([{ type: 'ticket.unblocked' }, { type: 'pending.cleared', job: pendingJob }]));
    expect(fired.effects.filter((e) => e.kind === 'start_run')).toEqual([
      { kind: 'start_run', job: 'fix-ci', input: 'ci_failures', inputText: 'lint failed', sensitivePaths: ['.github/'] },
    ]);
    // A block on another job: the reply resumes as before, the pending job waits behind its run.
    const other = decide({ ...blocked, blockedJob: 'dev' }, ev('session.prompted', { linearSessionId: 's1', body: 'try again', author: 'L' }), workflow);
    expect(other.events).not.toContainEqual({ type: 'pending.cleared', job: pendingJob });
  });

  it('a block of another cause on the pending job is no stranded pending job: neither a reply nor a debounce starts it (ORC-360)', () => {
    // The relaunch a verify.failed decided waits pending, then the red-CI bound blocks the same job: nothing starts that relaunch
    // here. A debounce still lifts the block as a machine event and starts its own job, as before ORC-339; settle starts the relaunch after it.
    const pendingJob = { job: 'fix-ci', input: 'verify_failures' as const, inputText: 'rouge', resume: true };
    const blocked = ticket({ logical: 'human_review', blocked: true, blockKind: 'ci_bound', blockReason: 'CI still failing after 2 attempts of fix-ci.', blockedJob: 'fix-ci', linearSessionId: 's1', pendingJob });
    const fired = decide(blocked, ev('timer.fired', { kind: 'debounce', payload: { job: 'dev-feedback' } }), workflow);
    expect(fired.events).not.toContainEqual({ type: 'pending.cleared', job: pendingJob });
    expect(fired.effects.filter((e) => e.kind === 'start_run' && e.input === 'verify_failures')).toEqual([]);
    const reply = decide(blocked, ev('session.prompted', { linearSessionId: 's1', body: 'try again', author: 'L' }), workflow);
    expect(reply.events).not.toContainEqual({ type: 'pending.cleared', job: pendingJob });
    expect(reply.effects.filter((e) => e.kind === 'start_run' && e.input === 'verify_failures')).toEqual([]);
  });

  it('a green check takes off a relaunch on failures kept pending: the loop starts over, without it (ORC-360)', () => {
    const pendingJob = { job: 'dev', input: 'verify_failures' as const, inputText: 'rouge', resume: true };
    const passed = ev('verify.passed', { runId: 'r2', job: 'dev' });
    expect(decide(ticket({ verifyingRunId: 'r2', verifyAttempts: 2, pendingJob }), passed, workflow).events).toContainEqual({ type: 'pending.cleared', job: pendingJob });
    // Another pending job is no relaunch on failures: it stays for settle.
    const other = { job: 'dev-feedback', input: 'feedback' as const };
    expect(decide(ticket({ verifyingRunId: 'r2', pendingJob: other }), passed, workflow).events.map((e) => e.type)).not.toContain('pending.cleared');
  });
});

describe('decide — the tests step and the red check (ORC-123)', () => {
  const blocking = { ...workflow, jobs: { ...workflow.jobs, tests: { ...workflow.jobs['tests']!, red: { ...workflow.jobs['tests']!.red!, mode: 'blocking' as const } } } };
  const unverified = (runId: string, red: 'compile' | 'scope' | 'infra' = 'compile') =>
    ev('verify.failed', { runId, job: 'tests', failures: [{ command: 'npm test -- a.test.ts', exitCode: 1, output: 'SyntaxError' }], red });

  it('asks for the red check after the tests step, which has no verify commands', () => {
    const out = decide(ticket({ activeRunId: 'r1' }), ev('run.finished', { runId: 'r1', job: 'tests', outcome: 'success', costUsd: 1, turns: 3, lastText: 'ok' }), workflow);
    expect(out).toEqual(decision({ events: [{ type: 'verify.started', runId: 'r1' }], effects: [{ kind: 'run_verify', runId: 'r1', job: 'tests' }] }));
  });

  it('a verified red starts the build, and moves the ticket to In Progress: the build is not the entry since ORC-395', () => {
    const out = decide(ticket({ verifyingRunId: 'r1', redAttempts: 1 }), ev('verify.passed', { runId: 'r1', job: 'tests', red: 'assertion' }), workflow);
    expect(out.events).toEqual([{ type: 'ticket.patched', patch: { verifyAttempts: 0, redAttempts: 0 } }]);
    expect(out.effects).toEqual([{ kind: 'move', to: 'dev' }, { kind: 'start_run', job: 'dev', input: undefined }]);
  });

  it('in measure mode, an unverified red is traced « aurait bloqué » and the build starts all the same', () => {
    const out = decide(ticket({ verifyingRunId: 'r1' }), unverified('r1'), workflow);
    expect(out.events).toEqual([]);
    expect(out.effects).toEqual([{ kind: 'move', to: 'dev' }, { kind: 'start_run', job: 'dev', input: undefined }]);
    expect(out.trace).toContain('red: would have blocked (compile), measure mode: the run goes on');
  });

  it('in blocking mode, an unverified red goes back to the tests step twice, then the 3rd blocks (counter red = 2)', () => {
    const first = decide(ticket({ verifyingRunId: 'r1' }), unverified('r1'), blocking);
    expect(first.events).toEqual([{ type: 'ticket.patched', patch: { redAttempts: 1 } }]);
    expect(first.effects[0]).toMatchObject({ kind: 'start_run', job: 'tests', input: 'verify_failures', resume: true });
    const second = decide(ticket({ verifyingRunId: 'r2', redAttempts: 1 }), unverified('r2', 'scope'), blocking);
    expect(second.effects[0]).toMatchObject({ kind: 'start_run', job: 'tests', input: 'verify_failures' });
    const third = decide(ticket({ verifyingRunId: 'r3', redAttempts: 2 }), unverified('r3'), blocking);
    expect(kinds(third)).toEqual({ events: ['ticket.blocked'], effects: ['block_comment', 'labels'], timers: [] });
    expect(third.events[0]).toMatchObject({ reason: 'Red not verified after 3 attempts of tests.' });
  });

  it('in measure mode, a tests step that wrote something else than tests is recorded and the build starts', () => {
    const out = decide(ticket({ verifyingRunId: 'r1' }), unverified('r1', 'scope'), workflow);
    expect(out.effects).toEqual([{ kind: 'move', to: 'dev' }, { kind: 'start_run', job: 'dev', input: undefined }]);
    expect(out.trace).toContain('red: would have blocked (scope), measure mode: the run goes on');
  });

  it('a criterion without its red test goes back to the tests step in measure mode too, on the red counter; once spent the run goes on (ORC-502)', () => {
    const missing = (runId: string) => ev('verify.failed', { runId, job: 'tests', failures: [{ command: 'factory/red', exitCode: null, output: 'Criterion 2 has no test in `criteria_tests`.', notRun: true }], red: 'criteria' });
    const first = decide(ticket({ verifyingRunId: 'r1' }), missing('r1'), workflow);
    expect(first.events).toEqual([{ type: 'ticket.patched', patch: { redAttempts: 1 } }]);
    expect(first.effects[0]).toMatchObject({ kind: 'start_run', job: 'tests', input: 'verify_failures', inputText: expect.stringContaining('Criterion 2'), resume: true });
    const second = decide(ticket({ verifyingRunId: 'r2', redAttempts: 1 }), missing('r2'), workflow);
    expect(second.effects[0]).toMatchObject({ kind: 'start_run', job: 'tests', input: 'verify_failures' });
    const spent = decide(ticket({ verifyingRunId: 'r3', redAttempts: 2 }), missing('r3'), workflow);
    expect(spent.effects).toEqual([{ kind: 'move', to: 'dev' }, { kind: 'start_run', job: 'dev', input: undefined }]);
    expect(spent.trace).toContain('red: would have blocked (criteria), measure mode: the run goes on');
    // Blocking mode: as any unverified red, the 3rd blocks.
    expect(kinds(decide(ticket({ verifyingRunId: 'r3', redAttempts: 2 }), missing('r3'), blocking)).events).toEqual(['ticket.blocked']);
  });

  it('a red check that could not run blocks in both modes, and never resumes the agent', () => {
    for (const wf of [workflow, blocking]) {
      const out = decide(ticket({ verifyingRunId: 'r1' }), unverified('r1', 'infra'), wf);
      expect(kinds(out)).toEqual({ events: ['ticket.blocked'], effects: ['block_comment', 'labels'], timers: [] });
      expect(out.events[0]).toMatchObject({ reason: expect.stringContaining('infrastructure failure') });
    }
  });

  it('a human relaunch gives the red loop its whole bound back', () => {
    const out = decide(ticket({ logical: 'dev', blocked: true, linearSessionId: 's1', redAttempts: 2 }), ev('session.prompted', { linearSessionId: 's1', body: 'vas-y', author: 'L' }), workflow);
    expect(out.events).toContainEqual({ type: 'ticket.patched', patch: { redAttempts: 0 } });
  });
});

describe('decide — an attempt lost (ORC-220)', () => {
  const lost = (cause: 'restart' | 'lease', runId = 'r1') => ev('run.lost', { runId, job: 'dev', cause });
  const active = (patch: Partial<TicketState> = {}) => ticket({ logical: 'dev', delegated: true, activeRunId: 'r1', activeJob: 'dev', ...patch });

  it('a dev attempt cut by a restart is started again, counted at the time of the event, and the lease bound is untouched', () => {
    const out = decide(active({ leaseRelaunches: 1 }), lost('restart'), workflow);
    expect(out.effects).toContainEqual({ kind: 'start_run', job: 'dev', relaunchOf: 'r1' });
    expect(out.events).toEqual([{ type: 'ticket.patched', patch: { cutRelaunches: [1000] } }]);
  });

  it('the first expired lease relaunches once and counts it; the second blocks', () => {
    const first = decide(active(), lost('lease'), workflow);
    expect(first.effects).toContainEqual({ kind: 'start_run', job: 'dev', relaunchOf: 'r1' });
    expect(first.events).toEqual([{ type: 'ticket.patched', patch: { leaseRelaunches: 1, cutRelaunches: [1000] } }]);
    const second = decide(active({ activeRunId: 'r2', leaseRelaunches: 1 }), lost('lease', 'r2'), workflow);
    expect(second.effects.some((e) => e.kind === 'start_run')).toBe(false);
    expect(second.events).toEqual([{ type: 'ticket.blocked', reason: expect.stringContaining('lease'), kind: 'infra', job: 'dev' }]);
    expect(second.effects).toContainEqual(expect.objectContaining({ kind: 'block_comment' }));
    expect(second.effects).toContainEqual({ kind: 'labels', add: ['Bloqué'], remove: [] });
  });

  it('is fenced for an attempt that is not the active one', () => {
    const out = decide(active({ activeRunId: 'r2' }), lost('restart'), workflow);
    expect(isFenced(out)).toBe(true);
    expect(out.effects).toEqual([]);
  });

  it.each([
    ['blocked', { blocked: true, blockKind: 'stopped' as const, blockReason: 'Arrêté à la demande' }],
    ['not delegated', { delegated: false }],
    ['merged', { prState: 'MERGED' as const }],
  ])('a ticket %s is not started again, and no longer holds the attempt', (_, patch) => {
    const t = active(patch);
    expect(decide(t, lost('restart'), workflow).effects).toEqual([]);
    expect(reduce(t, lost('restart'))).toMatchObject({ activeRunId: undefined, activeJob: undefined });
  });

  it('a question lost is told in its own thread, never started again, and leaves the ticket alone', () => {
    const question = ev('run.lost', { runId: 'q1', job: 'ask', cause: 'restart' });
    const out = decide(active({ logical: 'todo', delegated: false, activeRunId: 'r0' }), question, workflow);
    expect(out.effects).toEqual([{ kind: 'activity', type: 'error', body: expect.stringContaining('Ask the question again'), runId: 'q1' }]);
    expect(reduce(active({ activeRunId: 'r0' }), question)).toMatchObject({ activeRunId: 'r0' });
  });

  it('a finished attempt gives the lease bound back, a human relaunch too', () => {
    const done = decide(active({ leaseRelaunches: 1 }), ev('run.finished', { runId: 'r1', job: 'dev', outcome: 'failure', costUsd: 0, turns: 1, lastText: '' }), workflow);
    expect(done.events).toContainEqual({ type: 'ticket.patched', patch: { leaseRelaunches: 0 } });
    const human = decide(ticket({ logical: 'dev', delegated: true, blocked: true, linearSessionId: 's1', leaseRelaunches: 1 }), ev('session.prompted', { linearSessionId: 's1', body: 'vas-y', author: 'L' }), workflow);
    expect(human.events).toContainEqual({ type: 'ticket.patched', patch: { leaseRelaunches: 0 } });
  });

  it('a check lost runs again, carrying the output of its run', () => {
    const output = { status: 'done', summary: 's', tests_added: [], why: '', assumptions: [], risks: [], untested: [], review_hints: [] } as never;
    const out = decide(active({ activeRunId: undefined, verifyingRunId: 'r1' }), ev('verify.lost', { runId: 'r1', job: 'dev', output }), workflow);
    expect(out.effects).toEqual([{ kind: 'run_verify', runId: 'r1', job: 'dev', output }]);
    expect(out.events).toEqual([{ type: 'ticket.patched', patch: { cutRelaunches: [1000] } }]);
    expect(reduce(active({ verifyingRunId: 'r1' }), ev('verify.lost', { runId: 'r1', job: 'dev' }))).toMatchObject({ verifyingRunId: 'r1' });
  });

  it('a check lost is fenced when it is not the one awaited', () => {
    const out = decide(active({ verifyingRunId: 'r2' }), ev('verify.lost', { runId: 'r1', job: 'dev' }), workflow);
    expect(isFenced(out)).toBe(true);
    expect(out.effects).toEqual([]);
  });
});

describe('decide — the bound of the relaunches after a cut (ORC-220)', () => {
  const at = (ms: number, e: FactoryEvent): FactoryEvent => ({ ...e, at: ms });
  const NOW = 10 * CUT_WINDOW_MS;
  const full = Array.from({ length: CUT_RELAUNCHES }, (_, i) => NOW - i - 1);
  const lost = (cause: 'restart' | 'lease') => at(NOW, ev('run.lost', { runId: 'r1', job: 'dev', cause }));
  const active = (patch: Partial<TicketState> = {}) => ticket({ logical: 'dev', delegated: true, activeRunId: 'r1', activeJob: 'dev', ...patch });

  it.each(['restart', 'lease'] as const)('a run lost by %s past the limit is not started again: blocked, with its stable reason', (cause) => {
    const out = decide(active({ cutRelaunches: full }), lost(cause), workflow);
    expect(out.effects.some((e) => e.kind === 'start_run')).toBe(false);
    expect(out.events).toEqual([{ type: 'ticket.blocked', reason: expect.stringMatching(CUT_BOUND), kind: 'limit', job: 'dev' }]);
    expect(out.effects).toContainEqual(expect.objectContaining({ kind: 'block_comment' }));
    expect(out.effects).toContainEqual({ kind: 'labels', add: ['Bloqué'], remove: [] });
  });

  it('forgets the relaunches out of the window, exactly at its edge', () => {
    const out = decide(active({ cutRelaunches: [NOW - CUT_WINDOW_MS, NOW - 2, NOW - 1] }), lost('restart'), workflow);
    expect(out.effects).toContainEqual({ kind: 'start_run', job: 'dev', relaunchOf: 'r1' });
    expect(out.events).toEqual([{ type: 'ticket.patched', patch: { cutRelaunches: [NOW - 2, NOW - 1, NOW] } }]);
  });

  it('a check lost past the limit runs no more: the ticket no longer waits for its verdict, a relaunch can start', () => {
    const t = active({ activeRunId: undefined, verifyingRunId: 'r1', cutRelaunches: full });
    const out = decide(t, at(NOW, ev('verify.lost', { runId: 'r1', job: 'dev' })), workflow);
    expect(out.effects.some((e) => e.kind === 'run_verify')).toBe(false);
    expect(out.events).toContainEqual({ type: 'ticket.blocked', reason: expect.stringMatching(CUT_BOUND), kind: 'limit', job: 'dev' });
    let after = reduce(t, at(NOW, ev('verify.lost', { runId: 'r1', job: 'dev' })));
    for (const x of out.events) after = reduce(after, x);
    expect(after).toMatchObject({ blocked: true, verifyingRunId: undefined });
  });

  it('a check lost past the limit on a ticket already blocked keeps its reason', () => {
    const t = active({ activeRunId: undefined, verifyingRunId: 'r1', cutRelaunches: full, blocked: true, blockKind: 'stopped', blockReason: 'Arrêté à la demande' });
    const out = decide(t, at(NOW, ev('verify.lost', { runId: 'r1', job: 'dev' })), workflow);
    expect(out.events).toEqual([{ type: 'work.cancelled' }]);
    expect(out.effects).toEqual([]);
  });

  it('a question lost asks for no relaunch: it is not counted', () => {
    const out = decide(active({ cutRelaunches: full }), at(NOW, ev('run.lost', { runId: 'q1', job: 'ask', cause: 'restart' })), workflow);
    expect(out.events).toEqual([]);
    expect(out.effects).toEqual([expect.objectContaining({ kind: 'activity', type: 'error' })]);
  });

  it('the normal end of an attempt does not reset the count; a human relaunch does', () => {
    const done = decide(active({ cutRelaunches: full }), ev('run.finished', { runId: 'r1', job: 'dev', outcome: 'success', costUsd: 0, turns: 1, lastText: '' }), workflow);
    expect(JSON.stringify(done.events)).not.toContain('cutRelaunches');
    const human = decide(ticket({ logical: 'dev', delegated: true, blocked: true, linearSessionId: 's1', cutRelaunches: full }), ev('session.prompted', { linearSessionId: 's1', body: 'vas-y', author: 'L' }), workflow);
    expect(human.events).toContainEqual({ type: 'ticket.patched', patch: { cutRelaunches: [] } });
  });

  it('an old ticket, without the field, gets no reset: its recorded decisions replay as they were', () => {
    const human = decide(ticket({ logical: 'dev', delegated: true, blocked: true, linearSessionId: 's1' }), ev('session.prompted', { linearSessionId: 's1', body: 'vas-y', author: 'L' }), workflow);
    expect(JSON.stringify(human.events)).not.toContain('cutRelaunches');
  });

  it('the decision reads the time of the event, not the clock: the same event decides the same, whenever', () => {
    const spy = vi.spyOn(Date, 'now').mockReturnValue(NOW + 100 * CUT_WINDOW_MS);
    try {
      expect(decide(active({ cutRelaunches: full }), lost('restart'), workflow).effects.some((e) => e.kind === 'start_run')).toBe(false);
    } finally {
      spy.mockRestore();
    }
  });
});

describe('decide — dead letters (ORC-175)', () => {
  const added = { eventId: 'l1', eventType: 'label.changed', error: 'boom', failures: 1 };
  const reason = 'Event l1 set aside (label.changed): its decision failed (boom).';
  const delegation = { ...ev('ticket.delegated', {}), id: 'l1' };

  it('a refused event (ORC-316) is only said on the ticket that holds it: never blocked, its session\'s state left alone, and answered in the session of whoever sent it', () => {
    const refused = { eventId: 'l1', eventType: 'ticket.delegated', error: 'held', failures: 1, refused: { projectId: 'web' } };
    const body = "Event l1 (ticket.delegated) refused for the project web: this ticket is held by the project p, nothing changes on it. A maintainer can close it: `factory run repair REL-1 skip l1`.";
    const said = { kind: 'activity' as const, type: 'thought' as const, body };
    const answered = { kind: 'activity' as const, type: 'response' as const, body, linearSessionId: 's9' };
    expect(decide(ticket(), ev('dead_letter.added', refused), workflow)).toEqual(decision({ effects: [said] }));
    // Delivered or stopped, it still answers whoever asked: no block is at stake.
    expect(decide(ticket({ logical: 'done' }), ev('dead_letter.added', refused), workflow)).toEqual(decision({ effects: [said] }));
    const fromSession = { ...refused, refused: { projectId: 'web', linearSessionId: 's9' } };
    expect(decide(ticket({ linearSessionId: 's1' }), ev('dead_letter.added', fromSession), workflow)).toEqual(decision({ effects: [said, answered] }));
    // Sent from the ticket's own session: said once.
    expect(decide(ticket({ linearSessionId: 's9' }), ev('dead_letter.added', fromSession), workflow)).toEqual(decision({ effects: [said] }));
    // The ticket has no session of its own: none is opened on it when the sender's can be told.
    expect(decide(ticket(), ev('dead_letter.added', fromSession), workflow)).toEqual(decision({ effects: [answered] }));
  });

  it('a refusal\'s notice that dies blocks nothing: the ticket holding it is not at fault (ORC-316)', () => {
    const dead = ev('effect.failed', { effectId: 'REL-1:3:1', kind: 'activity', eventId: 'refused:l1:1', attempts: 5, error: 'linear down' });
    expect(decide(ticket(), dead, workflow).events).toEqual([]);
    expect(decide(ticket(), dead, workflow).effects).toEqual([]);
  });

  it('blocks the ticket of a dead-lettered event and says which event, once', () => {
    expect(decide(ticket(), ev('dead_letter.added', added), workflow)).toEqual(
      decision({
        events: [{ type: 'ticket.blocked', reason, kind: 'dead_letter', eventId: added.eventId }],
        effects: [{ kind: 'block_comment', block: expect.objectContaining({ reason, question: expect.stringContaining('`factory run repair REL-1`') }) }, { kind: 'labels', add: ['Bloqué'], remove: [] }],
      }),
    );
    // An unknown ticket, a delivered or a stopped one: nothing to block.
    expect(decide(undefined, ev('dead_letter.added', added), workflow)).toEqual(decision());
    expect(decide(ticket({ logical: 'done' }), ev('dead_letter.added', added), workflow)).toEqual(decision());
    expect(decide(ticket({ blocked: true, blockKind: 'stopped', blockReason: 'Stopped on request' }), ev('dead_letter.added', added), workflow)).toEqual(decision());
    // Stopped before ORC-331, by a reason written in French: still stopped.
    expect(decide(upcastTicket(ticket({ blocked: true, blockReason: 'Arrêté à la demande' })), ev('dead_letter.added', added), workflow)).toEqual(decision());
    // Already blocked for another reason: that reason stays (its repair would lift a block not its own), the event is announced.
    expect(decide(ticket({ blocked: true, blockKind: 'infra', blockReason: 'Error: linear down' }), ev('dead_letter.added', added), workflow)).toEqual(
      decision({ effects: [{ kind: 'block_comment', block: expect.objectContaining({ reason, question: expect.stringContaining('`factory run repair REL-1`') }) }] }),
    );
  });

  it('a repair lifts the block of its event only, and says so', () => {
    const notice = { kind: 'activity' as const, type: 'response' as const, body: 'Event l1 repaired by ops (skipped): the ticket is unblocked.' };
    const skip = ev('dead_letter.repaired', { eventId: 'l1', action: 'skip', by: 'ops', event: delegation });
    // The lift happens in reduce, without ticket.unblocked: the label still comes off (ORC-170).
    expect(decide(ticket({ blocked: true, blockKind: 'dead_letter', blockedEvent: 'l1', blockReason: reason }), skip, workflow)).toEqual(decision({ effects: [notice, { kind: 'labels', add: [], remove: ['Bloqué'] }] }));
    expect(reduce(ticket({ blocked: true, blockKind: 'dead_letter', blockedEvent: 'l1', blockReason: reason }), skip)).toMatchObject({ blocked: false, blockReason: undefined });
    // Blocked for another reason (another event, a human stop): the block stays.
    const other = ticket({ blocked: true, blockKind: 'stopped', blockReason: 'Arrêté à la demande' });
    expect(decide(other, skip, workflow)).toEqual(decision());
    expect(reduce(other, skip)).toEqual(other);
    const l10 = ticket({ blocked: true, blockKind: 'dead_letter', blockedEvent: 'l10', blockReason: reason.replace('l1', 'l10') });
    expect(reduce(l10, skip)).toEqual(l10);
    // Set aside before ORC-331, by a reason written in French: its repair lifts it all the same.
    const before = upcastTicket(ticket({ blocked: true, blockReason: 'Événement l1 mis de côté (label.changed) : sa décision a échoué (boom).' }));
    expect(reduce(before, skip)).toMatchObject({ blocked: false, blockReason: undefined });
  });

  it('replay decides the event again on the unblocked ticket; force records its facts without its decision', () => {
    const blocked = ticket({ delegated: false, blocked: true, blockKind: 'dead_letter', blockedEvent: 'l1', blockReason: reason });
    const replay = ev('dead_letter.repaired', { eventId: 'l1', action: 'replay', by: 'ops', event: delegation });
    // On the blocked ticket, the delegation would be ignored: the replay sees it unblocked and starts dev.
    expect(kinds(decide(blocked, replay, workflow)).effects).toEqual(['start_run', 'activity', 'labels']);
    expect(reduce(blocked, replay)).toMatchObject({ delegated: true, blocked: false });
    const force = ev('dead_letter.repaired', { eventId: 'l1', action: 'force', by: 'ops', event: delegation });
    expect(kinds(decide(blocked, force, workflow)).effects).toEqual(['activity', 'labels']);
    expect(reduce(blocked, force)).toMatchObject({ delegated: true, blocked: false });
  });

  it('a replayed result of an inactive attempt is still fenced', () => {
    const stale = { ...ev('run.finished', { runId: 'old', job: 'dev', outcome: 'success', costUsd: 0, turns: 1, lastText: '' }), id: 'l1' };
    const out = decide(ticket({ activeRunId: 'new' }), ev('dead_letter.repaired', { eventId: 'l1', action: 'replay', by: 'ops', event: stale }), workflow);
    expect(out.effects).toEqual([]);
    expect(isFenced(out)).toBe(true);
  });
});

describe('decide — a ticket whose repo is not known (ORC-291)', () => {
  const unrouted = ev('ticket.delegated', { issue: { title: 'T', logical: 'todo', priority: 0 }, repos: ['web', 'api'] });

  const blocked = decide(undefined, unrouted, workflow).events.reduce((t, e) => reduce(t, e), reduce(undefined, unrouted))!;

  it('blocks the delegation, even unsigned, labels it and asks which repo, listing them', () => {
    const out = decide(undefined, { ...unrouted, taint: 'untrusted', roles: [] }, workflow);
    expect(kinds(out)).toEqual({ events: ['ticket.blocked', 'ticket.patched'], effects: ['block_comment', 'labels'], timers: [] });
    expect(out.effects[0]).toMatchObject({ kind: 'block_comment', block: { waits: true, reason: expect.stringContaining('`repo:web`, `repo:api`') } });
    expect(blocked.awaitingRepo).toEqual(['web', 'api']);
  });

  it('a ticket no project holds, blocked for another reason, waits for its repo: delegated under another reason, it would hold this repo', () => {
    const out = decide(ticket({ blocked: true, blockReason: 'Tests rouges' }), unrouted, workflow);
    expect(kinds(out)).toEqual({ events: ['ticket.blocked', 'ticket.patched'], effects: ['block_comment'], timers: [] });
    expect(isUnrouted(out.events.reduce((s, e) => reduce(s, e), reduce(ticket({ blocked: true, blockReason: 'Tests rouges' }), unrouted)))).toBe(true);
  });

  it('asks again on a new delegation, the wait kept', () => {
    const again = ev('ticket.delegated', { linearSessionId: 's2', repos: ['web', 'api'] });
    const out = decide({ ...blocked, linearSessionId: 's1' }, again, workflow);
    expect(out.events).toEqual([]);
    expect(out.effects).toEqual([{ kind: 'block_comment', block: expect.objectContaining({ waits: true, question: expect.stringContaining('`repo:api`') }) }]);
  });

  it('a delegation naming the repo the ticket waits in lifts the wait and runs its rule', () => {
    const out = decide(blocked, ev('ticket.delegated', { linearSessionId: 's2' }), workflow);
    expect(out.events.map((e) => e.type)).toContain('ticket.unblocked');
    expect(out.effects.map((e) => e.kind)).toContain('start_run');
    expect(out.effects).toContainEqual({ kind: 'labels', add: [], remove: ['Bloqué'] });
    // The session the delegation opened is the ticket's from now on: its replies are dev feedback, not questions.
    expect(out.events.reduce((t, e) => reduce(t, e), reduce({ ...blocked, linearSessionId: 's1' }, ev('ticket.delegated', { linearSessionId: 's2' })))?.linearSessionId).toBe('s2');
  });

  it('a new ticket that waited in another repo takes the Bloqué label off, as nothing there will', () => {
    const moved = ev('ticket.delegated', { issue: { title: 'T', logical: 'todo', priority: 0 }, waitedIn: 'web' });
    expect(decide(undefined, moved, workflow).effects).toContainEqual({ kind: 'labels', add: [], remove: ['Bloqué'] });
  });

  it('a cancel ends the wait: the ticket holds no repo, its label is read again at its next delegation', () => {
    const after = reduce(blocked, ev('status.changed', { from: 'todo', to: null, cancelled: true }))!;
    expect(after).toMatchObject({ blocked: false, delegated: false, awaitingRepo: null });
    expect(holds(after)).toBe(false);
  });

  it('answers a mention, a command, a reply or a stop with the same question, and starts nothing', () => {
    const mention = ev('session.mentioned', { linearSessionId: 's9', body: 'ça va ?', author: 'L', repos: ['web', 'api'], issue: { title: 'T', logical: 'todo', priority: 0 } });
    expect(decide(undefined, mention, workflow).effects).toEqual([{ kind: 'activity', type: 'response', body: expect.stringContaining('`repo:api`'), linearSessionId: 's9' }]);
    for (const e of [ev('session.prompted', { linearSessionId: 's1', body: 'vas-y', author: 'L' }), ev('session.stopped', { linearSessionId: 's1' })]) {
      expect(decide(blocked, e, workflow)).toEqual(decision({ effects: [{ kind: 'activity', type: 'response', body: blocked.blockReason!, linearSessionId: 's1' }] }));
    }
  });

  it('decides nothing else on a ticket waiting for its repo: no rule may start work in a repo picked by default', () => {
    for (const e of [ev('status.changed', { from: 'todo', to: 'dev' }), ev('label.changed', { label: 'agent:reprendre', change: 'added' })]) {
      const out = decide(blocked, e, workflow);
      expect(out).toEqual(decision());
      expect(out.trace).toContain(`${e.type}: repo to choose first`);
    }
  });

  it('a timer or a failed effect neither starts work nor replaces the wait: the ticket would then hold the repo picked by default', () => {
    const timer = ev('timer.fired', { kind: 'debounce', payload: { job: 'dev-feedback' } } as never);
    const failed = ev('effect.failed', { kind: 'activity', error: 'Linear down', eventId: 'linear:session:s1' } as never);
    for (const e of [timer, failed]) {
      const out = decide(blocked, e, workflow);
      expect(out.events).toEqual([]);
      expect(out.effects.map((f) => f.kind)).not.toContain('start_run');
    }
  });

  it('a delegation without a snapshot blocks nothing and asks nothing: no ticket comes out of it (ORC-302)', () => {
    const out = decide(undefined, ev('ticket.delegated', { linearSessionId: 's1', repos: ['web', 'api'] }), workflow);
    expect(out.events).toEqual([]);
    expect(out.effects.map((e) => e.kind)).not.toContain('activity');
  });

  it('leaves what is no human action to its usual handling: the end of a question run under way, a dead letter', () => {
    for (const e of [ev('run.finished', { runId: 'gone', job: 'ask', outcome: 'success', costUsd: 0, turns: 0, lastText: '' }), ev('dead_letter.added', { eventId: 'e', eventType: 'pr.opened', error: 'x', failures: 1 })]) {
      expect(decide(blocked, e, workflow).trace).not.toContain(`${e.type}: repo to choose first`);
    }
  });

  it('still asks the question from the field when another block replaced the reason', () => {
    const replaced = { ...blocked, blockReason: 'Error: Linear down' };
    const reply = decide(replaced, ev('session.prompted', { linearSessionId: 's1', body: 'vas-y', author: 'L' }), workflow);
    expect(reply.effects).toEqual([{ kind: 'activity', type: 'response', body: unroutedReason(['web', 'api']), linearSessionId: 's1' }]);
  });

  it('a ticket that never waited gets no trace of the field, so that old journals replay as they were', () => {
    const cancelled = reduce(ticket(), ev('status.changed', { from: 'dev', to: null, cancelled: true }))!;
    expect('awaitingRepo' in cancelled).toBe(false);
  });

  it('lifts that block once the ticket is no longer delegated here, the label kept when its repo blocks it too', () => {
    const lift = decide(blocked, ev('ticket.undelegated', {}), workflow);
    expect(kinds(lift)).toEqual({ events: ['ticket.unblocked', 'ticket.patched'], effects: ['labels'], timers: [] });
    expect(lift.events.reduce((t, e) => reduce(t, e), reduce(blocked, ev('ticket.undelegated', {})))).toMatchObject({ blocked: false, awaitingRepo: null });
    expect(kinds(decide(blocked, ev('ticket.undelegated', { keepLabel: true }), workflow))).toEqual({ events: ['ticket.unblocked', 'ticket.patched'], effects: [], timers: [] });
  });

  it('tells a human adding the label of another repo of the team that a ticket at work does not change repo, and what can', () => {
    const out = decide(ticket(), ev('label.changed', { label: 'Repo:Api', change: 'added', otherRepo: true }), workflow);
    expect(out.effects).toEqual([{ kind: 'comment', body: expect.stringContaining('stays on the repository p') }]);
    expect(out.effects[0]).toMatchObject({ body: expect.stringContaining('new ticket') });
    expect(out.effects[0]).toMatchObject({ body: expect.stringContaining('5 minutes') });
  });

  it('says nothing of a repo: label that names no other repo of the team', () => {
    expect(decide(ticket(), ev('label.changed', { label: 'repo:frontend', change: 'added' }), workflow).effects).toEqual([]);
  });
});
