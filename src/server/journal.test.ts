import { describe, expect, it } from 'vitest';
import { newTicketState, TRUSTED, type EventPayloads, type EventType, type FactoryEvent, type TicketState } from '../core/types.js';
import type { OutboxRow, RunRecord } from '../store/types.js';
import { journalView } from './journal.js';

const ev = <T extends EventType>(id: string, type: T, at: number, payload: EventPayloads[T], ticketId: string | null = 'ORC-1', projectId = 'p'): FactoryEvent =>
  ({ ...TRUSTED, id, type, at, projectId, ...(ticketId ? { ticketId } : {}), payload }) as FactoryEvent;

const row = (id: string, effect: OutboxRow['effect'], ticketId = 'ORC-1', projectId = 'p'): OutboxRow => ({
  id, projectId, ticketId, eventId: 'x', seq: 1, i: 1, effect, status: 'done', attempts: 1,
});

const done = (effectId: string, kind: string, at: number, extra: { deduplicated?: true } = {}, ticketId = 'ORC-1', projectId = 'p'): FactoryEvent =>
  ev(`effect:${effectId}`, 'effect.done', at, { effectId, kind, eventId: 'x', attempts: 1, ...extra }, ticketId, projectId);

const finished = (id: string, job: string, at: number, ticketId = 'ORC-1'): FactoryEvent =>
  ev(id, 'run.finished', at, { runId: `r-${id}`, job, outcome: 'success', costUsd: 0, turns: 3, lastText: '' }, ticketId);

const ticket = (patch: Partial<TicketState> = {}, ticketId = 'ORC-1', projectId = 'p'): TicketState => ({ ...newTicketState(projectId, ticketId, `Title of ${ticketId}`, 'dev', 0), delegated: true, ...patch });

const run = (patch: Partial<RunRecord>): RunRecord => ({
  id: 'r1', projectId: 'p', ticketId: 'ORC-1', job: 'dev', queue: 'dev', status: 'running', claudeSessionId: 'c', startedAt: 0,
  costUsd: 0, turns: 1, lastText: '', token: 't', cwd: '/w', ...patch,
});

const view = (input: Partial<Parameters<typeof journalView>[0]>) => journalView({ events: [], tickets: [], effects: [], runs: [], noEffect: () => false, now: 50, ...input });

