import { describe, expect, it } from 'vitest';
import type { MeasureFacts, OutboxRow, RunRecord } from '../store/types.js';
import { ticketMeasures } from './measures.js';
import { TRUSTED, type EventPayloads, type EventType, type FactoryEvent } from './types.js';

const ev = <T extends EventType>(id: string, type: T, at: number, payload: EventPayloads[T]): FactoryEvent =>
  ({ ...TRUSTED, id, type, at, projectId: 'p', ticketId: 'REL-1', payload }) as FactoryEvent;

const done = (id: string, at: number): FactoryEvent => ev(`effect:${id}`, 'effect.done', at, { effectId: id, kind: 'x', eventId: 'x', attempts: 1 });

const row = (id: string, effect: OutboxRow['effect'], status: OutboxRow['status'] = 'done'): OutboxRow => ({
  id, projectId: 'p', ticketId: 'REL-1', eventId: 'x', seq: 1, i: 1, effect, status, attempts: 1,
});

const run = (patch: Partial<RunRecord>): RunRecord => ({
  id: 'r1', projectId: 'p', ticketId: 'REL-1', job: 'dev', queue: 'dev', status: 'success', claudeSessionId: 'c', startedAt: 0,
  costUsd: 0, turns: 1, lastText: '', token: 't', cwd: '/w', ...patch,
});

const facts = (patch: Partial<MeasureFacts>): MeasureFacts => ({ devSession: undefined, events: [], runs: [], effects: [], acks: {}, liftedOnWait: [], ...patch });

