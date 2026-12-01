import fc from 'fast-check';
import { describe, expect, it } from 'vitest';
import { REFREEZE } from '../../src/checks/freeze.js';
import { effectiveEvent } from '../../src/core/dead-letter.js';
import type { Role } from '../../src/core/authz.js';
import type { Effect } from '../../src/core/decision.js';
import { AUTHZ_REFUSED, decide, isFenced, mayCheck, mayPublish, SENSITIVE_PATHS } from '../../src/core/engine.js';
import { blockingTotal } from '../../src/core/review.js';
import { reduce } from '../../src/core/reduce.js';
import { SPEC_COMMANDS } from '../../src/core/spec.js';
import {
  higherRisk,
  newTicketState,
  TRUSTED,
  type EventPayloads,
  type EventType,
  type FactoryEvent,
  type InternalEvent,
  type TicketState,
} from '../../src/core/types.js';
import { MemoryStore } from '../../src/store/memory-store.js';
import { CUT_RELAUNCHES, CUT_WINDOW_MS } from '../../src/store/types.js';
import { BLOCKING, DEBOUNCE, DEV_SESSION, handedBack, PROJECT, sequences, TICKET, VERIFY_FAILURES, type Entry, type Sequences } from './events.js';
import { decided, effects, fold, isDevStart, launches, params, readsFeedback, stepEffects, TIMEOUT, workflow, type Run, type Step } from './fold.js';

/**
 * Invariants of `decide` (docs/decisions/ORC-138.md, I1 to I12) checked as properties over generated
 * sequences with duplicates and reordering (ORC-173). Each property states what the current pure
 * `decide`/`reduce` can show; the part of an invariant whose mechanism does not exist yet is an
 * `it.todo` naming the ticket that brings it. A property that today's code violates is an `it.fails`
 * per minimal counterexample, which fails on every run, whatever the seed, and only with the expected
 * assertion (catch the error and rethrow it only when its message starts with that assertion's label):
 * when the code is fixed, the `it.fails` turns red and must become an `it` that runs the property with
 * the counterexample in its `examples`. None is open today.
 */

const wf = workflow();

// ── Hand-written sequences: the counterexamples of the known violations ──────────────────────────

let n = 0;
function ext<T extends EventType>(type: T, payload: EventPayloads[T], taint: 'trusted' | 'untrusted' = 'trusted'): Entry {
  n += 1;
  const event = { id: `ex-${n}`, type, at: 1_000 * n, projectId: PROJECT, ticketId: TICKET, ...TRUSTED, taint, payload };
  return { kind: 'external', event: event as FactoryEvent };
}
const sh = (event: InternalEvent): Entry => ({ kind: 'shell', event });
const seq = (...entries: Entry[]): Sequences => ({ unique: entries, withDuplicates: entries });
const issue = { title: 'Titre', logical: 'todo' as const, priority: 0 };
const delegated = (logical: 'todo' | 'dev' = 'todo') => [
  ext('ticket.delegated', { linearSessionId: DEV_SESSION, issue: { ...issue, logical } }),
  sh({ type: 'session.linked', linearSessionId: DEV_SESSION }),
];
const pr = { number: 1, url: 'https://forge/pr/1', branch: 'agent/rel-1' };
const runStarted = (job = 'dev', runId = 'r1') => sh({ type: 'run.started', runId, job, queue: 'dev', claudeSessionId: 'claude-1' });
const runFinished = (outcome: 'success' | 'failure', job = 'dev', runId = 'r1') => ext('run.finished', { runId, job, outcome, costUsd: 0.5, turns: 3, lastText: 'fini' });
const verifyFailed = (job = 'dev', runId = 'r1') => ext('verify.failed', { runId, job, failures: VERIFY_FAILURES });
/** A run of `job` that ends, then its verification fails. */
const failedAttempt = (job: string, runId: string) => [runStarted(job, runId), runFinished('success', job, runId), verifyFailed(job, runId)];
/** The relaunch of fix-ci its verify.failed decides waits behind the tests run, which dev's start keeps there (ORC-360). */
const pendingRelaunch = [
  ...delegated(),
  runStarted('fix-ci'),
  runFinished('success', 'fix-ci'),
  runStarted('tests'),
  verifyFailed('fix-ci'),
  runFinished('success', 'tests'),
  verifyFailed('tests'),
];
/** The PR in review fails its CI past the red-CI bound: fix-ci is blocked. */
const redCiBound = () => [ext('pr.opened', pr), ext('status.changed', { from: 'dev', to: 'human_review' }), ...Array.from({ length: 3 }, () => ext('pr.checks_failed', { ...pr, failures: ['test'] }))];
/** The settle after the run's end dies, its retries spent (ORC-339). */
const settleDied = () => ext('effect.failed', { effectId: 'REL-1:1:1', kind: 'settle', eventId: 'ex-1', attempts: 8, error: 'Linear down' });
const reply = (taint: 'trusted' | 'untrusted' = 'trusted') => ext('session.prompted', { linearSessionId: DEV_SESSION, body: 'ok', author: 'lilian' }, taint);

/** Every property gets the same generator; `examples` are tried first, before the random sequences. */
function holds(check: (s: Sequences) => void, examples: Sequences[] = []): void {
  fc.assert(
    fc.property(sequences, check),
    params(examples.map((e): [Sequences] => [e])),
  );
}

/** `holds` for a check that awaits (the store is asynchronous, ORC-132). */
function holdsAsync(check: (s: Sequences) => Promise<void>, examples: Sequences[] = []): Promise<void> {
  return fc.assert(
    fc.asyncProperty(sequences, check),
    params(examples.map((e): [Sequences] => [e])),
  );
}

const run = (s: Sequences): Run => fold(s.withDuplicates, wf);

type Decided = ReturnType<typeof decided>[number];

/** Runs started while handling a step: decided by `decide`, or the pending job started by `settle`. */
const starts = (step: Step) => stepEffects(step).filter((e) => e.kind === 'start_run');
/** A mention that answers a block, as a reply does (ORC-415): a human relaunch when the same decision unblocks. */
const answersBlock = (step: Step): boolean => step.kind === 'decided' && step.event.type === 'session.mentioned' && step.decision.events.some((e) => e.type === 'ticket.unblocked');

/**
 * I5 on one loop: between two resets of its `counter`, the runner gets at most `bound - 1` of its relaunches, counted as it
 * gets them (`launches`, ORC-360: a relaunch kept pending counts once, when it starts, by a decision or by `settle`); and the
 * `failure` that reaches the bound is decided with no relaunch and a block. On a ticket already blocked (ORC-416), the launch
 * would refuse its relaunch: a failure there gets none and counts none, and the block stays, never replaced by the check's
 * (a human push's own check re-blocks on that push: ORC-159).
 */
function loopBounded(r: Run, counter: 'verifyAttempts' | 'redAttempts', bound: number, relaunch: (e: Effect) => boolean, failure: (e: FactoryEvent) => boolean): void {
  let relaunches = 0;
  for (const step of r.steps) {
    if (step.kind === 'decided' && step.decision.events.some((e) => e.type === 'ticket.patched' && e.patch[counter] === 0)) relaunches = 0;
    relaunches += launches(step).filter(relaunch).length;
    expect(relaunches).toBeLessThanOrEqual(bound - 1);
    if (step.kind !== 'decided' || !failure(step.event) || isFenced(step.decision)) continue;
    const blocked = step.before?.blocked;
    if (!blocked && (step.before?.[counter] ?? 0) + 1 < bound) continue;
    expect(step.decision.effects.filter(relaunch)).toEqual([]);
    if (!blocked) {
      expect(step.decision.events.map((e) => e.type)).toContain('ticket.blocked');
      continue;
    }
    expect(step.after?.[counter] ?? 0).toBe(step.before?.[counter] ?? 0);
    expect(step.decision.events.filter((e) => e.type === 'ticket.blocked' && e.kind !== 'human_push')).toEqual([]);
    expect(step.after?.blocked).toBe(true);
  }
}

/** The commands the matrix refuses without resolved roles too (`roles ?? []`): `/refreeze` (ORC-131) and the spec gate's (ORC-212). */
const closedByDefault = (e: FactoryEvent): boolean => e.type === 'command' && [REFREEZE, ...SPEC_COMMANDS].includes(e.payload.name);