describe('journalView (ORC-496)', () => {
  it('groups a ticket’s events by step, in journal order, each with a readable label and its type', () => {
    const [t] = view({
      tickets: [ticket({ activeRunId: 'r2', activeJob: 'spec' })],
      runs: [run({ id: 'r2', job: 'spec' })],
      effects: [row('ORC-1:1:1', { kind: 'start_run', job: 'intake' }), row('ORC-1:2:1', { kind: 'start_run', job: 'spec' })],
      // Most recent first, as the store reads them.
      events: [
        done('ORC-1:2:1', 'start_run', 30),
        finished('f', 'intake', 20),
        done('ORC-1:1:1', 'start_run', 10),
        ev('d', 'ticket.delegated', 0, {}),
      ],
    });
    expect(t!.steps).toEqual([
      { step: null, entries: [{ id: 'd', type: 'ticket.delegated', at: 0, label: 'Delegated to the factory', kept: false }] },
      {
        step: 'intake',
        entries: [
          { id: 'effect:ORC-1:1:1', type: 'effect.done', at: 10, label: 'intake started', kept: false },
          { id: 'f', type: 'run.finished', at: 20, label: 'intake ended: success, 3 turns', kept: false },
        ],
      },
      { step: 'spec', entries: [{ id: 'effect:ORC-1:2:1', type: 'effect.done', at: 30, label: 'spec started', kept: false }] },
    ]);
  });

  it('a ticket at work heads its group with its step in progress (criterion 1)', () => {
    const [t] = view({ tickets: [ticket({ activeRunId: 'r2', activeJob: 'spec' })], runs: [run({ id: 'r2', job: 'spec' })], events: [ev('d', 'ticket.delegated', 0, {})] });
    expect(t!.status).toEqual({ kind: 'working', step: 'spec' });
  });

  it('a ticket whose run ended and is being checked says which step is checked', () => {
    const [t] = view({ tickets: [ticket({ verifyingRunId: 'r3' })], runs: [run({ id: 'r3', job: 'dev', status: 'success' })], events: [ev('d', 'ticket.delegated', 0, {})] });
    expect(t!.status).toEqual({ kind: 'checking', step: 'dev' });
  });

  it('a blocked ticket heads its group with the reason of its block (criterion 3)', () => {
    const [t] = view({
      tickets: [ticket({ blocked: true, blockReason: 'The CI failed three times on the same test.', blockKind: 'ci_bound', blockedJob: 'dev' })],
      events: [ev('d', 'ticket.delegated', 0, {})],
    });
    expect(t!.status).toEqual({ kind: 'blocked', step: 'dev', reason: 'The CI failed three times on the same test.' });
  });

  it('a ticket at its end says it is done, or cancelled, whatever its last event', () => {
    const tickets = [ticket({ logical: 'done' }, 'ORC-1'), ticket({ logical: 'cancelled' }, 'ORC-2')];
    const events = [finished('f2', 'dev', 20, 'ORC-2'), finished('f1', 'dev', 10, 'ORC-1')];
    expect(view({ tickets, events }).map((t) => [t.ticketId, t.status])).toEqual([['ORC-2', { kind: 'cancelled' }], ['ORC-1', { kind: 'done' }]]);
  });

  it('a ticket with nothing under way says where it waits', () => {
    const [t] = view({ tickets: [ticket({ logical: 'human_review' })], events: [ev('d', 'ticket.delegated', 0, {})] });
    expect(t!.status).toEqual({ kind: 'waiting', state: 'human_review' });
  });

  it('an effect.done says which effect it carried out (criterion 2)', () => {
    const [t] = view({
      tickets: [ticket()],
      effects: [row('ORC-1:1:1', { kind: 'block_comment', block: {} as never }), row('ORC-1:1:2', { kind: 'move', to: 'human_review' }), row('ORC-1:1:3', { kind: 'cleanup' })],
      events: [done('ORC-1:1:3', 'cleanup', 30), done('ORC-1:1:2', 'move', 20), done('ORC-1:1:1', 'block_comment', 10)],
    });
    expect(t!.steps.flatMap((s) => s.entries.map((e) => e.label))).toEqual(['sent: block comment', 'moved to human_review', 'done: cleanup']);
  });

  it('in a replay (a project without effects), an effect that would have gone out says it was kept and not sent (criterion 2)', () => {
    const [t] = view({
      noEffect: (projectId) => projectId === 'replay',
      tickets: [ticket({}, 'ORC-1', 'replay')],
      effects: [row('ORC-1:1:1', { kind: 'block_comment', block: {} as never }, 'ORC-1', 'replay'), row('ORC-1:1:2', { kind: 'start_run', job: 'dev' }, 'ORC-1', 'replay'), row('ORC-1:1:3', { kind: 'move', to: 'human_review' }, 'ORC-1', 'replay')],
      events: [done('ORC-1:1:3', 'move', 30, {}, 'ORC-1', 'replay'), done('ORC-1:1:2', 'start_run', 20, {}, 'ORC-1', 'replay'), done('ORC-1:1:1', 'block_comment', 10, {}, 'ORC-1', 'replay')],
    });
    const entries = t!.steps.flatMap((s) => s.entries);
    expect(entries.map((e) => [e.label, e.kept])).toEqual([
      ['kept (replay), not sent: block comment', true],
      // A run starts inside the factory: a replay starts it as well.
      ['dev started', false],
      ['kept (replay), not sent: move to human_review', true],
    ]);
  });

  it('an effect found already made, and one that failed, say so', () => {
    const [t] = view({
      tickets: [ticket()],
      effects: [row('ORC-1:1:1', { kind: 'comment', body: 'b' })],
      events: [
        ev('effect:ORC-1:1:2', 'effect.failed', 20, { effectId: 'ORC-1:1:2', kind: 'labels', eventId: 'x', attempts: 5, error: 'Linear is down' }),
        done('ORC-1:1:1', 'comment', 10, { deduplicated: true }),
      ],
    });
    expect(t!.steps.flatMap((s) => s.entries.map((e) => e.label))).toEqual(['comment found already made, not sent again', 'failed: labels (Linear is down)']);
  });

  it('tickets come most recently heard of first, the same ticket of two projects apart, and events of no ticket under the factory', () => {
    const groups = view({
      tickets: [ticket({}, 'ORC-1', 'a'), ticket({}, 'ORC-1', 'b')],
      events: [ev('pause', 'control.pause', 30, {}, null, 'a'), ev('b1', 'ticket.delegated', 20, {}, 'ORC-1', 'b'), ev('a1', 'ticket.delegated', 10, {}, 'ORC-1', 'a')],
    });
    expect(groups.map((g) => [g.projectId, g.ticketId, g.status?.kind ?? null])).toEqual([['a', null, null], ['b', 'ORC-1', 'waiting'], ['a', 'ORC-1', 'waiting']]);
    expect(groups[0]!.steps[0]!.entries[0]!.label).toBe('Paused the factory');
  });

  it('keeps the journal order of events of the same instant, as the store gives them most recent first', () => {
    const [t] = view({
      tickets: [ticket()],
      effects: [row('ORC-1:1:1', { kind: 'start_run', job: 'dev' }), row('ORC-1:1:2', { kind: 'comment', body: 'b' }), row('ORC-1:1:3', { kind: 'move', to: 'human_review' })],
      events: [done('ORC-1:1:3', 'move', 10), done('ORC-1:1:2', 'comment', 10), done('ORC-1:1:1', 'start_run', 10)],
    });
    expect(t!.steps).toHaveLength(1);
    expect(t!.steps[0]!.entries.map((e) => e.label)).toEqual(['dev started', 'sent: comment', 'moved to human_review']);
  });

  it('a ticket whose run is being launched says which step starts', () => {
    const [t] = view({ tickets: [ticket({ launching: { runId: 'r4', start: { job: 'review' } as never, until: 100 } })], events: [ev('d', 'ticket.delegated', 0, {})] });
    expect(t!.status).toEqual({ kind: 'starting', step: 'review' });
  });

  it('a ticket whose next step waits for a slot says which step is queued', () => {
    const [t] = view({ tickets: [ticket({ logical: 'in_progress', pendingJob: { job: 'spec' } })], events: [ev('d', 'ticket.delegated', 0, {})] });
    expect(t!.status).toEqual({ kind: 'queued', step: 'spec' });
  });

  it('a launch whose hold is over, lost before its run started, starts nothing', () => {
    const [t] = view({ tickets: [ticket({ logical: 'in_progress', launching: { runId: 'r4', start: { job: 'review' } as never, until: 40 } })], events: [ev('d', 'ticket.delegated', 0, {})] });
    expect(t!.status).toEqual({ kind: 'waiting', state: 'in_progress' });
  });

  it('a dead settle the queue holds is not said failed', () => {
    const [t] = view({
      tickets: [ticket()],
      events: [ev('effect:ORC-1:1:1', 'effect.failed', 10, { effectId: 'ORC-1:1:1', kind: 'settle', eventId: 'x', attempts: 5, error: 'timeout', queued: true })],
    });
    expect(t!.steps[0]!.entries[0]!.label).toBe('settle held in the queue, nothing lost (timeout)');
  });

  it('an event the factory has no words for shows its type', () => {
    const [t] = view({ tickets: [ticket()], events: [ev('m', 'session.linked' as never, 0, {} as never)] });
    expect(t!.steps[0]!.entries[0]!.label).toBe('session.linked');
  });
});