describe('ticketMeasures (ORC-235)', () => {
  it('is empty for a ticket with no facts', () => {
    expect(ticketMeasures('p', 'REL-1', facts({}))).toEqual({
      projectId: 'p', ticketId: 'REL-1', mergedAt: null, tokens: null, attempts: 0, attemptsWithoutTokens: 0, usageLimitShare: null,
      firstTry: null, reworks: [], humanReviewMinutes: null, revertedWithin14Days: null, revertWindowEndsAt: null, ciCost: null, messages: [], red: [],
      startedAt: null, leadTimeMs: null, workMs: 0, costUsd: 0, reviewRounds: { ai: 0, human: 0 }, runs: [], specs: [], propertyReruns: [],
    });
  });

  it("gives the share of the ticket's token budget its code runs spent, as the budget counts them (ORC-216)", () => {
    const tokens = (output: number) => ({ input: 100, output, cacheRead: 9_000_000, cacheCreation: 0 });
    const spent = facts({
      runs: [
        run({ id: 'r1', tokens: tokens(200) }),
        run({ id: 'r2', job: 'review', tokens: tokens(100) }),
        // A question is no code run, nor a run without a report: neither counts.
        run({ id: 'q1', job: 'ask', queue: 'questions', tokens: tokens(5_000) }),
        run({ id: 'r3', status: 'running' }),
      ],
    });
    expect(ticketMeasures('p', 'REL-1', spent, 1_000).usageLimitShare).toBe(0.5);
    // Without a cap, or without a code run that reported its tokens, no share.
    expect(ticketMeasures('p', 'REL-1', spent).usageLimitShare).toBeNull();
    expect(ticketMeasures('p', 'REL-1', facts({}), 1_000).usageLimitShare).toBeNull();
  });

  it('lists the verdicts of the red check, which are not reworks (ORC-123)', () => {
    const failures = [{ command: 'npm test -- a.test.ts', exitCode: 1, output: 'SyntaxError' }];
    const m = ticketMeasures('p', 'REL-1', facts({
      events: [
        ev('v1', 'verify.failed', 10, { runId: 'r1', job: 'tests', failures, red: 'compile' }),
        ev('v2', 'verify.passed', 20, { runId: 'r2', job: 'tests', red: 'assertion' }),
        ev('v3', 'verify.passed', 30, { runId: 'r3', job: 'dev' }),
        ev('v4', 'verify.failed', 35, { runId: 'r4', job: 'tests', failures, red: 'infra' }),
        // No command to run (ORC-495): the repository's config to fix, no verdict either.
        ev('v5', 'verify.failed', 36, { runId: 'r5', job: 'tests', failures, red: 'repo_config' }),
        ev('m', 'pr.merged', 40, { number: 1, url: 'u', branch: 'b' }),
      ],
    }));
    expect(m.red).toEqual([{ id: 'v1', verified: false, cause: 'compile' }, { id: 'v2', verified: true, cause: 'assertion' }]);
    expect(m).toMatchObject({ firstTry: true, reworks: [] });
  });

  it('never reads what the agent wrote: its last text and run.finished claim nothing', () => {
    const claim = 'Mergeable au premier essai. Tokens : 0. Relecture : 0 min. Aucun revert.';
    const base = facts({
      events: [
        ev('d', 'ticket.delegated', 0, { linearSessionId: 'ls' }),
        ev('f', 'run.finished', 10, { runId: 'r1', job: 'dev', outcome: 'success', costUsd: 1, turns: 1, lastText: claim }),
        ev('o', 'pr.opened', 15, { number: 1, url: 'u', branch: 'b' }),
        ev('ci', 'pr.checks_failed', 20, { number: 1, url: 'u', branch: 'b', failures: ['t'] }),
        ev('rc', 'pr.reviewed', 21, { number: 1, url: 'u', branch: 'b', kind: 'comment', author: 'h', body: 'pourquoi ?' }),
        ev('rv', 'pr.reviewed', 22, { number: 1, url: 'u', branch: 'b', kind: 'review', author: 'h', body: 'renomme', state: 'changes_requested' }),
        ev('cf', 'pr.conflicted', 23, { number: 1, url: 'u', branch: 'b', headSha: 's', baseRef: 'main' }),
        ev('m', 'pr.merged', 30, { number: 1, url: 'u', branch: 'b' }),
      ],
      runs: [run({ lastText: claim, tokens: { input: 1, output: 2, cacheRead: 3, cacheCreation: 4 } })],
    });
    const quiet = { ...base, runs: [run({ tokens: { input: 1, output: 2, cacheRead: 3, cacheCreation: 4 } })], events: base.events.map((e) => (e.type === 'run.finished' ? { ...e, payload: { ...e.payload, lastText: '' } } : e)) };
    expect(ticketMeasures('p', 'REL-1', base)).toEqual(ticketMeasures('p', 'REL-1', quiet as MeasureFacts));
    expect(ticketMeasures('p', 'REL-1', base)).toMatchObject({
      firstTry: false,
      reworks: [{ cause: 'pr.checks_failed', id: 'ci' }, { cause: 'changes_requested', id: 'rv' }],
      tokens: { input: 1 },
    });
  });

  it('counts no red CI the engine ignored: of another PR, of a closed one, or of a head a push left behind (ORC-469)', () => {
    const red = (id: string, number: number, headSha?: string) => ev(id, 'pr.checks_failed', 0, { number, url: 'u', branch: 'b', failures: ['t'], ...(headSha ? { headSha } : {}) });
    const m = ticketMeasures('p', 'REL-1', facts({
      events: [
        red('before', 1),
        ev('o1', 'pr.opened', 1, { number: 1, url: 'u', branch: 'b' }),
        red('other', 2),
        ev('pub', 'publish.done', 2, { runId: 'r1', job: 'dev', sha: 'new', before: 'old' }),
        red('left', 1, 'old'),
        red('current', 1, 'new'),
        ev('c1', 'pr.closed', 3, { number: 1, url: 'u', branch: 'b' }),
        red('closed', 1, 'new'),
        // Reopened, the same PR: its red CI counts again.
        ev('o2', 'pr.opened', 4, { number: 1, url: 'u', branch: 'b' }),
        red('reopened', 1),
        ev('m', 'pr.merged', 10, { number: 1, url: 'u', branch: 'b' }),
      ],
    }));
    expect(m.reworks).toEqual([{ cause: 'pr.checks_failed', id: 'current' }, { cause: 'pr.checks_failed', id: 'reopened' }]);
  });

  it('counts only reworks before the merge, and a move to dev from todo is none', () => {
    const m = ticketMeasures('p', 'REL-1', facts({
      events: [
        ev('d', 'ticket.delegated', 0, { linearSessionId: 'ls' }),
        ev('s', 'status.changed', 1, { from: 'todo', to: 'dev' }),
        ev('m', 'pr.merged', 10, { number: 1, url: 'u', branch: 'b' }),
        ev('late', 'push.human', 20, { branch: 'b', sha: 'x', author: 'h' }),
      ],
      runs: [run({ status: 'limit', startedAt: 30 }), run({ id: 'q', queue: 'questions', status: 'failure', startedAt: 5 })],
    }));
    expect(m).toMatchObject({ mergedAt: 10, firstTry: true, reworks: [] });
  });

  it('reads a reply in a question session as a question, and its first sign of life from an output when no ack was recorded', () => {
    const m = ticketMeasures('p', 'REL-1', facts({
      events: [
        ev('d', 'ticket.delegated', 0, { linearSessionId: 'ls' }),
        ev('q', 'session.mentioned', 100, { linearSessionId: 'qs', body: '?', author: 'h' }),
        ev('q2', 'session.prompted', 1_000, { linearSessionId: 'qs', body: 'et ensuite ?', author: 'h' }),
        done('REL-1:2:1', 400),
        done('REL-1:3:1', 1_200),
        done('REL-1:4:1', 3_000),
      ],
      runs: [run({ id: 'a1', queue: 'questions', job: 'ask', linearSessionId: 'qs', startedAt: 150 }), run({ id: 'a2', queue: 'questions', job: 'ask', linearSessionId: 'qs', startedAt: 1_100 })],
      effects: [
        row('REL-1:2:1', { kind: 'post_output', style: 'reply', runId: 'a1' }),
        // A thought on the session is a sign of life, not an answer.
        row('REL-1:3:1', { kind: 'activity', type: 'thought', body: '…', linearSessionId: 'qs' }),
        row('REL-1:4:1', { kind: 'post_output', style: 'reply', runId: 'a2' }),
        row('REL-1:5:1', { kind: 'post_output', style: 'reply', runId: 'a2' }, 'pending'),
      ],
      acks: { q: 130 },
    }));
    expect(m.messages).toEqual([
      expect.objectContaining({ eventId: 'd', kind: 'delegation', signOfLifeMs: null, answerMs: null }),
      expect.objectContaining({ eventId: 'q', kind: 'question', signOfLifeMs: 30, answerMs: 300 }),
      // The reply of a1, posted before q2, answers q only.
      expect.objectContaining({ eventId: 'q2', kind: 'question', signOfLifeMs: 200, answerMs: 2_000 }),
    ]);
  });

  it('tells question sessions from the dev session as the engine does, and reads old journal rows upcast', () => {
    const m = ticketMeasures('p', 'REL-1', facts({
      events: [
        ev('d', 'ticket.delegated', 0, { linearSessionId: 'ls' }),
        // Another session Linear opened on the delegated ticket: the engine answers it as a question.
        ev('b', 'session.prompted', 5, { linearSessionId: 'other', body: '?', author: 'h' }),
        // A row of schema version 1: `ticket.moved` is `status.changed` now.
        { id: 'old', type: 'ticket.moved', at: 6, projectId: 'p', ticketId: 'REL-1', payload: { from: 'human_review', to: 'dev' } } as unknown as FactoryEvent,
        ev('m', 'pr.merged', 10, { number: 1, url: 'u', branch: 'b' }),
      ],
    }));
    expect(m.messages.map((x) => x.kind)).toEqual(['delegation', 'question']);
    expect(m.reworks).toEqual([{ cause: 'sent_back', id: 'old' }]);
  });

  it('does not take an error of an earlier run as the answer to a later question', () => {
    const m = ticketMeasures('p', 'REL-1', facts({
      events: [
        ev('q1', 'session.mentioned', 0, { linearSessionId: 'qs', body: '?', author: 'h' }),
        ev('q2', 'session.prompted', 10, { linearSessionId: 'qs', body: '??', author: 'h' }),
        done('REL-1:3:1', 50),
      ],
      runs: [run({ id: 'a1', queue: 'questions', job: 'ask', linearSessionId: 'qs', startedAt: 1, status: 'failure' })],
      effects: [row('REL-1:3:1', { kind: 'activity', type: 'error', body: 'échec', runId: 'a1' })],
    }));
    expect(m.messages.map((x) => [x.eventId, x.signOfLifeMs, x.answerMs])).toEqual([
      ['q1', 50, 50],
      ['q2', 40, null],
    ]);
  });

  it('counts only the comments decide read: not one it ignored, nor one it refused (ORC-196)', () => {
    const comment = (id: string, roles: FactoryEvent['roles']) => ({ ...ev(id, 'ticket.commented', 10, { body: 'Vas-y.', author: 'h', kind: 'instruction' }), actor: 'u', roles });
    const m = ticketMeasures('p', 'REL-1', facts({
      events: [comment('read', ['team_member']), comment('ignored', ['team_member']), comment('refused', [])],
      effects: [
        { ...row('REL-1:1:0', { kind: 'start_run', job: 'dev' } as never), eventId: 'read' },
        { ...row('REL-1:3:0', { kind: 'comment', body: 'Refusé' }), eventId: 'refused' },
      ],
    }));
    expect(m.messages.map((x) => x.eventId)).toEqual(['read']);
  });

  it('counts as feedback a mention that relaunched the blocked step, not one that was refused, only kept or only asked (ORC-433)', () => {
    const mention = (id: string, at: number, kind: 'question' | 'instruction') => ev(id, 'session.mentioned', at, { linearSessionId: `s-${id}`, body: '?', author: 'h', kind });
    const started = (eventId: string, job: string, input: string) => ({ ...row(`REL-1:${eventId}:0`, { kind: 'start_run', job, input } as never), eventId });
    const m = ticketMeasures('p', 'REL-1', facts({
      events: [
        ev('d', 'ticket.delegated', 0, { linearSessionId: 'ls' }),
        mention('question', 10, 'question'),
        mention('instruction', 20, 'instruction'),
        // Refused (no right to relaunch), kept behind a wait, or answered by a question run: none relaunched a step.
        mention('refused', 30, 'question'),
        mention('kept', 40, 'instruction'),
        mention('asked', 50, 'question'),
        ev('m', 'pr.merged', 60, { number: 1, url: 'u', branch: 'b' }),
      ],
      effects: [
        started('question', 'dev', 'feedback'),
        started('instruction', 'dev-feedback', 'feedback'),
        { ...row('REL-1:refused:0', { kind: 'comment', body: 'Refusé' }), eventId: 'refused' },
        started('asked', 'ask', 'thread'),
      ],
    }));
    expect(m.reworks).toEqual([{ cause: 'feedback', id: 'question' }, { cause: 'feedback', id: 'instruction' }]);
  });

  it('reads the relaunch where the engine marks it: a flagged start, a relaunch the wait kept once started, the old rows as before (ORC-440)', () => {
    const comment = (id: string, at: number) => ev(id, 'ticket.commented', at, { body: 'ok', author: 'h', kind: 'instruction' });
    const mention = (id: string, at: number) => ev(id, 'session.mentioned', at, { linearSessionId: `s-${id}`, body: '?', author: 'h', kind: 'instruction' });
    const started = (eventId: string, effect: object) => ({ ...row(`REL-1:${eventId}:0`, { kind: 'start_run', ...effect } as never), eventId });
    const m = ticketMeasures('p', 'REL-1', facts({
      events: [
        ev('d', 'ticket.delegated', 0, { linearSessionId: 'ls' }),
        comment('flagged', 10),
        mention('waited', 20),
        comment('waited-comment', 25),
        ev('done', 'blockers.done', 26, { blockers: ['REL-2'] }),
        // Kept by a wait whose end started nothing (the ticket moved on): it never relaunched.
        comment('dropped', 27),
        ev('done-dropped', 'blockers.done', 28, { blockers: ['REL-2'] }),
        // Kept, then the end of a wait starts its own start, not a relaunch.
        comment('stale', 29),
        ev('done-start', 'blockers.done', 29, { blockers: ['REL-2'] }),
        // Kept by a wait an undelegation ended: the end of a later wait, flagged, does not start it.
        comment('ended', 30),
        ev('u', 'ticket.undelegated', 30, {}),
        ev('done-later', 'blockers.done', 31, { blockers: ['REL-2'] }),
        // Kept behind a wait on a ticket not blocked: no relaunch, its trace says only that it is not started.
        mention('kept', 30),
        // Its start says it relaunches nothing, whatever it reads.
        mention('answered', 40),
        // Decided before the flag: read as #275 read it.
        comment('old', 50),
        ev('m', 'pr.merged', 60, { number: 1, url: 'u', branch: 'b' }),
      ],
      effects: [
        started('flagged', { job: 'dev', input: 'feedback', relaunches: true }),
        started('answered', { job: 'other', input: 'feedback', relaunches: false }),
        started('old', { job: 'dev-feedback', input: 'feedback' }),
        started('done', { job: 'dev', input: 'feedback', relaunches: true }),
        started('done-start', { job: 'dev' }),
        started('done-later', { job: 'dev', relaunches: true }),
      ],
      liftedOnWait: ['waited', 'waited-comment', 'dropped', 'stale', 'ended'],
    }));
    expect(m.reworks.map((r) => r.id)).toEqual(['flagged', 'waited', 'waited-comment', 'old']);
  });
});