describe('decide — properties over generated sequences (ORC-173)', () => {
  it(
    'decide and reduce never throw and never write their inputs',
    () => {
      // `fold` freezes every state, event, decision and the workflow in depth: a write throws in strict mode.
      holds((s) => {
        run(s);
      });
    },
    TIMEOUT,
  );

  describe('projection = replay of the journal (in memory)', () => {
    it(
      'the journal alone rebuilds the projection: after every step, reduce from no state over the journal so far gives the incremental state',
      () => {
        // In memory, over the fold's own journal: this checks that every change the step applies (decided
        // events, shell facts, pending jobs) is journaled and that reduce reads nothing else. A replay of
        // a durable journal, recorded independently of the fold, is the Postgres part below.
        holds((s) => {
          const r = run(s);
          let replayed: TicketState | undefined;
          let j = 0;
          for (const step of r.steps) {
            while (j < step.journalEnd) replayed = reduce(replayed, r.journal[j++] as FactoryEvent | InternalEvent);
            expect(replayed).toEqual(step.after);
          }
          expect(replayed).toEqual(r.final);
        });
      },
      TIMEOUT,
    );

    it.todo('projection = replay of the durable journal on Postgres, run through the harness (ORC-228)');
  });

  describe('I1 — no publication without a green verification on the same SHA', () => {
    it(
      'a job that declares verify publishes its output only on verify.passed of the run whose verification was started',
      () => {
        holds((s) => {
          const r = run(s);
          // The publication the human sees is the run's output (post_output) and the success move, after the factory's own push (ORC-125).
          for (const step of decided(r)) {
            const e = step.event;
            const published = step.decision.effects.filter((x) => x.kind === 'post_output');
            if (e.type === 'publish.done') {
              // Fenced unless the ticket still holds that attempt: a stop's late result shows nothing.
              if (published.length > 0) expect(step.before?.verifyingRunId).toBe(e.payload.runId);
              continue;
            }
            if (e.type !== 'run.finished' && e.type !== 'verify.passed') {
              expect(published).toEqual([]);
              continue;
            }
            if ((wf.jobs[e.payload.job]?.verify.length ?? 0) === 0) continue;
            if (e.type === 'run.finished') {
              expect(step.decision.effects.filter((x) => x.kind === 'post_output' || x.kind === 'move')).toEqual([]);
              continue;
            }
            if (published.length === 0) continue;
            expect(step.before?.verifyingRunId).toBe(e.payload.runId);
            const started = r.journal.slice(0, step.journalEnd).some((x) => x.type === 'verify.started' && x.runId === e.payload.runId);
            expect(started).toBe(true);
          }
        });
      },
      TIMEOUT,
    );

    it(
      'I1 on the SHA: whatever was found green and pushed, in any order, a merge carries only the last commit verify found green',
      () => {
        const SHAS = ['aaa', 'bbb', 'ccc'];
        const step = fc.oneof(
          fc.record({ green: fc.constantFrom(...SHAS) }),
          fc.record({ shown: fc.constantFrom(...SHAS) }),
          fc.record({ done: fc.constant(true) }),
        );
        fc.assert(
          fc.property(fc.array(step, { maxLength: 12 }), (steps) => {
            let t: TicketState = { ...newTicketState(PROJECT, TICKET, 'T', 'human_review', 0), delegated: true, prNumber: 1, prState: 'OPEN', reviewSha: 'aaa' };
            let n = 0;
            for (const s of steps) {
              n += 1;
              const base = { id: `i1-${n}`, at: n, projectId: PROJECT, ticketId: TICKET, ...TRUSTED };
              if ('shown' in s) {
                // A commit reaches the review: the factory's record of it, a push or a run since.
                t = reduce(t, { type: 'status.recorded', to: 'human_review', reviewSha: s.shown } as InternalEvent)!;
                continue;
              }
              if ('green' in s) {
                const e = { ...base, type: 'verify.passed', payload: { runId: 'r', job: 'dev', sha: s.green } } as FactoryEvent;
                const before: TicketState = { ...t, verifyingRunId: 'r' };
                const d = decide(before, e, wf);
                t = d.events.reduce((x, ev) => reduce(x, ev as InternalEvent)!, reduce(before, e)!);
                t = { ...t, logical: 'human_review', reviewSha: t.reviewSha };
                continue;
              }
              const e = { ...base, type: 'status.changed', actor: 'u', roles: ['team_member', 'repo_writer', 'repo_merger'], payload: { from: 'human_review', to: 'done' } } as FactoryEvent;
              for (const effect of decide({ ...t, recordedStatus: undefined }, e, wf).effects) {
                if (effect.kind === 'merge') expect(effect.sha).toBe(t.verifiedSha);
              }
            }
          }),
          params(),
        );
      },
      TIMEOUT,
    );

    it('I1 on the SHA, by example: a green commit merges, the next one does not until it is green', () => {
      const t: TicketState = { ...newTicketState(PROJECT, TICKET, 'T', 'human_review', 0), delegated: true, prNumber: 1, prState: 'OPEN', reviewSha: 'bbb', verifiedSha: 'aaa' };
      const e = { id: 'x', at: 1, projectId: PROJECT, ticketId: TICKET, ...TRUSTED, type: 'status.changed', actor: 'u', roles: ['team_member', 'repo_writer', 'repo_merger'], payload: { from: 'human_review', to: 'done' } } as FactoryEvent;
      expect(decide(t, e, wf).effects.some((x) => x.kind === 'merge')).toBe(false);
      expect(decide({ ...t, verifiedSha: 'bbb' }, e, wf).effects).toContainEqual({ kind: 'merge', sha: 'bbb' });
    });

    it("I1 at the factory's own push: a publish effect is only ever on the commit its decision found green (ORC-125)", () => {
      const t: TicketState = { ...newTicketState(PROJECT, TICKET, 'T', 'dev', 0), delegated: true, verifyingRunId: 'r1', verifiedSha: 'old' };
      fc.assert(
        // The jobs that write: the AI review writes nothing since ORC-183, it publishes no commit.
        fc.property(fc.constantFrom('dev', 'dev-feedback', 'fix-ci'), fc.option(fc.constantFrom('aaa', 'bbb'), { nil: undefined }), (job, sha) => {
          const e = { id: 'x', at: 1, projectId: PROJECT, ticketId: TICKET, ...TRUSTED, type: 'verify.passed', payload: { runId: 'r1', job, ...(sha ? { sha } : {}) } } as FactoryEvent;
          const out = decide(t, e, wf);
          const after = out.events.reduce<TicketState | undefined>((s, ev) => reduce(s, ev), reduce(t, e));
          const published = out.effects.filter((x) => x.kind === 'publish');
          expect(published).toEqual(sha ? [expect.objectContaining({ sha })] : []);
          for (const p of published) expect(mayPublish(after, (p as { sha: string }).sha)).toBe(true);
        }),
        params(),
      );
    });
  });

  describe('I2 — no gate passed without an approval later than the last push', () => {
    it(
      'the merge gate: whatever was shown, pushed by a human or found green, in any order, a Done after a human push merges nothing until a new head is shown (ORC-159)',
      () => {
        const SHAS = ['aaa', 'bbb', 'ccc'];
        const step = fc.oneof(
          fc.record({ shown: fc.constantFrom(...SHAS) }),
          fc.record({ pushed: fc.constantFrom(...SHAS) }),
          fc.record({ green: fc.constantFrom(...SHAS) }),
          fc.record({ done: fc.constant(true) }),
        );
        fc.assert(
          fc.property(fc.array(step, { maxLength: 12 }), (steps) => {
            let t: TicketState = { ...newTicketState(PROJECT, TICKET, 'T', 'human_review', 0), delegated: true, prNumber: 1, prState: 'OPEN', reviewSha: 'aaa', verifiedSha: 'aaa' };
            // A human pushed since the commit shown to the reviewer: no approval of that commit counts any more.
            let pushedSinceShown = false;
            let n = 0;
            const apply = (e: FactoryEvent, before: TicketState) => decide(before, e, wf).events.reduce((x, ev) => reduce(x, ev as InternalEvent)!, reduce(before, e)!);
            for (const s of steps) {
              n += 1;
              const base = { id: `i2-${n}`, at: n, projectId: PROJECT, ticketId: TICKET, ...TRUSTED };
              if ('shown' in s) {
                t = reduce({ ...t, blocked: false, blockKind: undefined }, { type: 'status.recorded', to: 'human_review', reviewSha: s.shown } as InternalEvent)!;
                pushedSinceShown = false;
                continue;
              }
              if ('pushed' in s) {
                // The factory's own publication (the commit found green) is no human push.
                if (s.pushed !== t.verifiedSha) pushedSinceShown = true;
                t = apply({ ...base, taint: 'untrusted', type: 'push.human', payload: { branch: 'agent/rel-1', sha: s.pushed, author: 'h' } } as FactoryEvent, t);
                continue;
              }
              if ('green' in s) {
                t = apply({ ...base, type: 'verify.passed', payload: { runId: 'r', job: 'dev', sha: s.green } } as FactoryEvent, { ...t, verifyingRunId: 'r' });
                t = { ...t, logical: 'human_review' };
                continue;
              }
              const e = { ...base, type: 'status.changed', actor: 'u', roles: ['team_member', 'repo_writer', 'repo_merger'], payload: { from: 'human_review', to: 'done' } } as FactoryEvent;
              const merges = decide({ ...t, recordedStatus: undefined }, e, wf).effects.filter((x) => x.kind === 'merge');
              if (pushedSinceShown) expect(merges).toEqual([]);
            }
          }),
          params(),
        );
      },
      TIMEOUT,
    );

    it.todo('I2 on the other gates: the spec gate (no gate in decide yet: human gates of ORC-212, ORC-198)');
  });
  describe('I3 — a frozen test leaves the freeze only through a human /refreeze', () => {
    // Two red checks of the tests step, each with its freeze, then a /refreeze by a member who is not a maintainer.
    const A = { sha: 'aaa', files: { 'a.test.ts': '1' } };
    const B = { sha: 'bbb', files: { 'a.test.ts': '2' } };
    const tests = (id: string, frozen: typeof A) => [
      sh({ type: 'run.started', runId: id, job: 'tests', queue: 'dev', claudeSessionId: 'claude-1' }),
      ext('run.finished', { runId: id, job: 'tests', outcome: 'success', costUsd: 0.5, turns: 3, lastText: 'fini' }),
      ext('verify.passed', { runId: id, job: 'tests', red: 'assertion', frozen }),
    ];
    const byMember: Entry = {
      kind: 'external',
      event: { ...(ext('command', { name: REFREEZE, body: '', linearSessionId: 's-q1', author: 'armand', frozen: B }).event as FactoryEvent), actor: 'u-dev', roles: ['team_member'] },
    };
    const refrozen = seq(...delegated('dev'), ...tests('r1', A), ...tests('r2', B), byMember);
    // A frozen test conflict build reports (ORC-499), then tests corrects the frozen file: on factory/default its print stays.
    const done = { status: 'done' as const, summary: 's', tests_added: [], why: '', assumptions: [], risks: [], untested: [], review_hints: [] };
    const report = { ...done, status: 'blocked' as const, question: 'refreeze ?', reason: 'frozen_conflict' as const, frozen_conflict: { tests: ['a.test.ts'], why: 'faux', criterion: 'critère 1', fix: 'corriger' } };
    const corrected = seq(
      ...delegated('dev'),
      ...tests('r1', A),
      sh({ type: 'run.started', runId: 'r2', job: 'dev', queue: 'dev', claudeSessionId: 'claude-1' }),
      ext('run.finished', { runId: 'r2', job: 'dev', outcome: 'success', costUsd: 0.5, turns: 3, lastText: 'fini', attempt: 'needs_input', output: report }),
      sh({ type: 'run.started', runId: 'r3', job: 'tests', queue: 'dev', claudeSessionId: 'claude-1' }),
      ext('run.finished', { runId: 'r3', job: 'tests', outcome: 'success', costUsd: 0.5, turns: 3, lastText: 'fini', attempt: 'succeeded', output: { ...done, frozen_verdict: { verdict: 'corrected', why: 'faux' } } }),
      ext('verify.passed', { runId: 'r3', job: 'tests', red: 'assertion', frozen: B, frozenTouched: ['a.test.ts'] }),
    );
    it(
      'a frozen file is dropped, or its fingerprint changes, only on a /refreeze signed by a designated maintainer',
      () => {
        holds((s) => {
          for (const step of decided(run(s))) {
            const before = step.before?.frozenTests?.files ?? {};
            const after = step.after?.frozenTests?.files ?? {};
            if (Object.entries(before).every(([path, print]) => after[path] === print)) continue;
            const e = step.event;
            expect(e.type === 'command' && e.payload.name === REFREEZE && !!e.actor && !!e.roles?.includes('maintainer')).toBe(true);
          }
        }, [refrozen, corrected]);
      },
      TIMEOUT,
    );

    it.todo('I3 on the writes: no write effect targets a frozen file (the agent writes in its sandbox; checked by factory/tests-gelés, ORC-151)');
  });
  describe('I4 — the risk of a run never goes down', () => {
    // intake assesses a high risk, then a later intake proposes a low one.
    const assessedRisk = (id: string, risk: 'low' | 'high') => [
      sh({ type: 'run.started', runId: id, job: 'intake', queue: 'dev', claudeSessionId: `claude-${id}` }),
      ext('run.finished', {
        runId: id, job: 'intake', outcome: 'success', costUsd: 0.1, turns: 3, lastText: 'lu', attempt: 'succeeded',
        output: { status: 'done', summary: 's', tests_added: [], why: '', assumptions: [], risks: [], untested: [], review_hints: [], intake: { size: 'm', risk, complete: true, missing: [], screen: false } },
      }),
    ];
    const lowered = seq(...delegated(), ...assessedRisk('r1', 'high'), ...assessedRisk('r2', 'low'));
    // Taken back, then delegated again (ORC-365): a new run, whose intake proposes low.
    const redelegated = seq(...delegated(), ...assessedRisk('r1', 'high'), ext('ticket.undelegated', {}), ...delegated(), ...assessedRisk('r2', 'low'));
    it(
      'within a run, once assessed, the risk stays and never goes below what it was; the visual proof, once required, stays required',
      () => {
        holds((s) => {
          for (const step of run(s).steps) {
            // A delegation that starts a run starts a new one: the only step that lowers them, and only to cleared (ORC-365).
            if (step.kind === 'decided' && step.event.type === 'ticket.delegated' && step.launches.length) {
              if (step.before?.risk) expect(step.after).toMatchObject({ risk: null, visualProof: null });
              continue;
            }
            const before = step.before?.risk;
            if (before) expect(step.after?.risk && higherRisk(before, step.after.risk)).toBe(step.after?.risk);
            if (step.before?.visualProof) expect(step.after?.visualProof).toBe('required');
          }
        }, [lowered, redelegated]);
      },
      TIMEOUT,
    );
    it(
      'a ticket delegated again starts from its new intake: low after high',
      () => {
        expect(run(redelegated).steps.at(-1)?.after?.risk).toBe('low');
        expect(run(lowered).steps.at(-1)?.after?.risk).toBe('high');
      },
      TIMEOUT,
    );
  });

  describe('a settle stuck on a ticket blocked already (ORC-362)', () => {
    it('shows the block that was there alone, and the lift of that block starts the pending job, once', () => {
      // A relaunch of fix-ci kept pending behind the tests run, the red-CI bound blocks fix-ci, then the settle dies.
      const r = run(seq(...pendingRelaunch, ...redCiBound(), settleDied(), ext('pr.checks_passed', pr), runStarted('fix-ci', 'r9'), runFinished('success', 'fix-ci', 'r9')));
      const died = decided(r).find((s) => s.event.type === 'effect.failed')!;
      expect(died.before?.blocked).toBe(true);
      expect(died.decision.events.map((e) => e.type)).not.toContain('ticket.blocked');
      expect(died.decision.effects).toEqual([]);
      expect(died.after).toMatchObject({ blocked: true, blockReason: died.before?.blockReason });
      const pendingJob = died.after!.pendingJob!;
      expect(pendingJob).toBeDefined();
      // The green CI lifts the red-CI block: nothing else will start the pending job, its own decision does, through settle.
      const lift = r.steps.findIndex((s) => s.event.type === 'pr.checks_passed');
      expect(r.steps[lift]!.after).toMatchObject({ blocked: false });
      const started = r.steps.slice(lift).flatMap(launches).filter((e) => e.job === pendingJob.job && e.input === pendingJob.input);
      expect(started).toHaveLength(1);
      // By the lift itself, not by a later run's end.
      expect(r.steps.slice(lift).find((s) => s.kind === 'settled')).toMatchObject({ event: { type: 'pr.checks_passed' }, start: { job: pendingJob.job, input: pendingJob.input } });
    });
  });

  describe('I5 — every loop has a bounded counter, red CI included', () => {
    it(
      'a verify loop of verify_attempts = N + 1 relaunches at most N times, and its (N+1)-th failure blocks',
      () => {
        // Today the bound counts attempts (verify_attempts), the target counts relaunches (ORC-138, point 8):
        // N + 1 attempts here is the target's bound N, until ORC-187 converts the unit.
        // Counted as the runner gets them (`loopBounded`): a decision that starts a pending job hands over the start an earlier one made.
        // Found by fast-check (ORC-360): the red-CI bound then blocks fix-ci, and a debounce took that block for a pending job
        // no settle could start: it lifted the block and started the relaunch, in place of its own job.
        const redCiOnPending = seq(...pendingRelaunch, ...redCiBound(), ext('timer.fired', DEBOUNCE));
        // ORC-339's own path: the settle dies, the ticket is blocked on the pending relaunch, the debounce starts it, once.
        const stuckSettle = seq(...pendingRelaunch, settleDied(), ext('timer.fired', DEBOUNCE));
        // ORC-362: the settle dies on the ticket the red-CI bound blocked, and a green CI lifts that block: the relaunch starts, once.
        const stuckOnBlocked = seq(...pendingRelaunch, ...redCiBound(), settleDied(), ext('pr.checks_passed', pr), ...failedAttempt('fix-ci', 'r9'));
        // Found by the count of launches (ORC-360): a relaunch kept pending outlived the green check that started the loop over;
        // settle then started it, on failures gone, and the new loop still had all its relaunches (attempts 3).
        const pendingPastGreen = seq(
          ...delegated(),
          runStarted(),
          runFinished('success'),
          runStarted(),
          verifyFailed(),
          runFinished('success'),
          verifyFailed(),
          runStarted('dev', 'r2'),
          runFinished('success', 'dev', 'r2'),
          ext('verify.passed', { runId: 'r2', job: 'dev' }),
          ...failedAttempt('dev', 'r3'),
          ...failedAttempt('dev', 'r4'),
        );
        // Found by fast-check (ORC-416): at verify_attempts 1 the first failure blocks; the done of a run started anyway is
        // kept (ORC-403), and its failed check no longer replaces that block.
        const failedOnBlock = seq(...delegated(), ...failedAttempt('dev', 'r1'), ...failedAttempt('dev', 'r2'));
        fc.assert(
          fc.property(sequences, fc.integer({ min: 1, max: 3 }), (s, attempts) => {
            const w = workflow(attempts);
            // The red check's returns have their own counter: the next property.
            loopBounded(
              fold(s.withDuplicates, w),
              'verifyAttempts',
              attempts,
              (e) => e.kind === 'start_run' && e.input === 'verify_failures' && !w.jobs[e.job]?.red,
              (e) => e.type === 'verify.failed' && !w.jobs[e.payload.job]?.red,
            );
          }),
          params<[Sequences, number]>([[redCiOnPending, 2], [stuckSettle, 2], [stuckOnBlocked, 2], [pendingPastGreen, 3], [failedOnBlock, 1]]),
        );
      },
      TIMEOUT,
    );

    it(
      'the red check in blocking mode sends the tests step back at most red.attempts - 1 times, then blocks (ORC-123)',
      () => {
        const base = workflow();
        const tests = base.jobs['tests']!;
        const w = { ...base, jobs: { ...base.jobs, tests: { ...tests, red: { ...tests.red!, mode: 'blocking' as const } } } };
        const bound = tests.red!.attempts;
        fc.assert(
          fc.property(sequences, (s) => {
            loopBounded(
              fold(s.withDuplicates, w),
              'redAttempts',
              bound,
              (e) => e.kind === 'start_run' && e.job === 'tests' && e.input === 'verify_failures',
              (e) => e.type === 'verify.failed' && e.payload.job === 'tests',
            );
          }),
          params<[Sequences]>(),
        );
      },
      TIMEOUT,
    );

    /**
     * The review and CI loop of the pack, bounded by `limits.ci_fix_attempts` (the preset's `review_ci`): between two resets
     * (another PR, a human relaunch), red CI starting `fix-ci` (ORC-270), a conflict starting the rebase step (ORC-146) and the
     * end of the AI review with a blocking finding starting `fix-review` (ORC-184) count on one counter, at most that many
     * runs; once the bound is reached, a red CI or a conflict whose rule matches, or a review that still finds, starts nothing
     * and blocks the ticket. A green CI is no reset: the review would loop for good between its fix and the CI. The count is
     * the model's, kept from the decisions; the ticket's `ciFixAttempts` must agree with it after every step.
     *
     * On a ticket waiting on its blockers (ORC-363), a red CI or a conflict starts nothing and blocks nothing, at the bound or
     * not: a block would end the wait and lose its start. The wait keeps it, and its round is that of `blockers.done`, which
     * starts its run under the bound and blocks past it (ORC-464). The bound on runs stays whole: only where a run would
     * start is the count taken, or the ticket blocked.
     */
    const BY_EVENT: Partial<Record<EventType, string>> = { 'pr.checks_failed': 'fix-ci', 'pr.conflicted': 'rebase' };
    // The lens that publishes the review: its end starts the fix of the review loop.
    const BY_LENS: Partial<Record<string, string>> = { 'review-security': 'fix-review' };
    // The end of a wait that kept a red CI or a conflict (ORC-464) makes its round.
    const keptRound = (step: Decided): string | undefined => (step.before?.waitingOn?.round ? step.before.waitingOn.lift?.job : undefined);
    const loopJob = (step: Decided): string | undefined => {
      const e = step.event;
      if (e.type === 'blockers.done') return keptRound(step);
      return e.type === 'run.finished' ? BY_LENS[e.payload.job] : BY_EVENT[e.type];
    };
    const redCiBounded = (r: Run, bound: number): void => {
      let fixes = 0;
      for (const step of decided(r)) {
        if (step.decision.events.some((e) => e.type === 'ticket.patched' && e.patch.ciFixAttempts === 0)) {
          // Only another PR or a human ends the loop: a reset by anything else, a green CI included, would let it run unbounded.
          if (!answersBlock(step)) expect(CI_RESETS, 'reset of the review and CI loop').toContain(step.event.type);
          fixes = 0;
        }
        const job = loopJob(step);
        const runs = job ? step.decision.effects.filter((e) => e.kind === 'start_run' && e.job === job) : [];
        fixes += runs.length;
        expect(fixes, 'runs of the review and CI loop').toBeLessThanOrEqual(bound);
        if (step.after) expect(step.after.ciFixAttempts, 'ciFixAttempts').toBe(fixes);
        const types = step.decision.events.map((e) => e.type);
        if (job && step.event.type !== 'run.finished' && step.event.type !== 'blockers.done' && step.before?.waitingOn) {
          // Kept by the wait, at the bound or not: nothing starts, nothing blocks.
          expect(runs).toEqual([]);
          expect(types, 'a red CI or a conflict on a waiting ticket blocks nothing').not.toContain('ticket.blocked');
          continue;
        }
        if (!job || (step.before?.ciFixAttempts ?? 0) < bound) continue;
        expect(runs).toEqual([]);
        if (step.event.type === 'blockers.done') {
          // The round the wait kept, past the bound: the ticket blocked, unless it moved on meanwhile (nothing made then).
          if (step.decision.trace.some((t) => t.endsWith(`bound ${bound} reached`))) expect(types).toContain('ticket.blocked');
          continue;
        }
        if (step.event.type === 'run.finished') {
          // The review that publishes with a blocking finding standing, past the bound: published, and the ticket blocked.
          const found = step.decision.effects.some((e) => e.kind === 'review' && e.publish) && blockingTotal(step.after?.reviewBlocking?.counts ?? {}) > 0;
          if (found) expect(types, 'a review past the bound blocks').toContain('ticket.blocked');
          continue;
        }
        const matched = step.decision.trace.includes(`on.${step.event.type}[0]`);
        const refused = step.decision.trace.includes(`merged: refused ${job}`);
        expect(types).toEqual(matched && !refused ? ['ticket.blocked'] : []);
      }
    };
    const ciBound = wf.limits.ciFixAttempts;
    // A human event that starts work, blocked or not (ORC-184), the repair of one included: `factory run repair` is an operator's.
    const CI_RESETS: EventType[] = ['pr.opened', 'session.prompted', 'ticket.commented', 'status.changed', 'ticket.delegated', 'dead_letter.repaired'];
    const redCiCounterexample = seq(
      ...delegated(),
      ext('pr.opened', pr),
      ext('status.changed', { from: 'todo', to: 'human_review' }),
      ...Array.from({ length: ciBound + 2 }, () => ext('pr.checks_failed', { ...pr, failures: ['test'] })),
    );

    // Found by fast-check (ORC-462): intake ends on a ticket « blocked by » another, which then waits on it (ORC-363); a red
    // CI starts no fix-ci, held by the wait, and still took a round of the loop.
    const waitInReview: Entry[] = [
      ...delegated(),
      runStarted('intake', 'r2'),
      ext('run.finished', {
        runId: 'r2',
        job: 'intake',
        outcome: 'success',
        costUsd: 0.5,
        turns: 3,
        lastText: 'fini',
        ...handedBack({ intake: { size: 'xs', risk: 'low', complete: true, screen: false, missing: [] } }),
        blockedBy: [{ identifier: 'REL-2', stateName: 'In Progress' }],
      }),
      ext('pr.opened', pr),
      ext('status.changed', { from: 'dev', to: 'human_review' }),
    ];
    const redCi = (): Entry => ext('pr.checks_failed', { ...pr, failures: ['test'] });
    const redCiOnWait = seq(...waitInReview, redCi());

    // ORC-464: the red CI the wait kept is its fix once the blockers are done, counted then; past the bound, blocked then.
    const done = ext('blockers.done', { blockers: ['REL-2'] });
    const redCiKept = seq(...waitInReview, redCi(), done);
    const redCiKeptPastBound = [...waitInReview, ...Array.from({ length: ciBound + 1 }, redCi), done];

    it(
      'red CI relaunches fix-ci at most ci_fix_attempts times between two resets, and the next red CI blocks (ORC-270)',
      () => {
        fc.assert(
          fc.property(sequences, fc.integer({ min: 0, max: 3 }), (s, bound) => redCiBounded(fold(s.withDuplicates, workflow(2, bound)), bound)),
          params<[Sequences, number]>([[redCiCounterexample, ciBound], [redCiOnWait, ciBound], [redCiKept, ciBound], [redCiKept, 0], [seq(...redCiKeptPastBound), 0]]),
        );
      },
      TIMEOUT,
    );

    it('the counterexample of ORC-462: a red CI on a ticket waiting on its blockers starts no fix-ci and counts no round', () => {
      const r = run(redCiOnWait);
      const red = decided(r).find((s) => s.event.type === 'pr.checks_failed')!;
      expect(red.before?.waitingOn).toBeDefined();
      expect(red.decision.effects.filter((e) => e.kind === 'start_run')).toEqual([]);
      expect(r.final).toMatchObject({ blocked: false, ciFixAttempts: 0 });
    });

    it('ORC-464: the red CI the wait kept starts its fix-ci once the blockers are done, one round counted then', () => {
      const r = run(redCiKept);
      expect(decided(r).at(-1)!.decision.effects).toContainEqual(expect.objectContaining({ kind: 'start_run', job: 'fix-ci', input: 'ci_failures' }));
      expect(r.final).toMatchObject({ blocked: false, ciFixAttempts: 1 });
    });

    it(`ORC-464: past the bound, the red CIs the wait kept block nothing while it waits, and block the ticket once the blockers are done`, () => {
      const r = fold(redCiKeptPastBound, workflow(2, 0));
      expect(decided(r).slice(0, -1).some((s) => s.decision.events.some((e) => e.type === 'ticket.blocked'))).toBe(false);
      expect(r.final).toMatchObject({ blocked: true, blockKind: 'ci_bound', ciFixAttempts: 0 });
    });

    // A rebase and a red CI on one counter (ORC-146): one of each, then the next conflict blocks.
    const sharedCounterexample = seq(
      ...delegated(),
      ext('status.changed', { from: 'todo', to: 'human_review' }),
      ext('pr.opened', { ...pr }),
      ext('pr.conflicted', { ...pr, headSha: 'h1', baseRef: 'main' }),
      ext('pr.checks_failed', { ...pr, failures: ['test'] }),
      ext('pr.conflicted', { ...pr, headSha: 'h2', baseRef: 'main' }),
    );

    it(
      'a conflict starts the rebase step on the same counter as red CI, and past the bound blocks (ORC-146)',
      () => {
        fc.assert(
          fc.property(sequences, fc.integer({ min: 0, max: 3 }), (s, bound) => redCiBounded(fold(s.withDuplicates, workflow(2, bound)), bound)),
          params<[Sequences, number]>([[sharedCounterexample, ciBound]]),
        );
      },
      TIMEOUT,
    );

    it(`the counterexample of ORC-173: ${ciBound} fix-ci, then the ticket is blocked for its red CI`, () => {
      const r = run(redCiCounterexample);
      expect(effects(r).filter((e) => e.kind === 'start_run' && e.job === 'fix-ci')).toHaveLength(ciBound);
      expect(r.final).toMatchObject({ blocked: true, blockReason: `CI still failing after ${ciBound} attempts of fix-ci.`, ciFixAttempts: ciBound });
    });

    // Found by the review loop (ORC-184): a red CI, then a green one, then two reviews that find; with the count reset by the
    // green CI, the second review would start a third run of the loop.
    const reviewRound = (n: number): Entry[] => [
      runStarted('review-security', `rv${n}`),
      ext('run.finished', { runId: `rv${n}`, job: 'review-security', outcome: 'success', costUsd: 0.5, turns: 3, lastText: 'fini', ...handedBack({ findings: [BLOCKING] }) }),
    ];
    const reviewCounterexample = seq(
      ...delegated(),
      runStarted(),
      runFinished('success'),
      ext('verify.passed', { runId: 'r1', job: 'dev', sha: 'aaa' }),
      ext('publish.done', { runId: 'r1', job: 'dev', sha: 'aaa' }),
      sh({ type: 'status.recorded', to: 'ai_review' }),
      ext('pr.opened', { ...pr }),
      ext('pr.checks_failed', { ...pr, failures: ['test'] }),
      ext('pr.checks_passed', { ...pr }),
      ...reviewRound(1),
      ...reviewRound(2),
      ...reviewRound(3),
    );

    it(
      'the AI review with a blocking finding starts fix-review on the same counter as red CI and conflicts, and past the bound blocks (ORC-184)',
      () => {
        fc.assert(
          fc.property(sequences, fc.integer({ min: 0, max: 3 }), fc.boolean(), (s, bound, aiReview) => redCiBounded(fold(s.withDuplicates, workflow(2, bound, aiReview)), bound)),
          params<[Sequences, number, boolean]>([[reviewCounterexample, ciBound, true], [reviewCounterexample, ciBound, false]]),
        );
      },
      TIMEOUT,
    );

    it(`the counterexample of the review loop: ${ciBound} runs of the loop, then the review that still finds blocks the ticket`, () => {
      const r = fold(reviewCounterexample.withDuplicates, workflow(2, ciBound, true));
      expect(effects(r).filter((e) => e.kind === 'start_run' && (e.job === 'fix-review' || e.job === 'fix-ci'))).toHaveLength(ciBound);
      expect(r.final).toMatchObject({ blocked: true, blockKind: 'limit', blockedJob: 'fix-review', ciFixAttempts: ciBound });
    });

    /**
     * The human review loop (ORC-190), bounded by `limits.human_review_rounds` (the preset's `human_review`), apart from the
     * review and CI loop. Between two resets (another PR, a human relaunch), the rounds started are at most that many: `fix-human`
     * started by a decision, a relaunch of a lost attempt (`relaunchOf`), a return of the verify loop (`verify_failures`, on its own
     * counter) or the start of a job already pending (`pending.cleared`, counted when it was decided) aside. The ticket's
     * `humanReviewRounds` agrees with the model after every step; a round past
     * the bound starts nothing and blocks; and no round moves the count of the review and CI loop up.
     */
    const HUMAN_RESETS: EventType[] = ['pr.opened', 'session.prompted', 'ticket.commented', 'status.changed', 'ticket.delegated', 'dead_letter.repaired'];
    const humanRoundsBounded = (r: Run, bound: number): void => {
      let rounds = 0;
      for (const step of decided(r)) {
        const { events, effects, trace } = step.decision;
        if (events.some((e) => e.type === 'ticket.patched' && e.patch.humanReviewRounds === 0)) {
          if (!answersBlock(step)) expect(HUMAN_RESETS, 'reset of the human review loop').toContain(step.event.type);
          rounds = 0;
        }
        // A pending start was counted when it was decided, unless a human relaunch starts it: that gave the rounds back, it is the first.
        const pendingStart = events.some((e) => e.type === 'pending.cleared') && !HUMAN_RESETS.includes(step.event.type) && !answersBlock(step);
        const started = effects.filter((e) => e.kind === 'start_run' && e.job === 'fix-human' && !e.relaunchOf && e.input !== 'verify_failures' && !pendingStart);
        rounds += started.length;
        expect(rounds, 'rounds of human review feedback').toBeLessThanOrEqual(bound);
        if (step.after) expect(step.after.humanReviewRounds ?? 0, 'humanReviewRounds').toBe(rounds);
        if (started.length) expect(step.after?.ciFixAttempts ?? 0, 'ciFixAttempts at a human round').toBeLessThanOrEqual(step.before?.ciFixAttempts ?? 0);
        if (trace.includes(`human review: fix-human bound ${bound} reached`)) {
          expect(started).toEqual([]);
          expect(events.map((e) => e.type), 'a round past the bound blocks').toContain('ticket.blocked');
        }
      }
    };
    const humanBound = wf.limits.humanReviewRounds!;
    const reviewed = (n: number): Entry => {
      const e = ext('pr.reviewed', { ...pr, kind: 'review', author: 'octo', body: `Round ${n}.`, state: 'COMMENTED' }, 'untrusted');
      return { kind: 'external', event: { ...(e as { event: FactoryEvent }).event, actor: 'github:octo', roles: ['repo_writer'] } };
    };
    const humanCounterexample = seq(
      ...delegated(),
      ext('status.changed', { from: 'todo', to: 'human_review' }),
      ext('pr.opened', { ...pr }),
      ...Array.from({ length: humanBound + 1 }, (_, i) => [reviewed(i + 1), ext('timer.fired', { kind: 'debounce', payload: { job: 'fix-human', inbox: true } })]).flat(),
    );

    it(
      'human review feedback starts fix-human at most human_review_rounds times between two resets, apart from the review and CI loop, and past it blocks (ORC-190)',
      () => {
        fc.assert(
          fc.property(sequences, fc.integer({ min: 0, max: 3 }), fc.boolean(), (s, bound, aiReview) => {
            const base = workflow(2, 2, aiReview);
            humanRoundsBounded(fold(s.withDuplicates, { ...base, limits: { ...base.limits, humanReviewRounds: bound } }), bound);
          }),
          params<[Sequences, number, boolean]>([[humanCounterexample, humanBound, true], [humanCounterexample, humanBound, false], [humanCounterexample, 0, false]]),
        );
      },
      TIMEOUT,
    );

    it(`the counterexample of the human review loop: ${humanBound} rounds, then the next feedback blocks the ticket`, () => {
      const r = run(humanCounterexample);
      expect(effects(r).filter((e) => e.kind === 'start_run' && e.job === 'fix-human')).toHaveLength(humanBound);
      expect(r.final).toMatchObject({ blocked: true, blockKind: 'limit', blockedJob: 'fix-human', humanReviewRounds: humanBound, ciFixAttempts: 0 });
      expect(r.final!.humanInbox.map((i) => i.body)).toContain(`Round ${humanBound + 1}.`);
    });
  });

  describe('I6 — no human message is lost', () => {
    it(
      'feedback leaves humanInbox only when a run that consumes it starts',
      () => {
        holds((s) => {
          for (const step of run(s).steps) {
            const kept = step.before?.humanInbox ?? [];
            const now = step.after?.humanInbox ?? [];
            if (kept.every((f) => now.includes(f))) continue;
            expect(step.kind === 'shell' && step.event.type === 'feedback.consumed').toBe(true);
          }
        });
      },
      TIMEOUT,
    );

    it(
      'a reply in the dev session of a delegated ticket is recorded or delivered, whatever its status (ORC-267), or refused and answered (ORC-186)',
      () => {
        const counterexample = seq(...delegated(), reply());
        holds((s) => {
          for (const step of decided(run(s))) {
            const e = step.event;
            if (e.type !== 'session.prompted' || !step.after?.delegated || e.payload.linearSessionId !== step.after.linearSessionId) continue;
            const recorded = step.decision.events.some((x) => x.type === 'feedback.appended' && x.item.body === e.payload.body);
            const delivered = step.decision.effects.some((x) => x.kind === 'start_run' && x.inputText === e.payload.body);
            // A reply the matrix refuses is not lost either: its author gets the refusal in the session.
            const refused =
              step.decision.trace.some((t) => t.startsWith(AUTHZ_REFUSED)) &&
              step.decision.effects.some((x) => x.kind === 'activity' && x.linearSessionId === e.payload.linearSessionId);
            expect(recorded || delivered || refused, 'reply in the dev session recorded, delivered or refused').toBe(true);
          }
        }, [counterexample]);
      },
      TIMEOUT,
    );

    it.todo('I6 — humanInbox, delivery to an attempt or a traced acknowledgement, for every human event and pendingJob kept (ORC-133)');
  });

  describe('I7 — never two active attempts that are not allowed', () => {
    it(
      'one decision starts at most one run in the dev slot',
      () => {
        holds((s) => {
          for (const step of decided(run(s))) {
            expect(step.decision.effects.filter((e) => isDevStart(e, wf)).length).toBeLessThanOrEqual(1);
          }
        });
      },
      TIMEOUT,
    );

    it.todo('I7 — a start is emitted only when the slot is free in the state (activeAttempts in decide, today scheduler.tryAcquire and pendingJob in the orchestrator, ORC-133)');
  });

  describe('I8 — a terminal state stays reachable from any state, and is absorbing', () => {
    it(
      '(a) from any reachable state, control.stop stops the dev work and blocks the ticket in one step',
      () => {
        const stop = { ...TRUSTED, id: 'stop', type: 'control.stop', at: 0, projectId: PROJECT, ticketId: TICKET, payload: {} } as FactoryEvent;
        holds((s) => {
          for (const step of run(s).steps) {
            if (!step.after) continue;
            const d = decide(step.after, stop, wf);
            expect(d.effects).toContainEqual({ kind: 'stop_run' });
            const after = d.events.reduce<TicketState | undefined>((t, e) => reduce(t, e), reduce(step.after, stop));
            expect(after).toMatchObject({ blocked: true, pendingJob: undefined, verifyingRunId: undefined });
          }
        });
      },
      TIMEOUT,
    );

    it.todo('I8 (a) — the cancel event leads to the terminal status cancelled (no terminal status yet: run.cancel and statuses of ORC-133)');

    // A human takes the ticket back (moves it anywhere but done, delegates it again) or a new PR opens: it is no longer delivered.
    // A repair that replays or forces such an event (ORC-175) is that event.
    const reopens = (step: Step): boolean => {
      if (step.kind !== 'decided') return false;
      const e = effectiveEvent(step.event);
      if (e.type === 'ticket.delegated') return true;
      if (e.type === 'status.changed') return e.payload.to !== null && e.payload.to !== 'done';
      return e.type === 'pr.opened' && e.payload.number !== step.before?.prNumber;
    };
    const noDevRunAfterMerge = (s: Sequences): void => {
      let merged = false;
      for (const step of run(s).steps) {
        if (reopens(step)) merged = false;
        if (merged) expect(starts(step).filter((e) => isDevStart(e, wf)), 'dev run started after pr.merged').toEqual([]);
        if (step.kind === 'decided' && effectiveEvent(step.event).type === 'pr.merged') merged = true;
      }
    };
    it(
      '(b) after pr.merged, no event starts a dev run (ORC-268)',
      () => {
        // A human relaunch after the merge; and, found by fast-check, a run in flight at the merge whose checks then
        // fail, a debounce armed before the merge that fires after it, and the job kept pending that settle starts.
        const relaunched = seq(...delegated(), ext('pr.merged', pr), ext('control.stop', {}), ext('ticket.commented', { body: 'reprends', author: 'lilian', kind: 'instruction' }));
        const inFlight = seq(
          ...delegated(),
          runStarted(),
          ext('pr.merged', pr),
          runFinished('success'),
          ext('verify.failed', { runId: 'r1', job: 'dev', failures: VERIFY_FAILURES }),
        );
        const debounced = seq(...delegated('dev'), reply(), ext('pr.merged', pr), ext('timer.fired', DEBOUNCE));
        const pending = seq(...delegated('dev'), runStarted(), reply(), ext('timer.fired', DEBOUNCE), ext('pr.merged', pr), runFinished('failure'));
        holds(noDevRunAfterMerge, [relaunched, inFlight, debounced, pending]);
      },
      TIMEOUT,
    );
  });

  describe('I9 — decide is deterministic and reads only its inputs', () => {
    it(
      'the same state and event give the same decision, and the same sequence the same run',
      () => {
        holds((s) => {
          const r = run(s);
          for (const step of decided(r)) expect(decide(step.before, step.event, wf)).toEqual(step.decision);
          expect(run(s)).toEqual(r);
        });
      },
      TIMEOUT,
    );

    it.todo('I9 — effect ids derived from ticket:seq:i, run ids never from randomUUID (effects carry no id yet, ORC-133)');
  });

  describe('I10 — a duplicate has no effect', () => {
    it(
      'duplicating events (same id) anywhere after their original changes neither the final state nor the effects, through the store’s inbox',
      async () => {
        // Duplicates are dropped by what drops them in the inbox: `Store.recordEvent`, here on a MemoryStore.
        // One store for every sequence, each recording its ids under its own prefix. The store answers
        // asynchronously: its answers are taken first, in order, then the fold reads them.
        const store = new MemoryStore();
        let sequence = 0;
        try {
          await holdsAsync(async (s) => {
            const prefix = `s${++sequence}:`;
            const once = fold(s.unique, wf);
            const answers: boolean[] = [];
            for (const entry of s.withDuplicates) {
              if (entry.kind === 'external') answers.push(await store.recordEvent({ ...entry.event, id: prefix + entry.event.id }));
            }
            const twice = fold(s.withDuplicates, wf, () => answers.shift()!);
            expect(twice.final).toEqual(once.final);
            expect(effects(twice)).toEqual(effects(once));
            expect(decided(twice).map((d) => d.decision.timers)).toEqual(decided(once).map((d) => d.decision.timers));
            expect(twice.journal).toEqual(once.journal);
          });
        } finally {
          await store.close();
        }
      },
      TIMEOUT,
    );

    it.todo('I10 — the same fact under two ids (pr:…:checks:…:<at>, ui:…:<at>) is one event (ids derived from the fact, ORC-147)');
  });

  describe('I11 — fencing: a result of an inactive attempt is ignored', () => {
    it(
      'run.finished of a dev job and verify.* for a run that is not the awaited one emit nothing',
      () => {
        holds((s) => {
          for (const step of decided(run(s))) {
            const e = step.event;
            const stale =
              (e.type === 'run.finished' && wf.jobs[e.payload.job]?.queue === 'dev' && e.payload.runId !== step.before?.activeRunId) ||
              ((e.type === 'verify.passed' || e.type === 'verify.failed') && e.payload.runId !== step.before?.verifyingRunId);
            if (!stale) continue;
            expect({ ...step.decision, trace: [] }).toEqual({ events: [], effects: [], timers: [], trace: [] });
          }
        });
      },
      TIMEOUT,
    );

    it(
      'run.lost of a dev job and verify.lost for a run that is not the awaited one emit nothing (ORC-220)',
      () => {
        holds((s) => {
          for (const step of decided(run(s))) {
            const e = step.event;
            const stale =
              (e.type === 'run.lost' && wf.jobs[e.payload.job]?.queue === 'dev' && e.payload.runId !== step.before?.activeRunId) ||
              (e.type === 'verify.lost' && e.payload.runId !== step.before?.verifyingRunId);
            if (!stale) continue;
            expect({ ...step.decision, trace: [] }).toEqual({ events: [], effects: [], timers: [], trace: [] });
          }
        });
      },
      TIMEOUT,
    );

    it(
      'an expired lease relaunches at most once: never a start while the ticket already used its relaunch, and a restart never counts (ORC-220)',
      () => {
        holds((s) => {
          for (const step of decided(run(s))) {
            const e = step.event;
            if (e.type !== 'run.lost' || wf.jobs[e.payload.job]?.queue !== 'dev') continue;
            const started = step.decision.effects.some((c) => c.kind === 'start_run');
            if (e.payload.cause === 'restart') expect(step.decision.events.some((x) => x.type === 'ticket.blocked')).toBe(false);
            if (e.payload.cause === 'lease' && (step.before?.leaseRelaunches ?? 0) >= 1) expect(started).toBe(false);
            if (step.before?.blocked) expect(started).toBe(false);
          }
        });
      },
      TIMEOUT,
    );

    it(
      'an automatic relaunch never passes the bound of the window, whatever the sequence; only a human event resets it (ORC-220)',
      () => {
        holds((s) => {
          for (const step of decided(run(s))) {
            const e = step.event;
            const before = step.before?.cutRelaunches ?? [];
            const recent = before.filter((at) => at > e.at - CUT_WINDOW_MS);
            const relaunched = step.decision.effects.some((c) => (c.kind === 'start_run' && c.relaunchOf !== undefined) || (c.kind === 'run_verify' && e.type === 'verify.lost'));
            if (relaunched && e.type === 'run.lost') expect(recent.length).toBeLessThan(CUT_RELAUNCHES);
            if (relaunched && e.type === 'verify.lost') expect(recent.length).toBeLessThan(CUT_RELAUNCHES);
            const reset = step.decision.events.some((x) => x.type === 'ticket.patched' && x.patch.cutRelaunches?.length === 0);
            if (reset && !answersBlock(step)) expect(['session.prompted', 'ticket.commented', 'status.changed', 'ticket.delegated']).toContain(e.type);
          }
        });
      },
      TIMEOUT,
    );

    it.todo('I11 — attempt:<id>:finished, check:… and effect:<id> fenced by activeAttempts and the attempt’s last SHA (ORC-133)');
  });

  describe('I12 — untrusted content never writes a sensitive path', () => {
    it(
      'a run started by an untrusted event carries the sensitive paths',
      () => {
        holds((s) => {
          for (const step of decided(run(s))) {
            if (step.event.taint !== 'untrusted') continue;
            for (const e of step.decision.effects) {
              if (e.kind !== 'start_run') continue;
              expect(e.sensitivePaths).toEqual(SENSITIVE_PATHS);
            }
          }
        });
      },
      TIMEOUT,
    );

    /**
     * A run that reads the pending feedback while part of it came from an untrusted event is launched with the
     * sensitive paths, whoever starts it: `decide`, or `settle` on the pending job. Checked on the launches, as
     * `Daemon.launch` hands them to the runner (ORC-274), not on the starts `decide` emits.
     */
    const launches0 = (s: Sequences) => run(s).steps.flatMap(launches);
    const feedbackRunSandboxed = (s: Sequences): void => {
      let untrustedPending = false;
      for (const step of run(s).steps) {
        if (step.kind === 'shell' && step.event.type === 'feedback.consumed') untrustedPending = false;
        if (step.kind === 'decided' && step.event.taint === 'untrusted' && step.decision.events.some((e) => e.type === 'feedback.appended')) {
          untrustedPending = true;
        }
        for (const e of launches(step)) {
          if (readsFeedback(e, wf) && untrustedPending) expect(e.sensitivePaths, 'feedback run without the sensitive paths').toEqual(SENSITIVE_PATHS);
        }
      }
    };

    it(
      'untrusted feedback is launched with the sensitive paths, relayed by a later trusted event (ORC-269) or read by a job pending since before it came in (ORC-274)',
      () => {
        // Relayed by the debounce: decide starts the run on all the pending feedback.
        const debounced = seq(...delegated('dev'), reply('untrusted'), ext('timer.fired', DEBOUNCE));
        // Found by fast-check once the fold modelled settle: the pending job was decided before the untrusted reply
        // came in, and settle starts it once the run's check passes, on all the pending feedback. The launch takes the
        // taint of what it reads then. (A failed run blocks the ticket: startRun then refuses the pending job.)
        const pending = (...end: Entry[]) => seq(...delegated('dev'), runStarted(), reply(), ext('timer.fired', DEBOUNCE), reply('untrusted'), ...end);
        const settled = pending(runFinished('success'), ext('verify.passed', { runId: 'r1', job: 'dev' }));
        // Found by fast-check at 10 000 sequences (ORC-180, seed 509541243), shrunk: a run that empties the inbox takes the
        // taint of all it empties, a command included, though the agent is not given a command. Relayed by a trusted timer (a move
        // back to dev did until ORC-190: the human round's debounce, in Human Review, now)...
        const command = () => ext('session.prompted', { linearSessionId: DEV_SESSION, body: 'ok', author: 'lilian', issue, ack: true, kind: 'command' }, 'untrusted');
        const relayed = seq(ext('ticket.delegated', { linearSessionId: undefined, issue }, 'untrusted'), command(), ext('status.changed', { from: 'dev', to: 'human_review' }), ext('timer.fired', { kind: 'debounce', payload: { job: 'fix-human' } }));
        // ... by a trusted comment that resumes a blocked job, or an untrusted one, which is the taint of the run itself (ORC-196)...
        const comment = (taint?: 'untrusted') => ext('ticket.commented', { body: 'reprends', author: 'lilian', kind: 'instruction' }, taint);
        const resumed = seq(...delegated('dev'), ext('agent.asked', { question: 'Laquelle ?', job: 'dev' }), command(), comment());
        const commented = seq(...delegated('dev'), ext('agent.asked', { question: 'Laquelle ?', job: 'dev' }), comment('untrusted'));
        // ... or by a job pending since before it came in.
        const settledAfterCommand = seq(...delegated('dev'), runStarted(), reply(), ext('timer.fired', DEBOUNCE), command(), runFinished('success'), ext('verify.passed', { runId: 'r1', job: 'dev' }));
        // The examples must start the run they are about: one with no rule to relay it would hold for nothing.
        for (const example of [relayed, resumed, commented]) expect(launches0(example).filter((e) => readsFeedback(e, wf))).not.toEqual([]);
        holds(feedbackRunSandboxed, [debounced, settled, pending(runFinished('failure')), relayed, settledAfterCommand, resumed, commented]);
      },
      TIMEOUT,
    );

    /** The memory in writing sleeps (ORC-193): whatever came before, a merge starts no run, `learn` least of all. */
    it(
      'a merge starts no run (ORC-193)',
      () => {
        holds((s) => {
          for (const step of decided(run(s))) if (step.event.type === 'pr.merged') expect(step.decision.effects.filter((e) => e.kind === 'start_run')).toEqual([]);
        });
      },
      TIMEOUT,
    );

    it.todo('I12 — sensitive paths and taint from the workflow and the ingestion, frozen tests included (ORC-160, ORC-131)');
  });

  describe('ORC-186 — authorization matrix, checked on the signed actor', () => {
    const isRefusal = (step: Decided) => step.decision.trace.some((t) => t.startsWith(AUTHZ_REFUSED));
    // A human's move to Done is a merge decision (ORC-148): refused, the ticket also goes back to Human Review, the
    // reviewed commit kept (no work: Linear shows it in Done, nothing merged); unchecked (no roles), it never merges.
    const isDone = (step: Decided) => step.event.type === 'status.changed' && (step.event.payload as { to?: string | null }).to === 'done';
    const backToReview = (e: Decided['decision']['effects'][number]) => e.kind === 'move' && e.to === 'human_review' && e.keepReviewSha === true;
    // A delegated ticket in Human Review, its PR open and its reviewed commit recorded, then two humans move it to Done.
    const doneBy = (actor: string, roles: Role[]): Entry => {
      n += 1;
      const event = { id: `ex-${n}`, type: 'status.changed', at: 1_000 * n, projectId: PROJECT, ticketId: TICKET, ...TRUSTED, actor, roles, payload: { from: 'human_review', to: 'done' } };
      return { kind: 'external', event: event as FactoryEvent };
    };
    const reviewedDone = seq(
      ...delegated('dev'),
      ext('pr.opened', pr),
      sh({ type: 'status.recorded', to: 'human_review', reviewSha: 'abc123' }),
      doneBy('u-dev', ['team_member', 'repo_writer']),
      doneBy('u-lead', ['team_member', 'repo_writer', 'repo_merger']),
    );

    it(
      'a refused human event changes no work: no run, no timer, no feedback, no unblock, only its answer, once, to a signed actor or in a session',
      () => {
        holds((s) => {
          for (const step of decided(run(s))) {
            if (!isRefusal(step)) continue;
            expect(step.decision.events, 'refused event recorded a change').toEqual([]);
            expect(step.decision.timers, 'refused event armed a timer').toEqual([]);
            expect(step.launches, 'refused event launched a run').toEqual([]);
            const answered = !!step.event.actor || !!(step.event.payload as { linearSessionId?: string }).linearSessionId;
            const answers = step.decision.effects.filter((e) => !(isDone(step) && backToReview(e)));
            expect(answers, 'refusal not answered once').toHaveLength(answered ? 1 : 0);
            for (const e of answers) expect(['activity', 'comment']).toContain(e.kind);
            // But `/refreeze` (ORC-131) and the spec gate's commands (ORC-212), refused without roles too: a freeze or a gate never opens by default.
            if (!closedByDefault(step.event)) expect(step.event.roles, 'refused an event whose roles were not resolved').toBeDefined();
            // The orchestrator resolves roles only where `mayCheck` says the matrix may be checked.
            expect(mayCheck(step.event, wf), `${step.event.type} refused where the orchestrator resolves no roles`).toBe(true);
          }
        }, [reviewedDone]);
      },
      TIMEOUT,
    );

    it(
      'an allowed human event is decided as if the matrix did not exist: the check only ever takes away',
      () => {
        holds((s) => {
          for (const step of decided(run(s))) {
            if (step.event.roles === undefined || isRefusal(step)) continue;
            const unchecked = decide(step.before, { ...step.event, roles: undefined } as FactoryEvent, wf);
            // A merge needs a checked actor: an unchecked Done never merges, the one decision the check adds to.
            if (isDone(step)) {
              expect(unchecked.effects.some((e) => e.kind === 'merge'), 'an unchecked Done merged').toBe(false);
              continue;
            }
            // So does a /refreeze (ORC-131): unchecked, it never regels; nor does a spec gate's command approve, change or reject (ORC-212).
            if (closedByDefault(step.event)) {
              expect(unchecked.events, `an unchecked ${(step.event.payload as { name: string }).name} changed the ticket`).toEqual([]);
              continue;
            }
            // Only a checked delegation names the run's initiator: the one event an unchecked decision leaves out.
            const initiator = (e: InternalEvent) => e.type === 'ticket.patched' && 'initiatorId' in e.patch;
            expect({ ...step.decision, events: step.decision.events.filter((e) => !initiator(e)), trace: [] }).toEqual({ ...unchecked, trace: [] });
          }
        }, [reviewedDone]);
      },
      TIMEOUT,
    );

    it(
      'without a signed actor, nothing that would start, relaunch or feed a run goes through',
      () => {
        holds((s) => {
          for (const step of decided(run(s))) {
            if (step.event.roles === undefined || step.event.actor) continue;
            const unchecked = decide(step.before, { ...step.event, roles: undefined } as FactoryEvent, wf);
            const acts =
              unchecked.effects.some((e) => e.kind === 'start_run') ||
              unchecked.timers.length > 0 ||
              unchecked.events.some((e) => e.type === 'feedback.appended' || e.type === 'ticket.unblocked');
            if (acts) expect(isRefusal(step), `${step.event.type} went through without a signed actor`).toBe(true);
          }
        });
      },
      TIMEOUT,
    );
  });

  describe('ORC-363 — a ticket waiting on its « blocked by » tickets starts no dev work until they are done', () => {
    const waitThenReply = seq(
      ...delegated('dev'),
      runStarted('intake'),
      ext('run.finished', {
        runId: 'r1', job: 'intake', outcome: 'success', costUsd: 0.1, turns: 3, lastText: 'lu', attempt: 'succeeded', blockedBy: [{ identifier: 'REL-2', stateName: 'In Progress' }],
        output: { status: 'done', summary: 's', tests_added: [], why: '', assumptions: [], risks: [], untested: [], review_hints: [], intake: { size: 'm', risk: 'low', complete: true, missing: [], screen: false } },
      }),
      reply(),
      ext('blockers.done', { blockers: ['REL-2'] }),
    );
    it(
      'while it waits, only blockers.done starts a dev-queue job, nothing arms one for later; the wait is never a block',
      () => {
        holds((s) => {
          for (const step of decided(run(s))) {
            if (!step.before?.waitingOn) continue;
            expect(step.before.blocked).toBe(false);
            if (step.event.type === 'blockers.done') continue;
            const dev = step.decision.effects.filter((e) => e.kind === 'start_run' && wf.jobs[e.job]?.queue === 'dev');
            expect(dev, `${step.event.type} started dev work on a waiting ticket`).toEqual([]);
            expect(step.decision.timers.filter((t) => t.kind === 'debounce'), `${step.event.type} armed a debounced run on a waiting ticket`).toEqual([]);
          }
        }, [waitThenReply]);
      },
      TIMEOUT,
    );
  });
});