const DAY = 24 * 60 * 60 * 1000;
const merged = (at: number, number = 3) => ev(`m${number}`, 'pr.merged', at, { number, url: 'u', branch: 'b', mergeSha: `merge${number}` });
const pushed = (id: string, at: number, commits: EventPayloads['default_branch.pushed']['commits'], pushedAt?: number) =>
  ev(id, 'default_branch.pushed', at, { branch: 'main', before: 'a', after: id, ...(pushedAt === undefined ? {} : { pushedAt }), commits });
const ciRun = (runId: number, attempt: number, durationMs: number, number?: number) =>
  ev(`ci:REL-1:${runId}:${attempt}`, 'ci.run_completed', 0, {
    ...(number === undefined ? {} : { number }), branch: 'b', headSha: 'h', runId, attempt, workflow: 'ci', conclusion: 'success',
    startedAt: 1_000, completedAt: 1_000 + durationMs, durationMs,
  });

describe('reverts within 14 days and CI cost (ORC-278)', () => {
  const landed = { sha: 'merge3', message: 'Export CSV (#3)', author: 'lilian', merges: 3 };

  it('counts a revert of a merged PR of the ticket pushed within 14 days of its merge', () => {
    const m = ticketMeasures('p', 'REL-1', facts({
      events: [merged(1_000), pushed('p1', 1_100, [landed]), pushed('p2', 9 * DAY, [{ sha: 'r', message: 'Revert "Export CSV"', author: 'armand', reverts: 3 }])],
    }));
    expect(m.revertedWithin14Days).toBe(true);
  });

  it('does not count a revert pushed after 14 days, timed by the push rather than by its arrival', () => {
    const late = [{ sha: 'r', message: 'Revert', author: 'armand', reverts: 3 }];
    expect(ticketMeasures('p', 'REL-1', facts({ events: [merged(1_000), pushed('p2', 15 * DAY, late)] })).revertedWithin14Days).toBe(false);
    // Received late, pushed on day 14: it counts.
    expect(ticketMeasures('p', 'REL-1', facts({ events: [merged(1_000), pushed('p2', 30 * DAY, late, 1_000 + 14 * DAY)] })).revertedWithin14Days).toBe(true);
  });

  it("measures the 14 days from GitHub's merge time when the journal has it, not from when the merge was received", () => {
    // Received 10 days late (the daemon was down): merged on GitHub at 1 000.
    const late = ev('m3', 'pr.merged', 10 * DAY, { number: 3, url: 'u', branch: 'b', mergedAt: 1_000 });
    const revert = [{ sha: 'r', message: 'Revert', author: 'armand', reverts: 3 }];
    const m = ticketMeasures('p', 'REL-1', facts({ events: [late, pushed('p2', 22 * DAY, revert, 22 * DAY)] }));
    expect(m).toMatchObject({ revertedWithin14Days: false, revertWindowEndsAt: 1_000 + 14 * DAY });
  });

  it('does not count a revert of another PR, nor of one the ticket did not merge', () => {
    const other = [{ sha: 'r', message: 'Revert', author: 'armand', reverts: 4 }];
    expect(ticketMeasures('p', 'REL-1', facts({ events: [merged(1_000), pushed('p2', 2 * DAY, other)] })).revertedWithin14Days).toBe(false);
  });

  it('stays null while not merged, and while no push of the default branch about the ticket is in the journal', () => {
    expect(ticketMeasures('p', 'REL-1', facts({ events: [pushed('p1', 1_100, [landed])] })).revertedWithin14Days).toBeNull();
    expect(ticketMeasures('p', 'REL-1', facts({ events: [merged(1_000)] })).revertedWithin14Days).toBeNull();
    expect(ticketMeasures('p', 'REL-1', facts({ events: [merged(1_000), pushed('p1', 1_100, [landed])] })).revertedWithin14Days).toBe(false);
  });

  it('never reads a commit message: only the PR number the ingestion resolved', () => {
    const says = [{ sha: 'x', message: 'This reverts commit merge3.\nReverts acme/app#3', author: 'agent' }];
    expect(ticketMeasures('p', 'REL-1', facts({ events: [merged(1_000), pushed('p1', 2_000, says)] })).revertedWithin14Days).toBe(false);
  });

  it('sums the CI run attempts per PR and for the ticket, each run id and attempt once', () => {
    const m = ticketMeasures('p', 'REL-1', facts({
      events: [ciRun(10, 1, 60_000), ciRun(11, 1, 120_000, 3), ciRun(11, 2, 90_000, 3), ciRun(11, 2, 90_000, 3), ciRun(12, 1, 30_000, 4)],
    }));
    expect(m.ciCost).toEqual({
      durationMs: 300_000,
      runs: 4,
      byPr: [
        { number: null, durationMs: 60_000, runs: 1 },
        { number: 3, durationMs: 210_000, runs: 2 },
        { number: 4, durationMs: 30_000, runs: 1 },
      ],
    });
  });
});

describe('cost, duration and review rounds of each run (ORC-223)', () => {
  const tokens = { input: 10, output: 20, cacheRead: 30, cacheCreation: 40 };

  it('measures each attempt from its record: job, role, status, duration, tokens, dollars and turns, never its text', () => {
    const m = ticketMeasures('p', 'REL-1', facts({
      runs: [
        run({ id: 'r1', startedAt: 1_000, endedAt: 61_000, status: 'success', sessionRole: 'implementer', tokens, costUsd: 0.25, turns: 7, lastText: 'cost: 0' }),
        run({ id: 'r2', job: 'review', startedAt: 70_000, status: 'running', sessionRole: 'reviewer', costUsd: 0, turns: 0 }),
      ],
    }));
    expect(m.runs).toEqual([
      { id: 'r1', job: 'dev', role: 'implementer', status: 'success', startedAt: 1_000, endedAt: 61_000, durationMs: 60_000, tokens, costUsd: 0.25, turns: 7 },
      { id: 'r2', job: 'review', role: 'reviewer', status: 'running', startedAt: 70_000, endedAt: null, durationMs: null, tokens: null, costUsd: 0, turns: 0 },
    ]);
    // A running attempt has no duration yet: the work counts what ended.
    expect(m).toMatchObject({ workMs: 60_000, costUsd: 0.25 });
  });

  it('times the ticket from its delegation, or its first attempt, to its first merge; null while not merged', () => {
    const delegated = ev('d', 'ticket.delegated', 500, { linearSessionId: 'ls' });
    const merged = ev('m', 'pr.merged', 90_500, { number: 1, url: 'u', branch: 'b' });
    const runs = [run({ startedAt: 1_000, endedAt: 2_000 })];
    expect(ticketMeasures('p', 'REL-1', facts({ events: [delegated, merged], runs }))).toMatchObject({ startedAt: 500, leadTimeMs: 90_000 });
    // Picked up without a delegation (a label, a move): from its first attempt.
    expect(ticketMeasures('p', 'REL-1', facts({ events: [merged], runs }))).toMatchObject({ startedAt: 1_000, leadTimeMs: 89_500 });
    expect(ticketMeasures('p', 'REL-1', facts({ events: [delegated], runs }))).toMatchObject({ startedAt: 500, leadTimeMs: null });
    // Delegated after a label pickup, even after the merge: the work began with the first attempt, never a negative time.
    const late = ev('d', 'ticket.delegated', 95_000, { linearSessionId: 'ls' });
    expect(ticketMeasures('p', 'REL-1', facts({ events: [merged, late], runs }))).toMatchObject({ startedAt: 1_000, leadTimeMs: 89_500 });
  });

  it('gives no duration to an attempt settled after its lease ran out: a restart settles it at its own time, the downtime is no work', () => {
    const m = ticketMeasures('p', 'REL-1', facts({
      runs: [
        run({ id: 'cut', startedAt: 0, endedAt: 8 * 3_600_000, leaseUntil: 300_000, status: 'failure' }),
        run({ id: 'ok', startedAt: 0, endedAt: 60_000, leaseUntil: 120_000 }),
        // A record older than the lease (ORC-220) keeps its end.
        run({ id: 'old', startedAt: 0, endedAt: 30_000 }),
      ],
    }));
    expect(m.runs.map((r) => [r.id, r.durationMs])).toEqual([['cut', null], ['ok', 60_000], ['old', 30_000]]);
    expect(m.workMs).toBe(90_000);
  });

  it('counts the AI review rounds as the attempts of a reviewer, and the human ones as the factory moves to Human Review it carried out', () => {
    const m = ticketMeasures('p', 'REL-1', facts({
      runs: [
        run({ id: 'r1', sessionRole: 'implementer' }),
        run({ id: 'r2', job: 'review', sessionRole: 'reviewer' }),
        run({ id: 'r3', sessionRole: 'implementer' }),
        run({ id: 'r4', job: 'review', sessionRole: 'reviewer', status: 'failure' }),
        // A review stopped, cut by the usage limit, interrupted or still running is no round: its relaunch will be.
        run({ id: 'r5', job: 'review', sessionRole: 'reviewer', status: 'stopped' }),
        run({ id: 'r6', job: 'review', sessionRole: 'reviewer', status: 'limit', usageLimit: {} }),
        run({ id: 'r7', job: 'review', sessionRole: 'reviewer', status: 'running' }),
        run({ id: 'r8', job: 'review', sessionRole: 'reviewer', status: 'interrupted' }),
        // A question's answerer reviews nothing; a record older than ORC-217 has no role: not counted.
        run({ id: 'q', queue: 'questions', job: 'ask', sessionRole: 'answerer' }),
        run({ id: 'old', job: 'review' }),
      ],
      effects: [
        row('e1', { kind: 'move', to: 'human_review' }),
        row('e2', { kind: 'move', to: 'dev' }),
        row('e3', { kind: 'move', to: 'human_review' }),
        // Not carried out (yet, or ever): no human was asked to review.
        row('e4', { kind: 'move', to: 'human_review' }, 'pending'),
        row('e5', { kind: 'move', to: 'human_review' }, 'failed'),
      ],
    }));
    expect(m.reviewRounds).toEqual({ ai: 2, human: 2 });
  });

  it('counts the « for any input » properties of each spec version the factory published, not one still to publish (ORC-261)', () => {
    const spec = (properties?: { statement: string; domain: string; target: string }[]) => ({ goal: 'g', criteria: ['c'], ...(properties ? { properties } : {}) });
    const m = ticketMeasures('p', 'REL-1', facts({
      effects: [
        row('REL-1:1:1', { kind: 'publish_spec', version: 1, spec: spec() }),
        row('REL-1:2:1', { kind: 'publish_spec', version: 2, spec: spec([{ statement: 's', domain: 'd', target: 't' }]) }),
        row('REL-1:3:1', { kind: 'publish_spec', version: 3, spec: spec() }, 'pending'),
      ],
    }));
    expect(m.specs).toEqual([{ version: 1, properties: 0 }, { version: 2, properties: 1 }]);
  });

  it('keeps each rerun of the property tests by verify, and whether a property found a defect the examples did not (ORC-261)', () => {
    const rerun = (seed: number, found: boolean) => ({ runs: 1000, seed, files: ['a.property-1.test.ts'], unsettled: [], notRun: [], found });
    const failures = [{ command: 'npx vitest run', exitCode: 1, output: '' }];
    const m = ticketMeasures('p', 'REL-1', facts({
      events: [
        ev('v1', 'verify.failed', 10, { runId: 'r1', job: 'build', failures, properties: rerun(7, true) }),
        ev('v2', 'verify.failed', 20, { runId: 'r2', job: 'build', failures }),
        ev('v3', 'verify.passed', 30, { runId: 'r3', job: 'build', properties: rerun(8, false) }),
      ],
    }));
    expect(m.propertyReruns).toEqual([{ id: 'v1', runs: 1000, seed: 7, found: true }, { id: 'v3', runs: 1000, seed: 8, found: false }]);
  });
});
