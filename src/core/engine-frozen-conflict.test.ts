import { describe, expect, it } from 'vitest';
import type { FrozenTests } from '../checks/freeze.js';
import { fantome, FANTOME_APPROVER } from '../presets/fantome.js';
import { defaultWorkflow, presetWorkflow } from '../presets/workflow.js';
import type { AgentOutput } from './agent-output.js';
import { decide } from './engine.js';
import { newTicketState, SCHEMA_VERSION, type EventPayloads, type EventType, type FactoryEvent, type TicketState } from './types.js';
import type { Workflow } from './workflow.js';

/**
 * ORC-499: a frozen test `build` cannot pass goes back to `tests`, the one step that writes tests, on the preset's
 * `frozen_conflict` counter. `tests` corrects it or refuses; a correction is frozen only by a maintainer's `/refreeze` (I3),
 * but at the Rapide level, where nobody answers, the preset approves it itself, as it approves its spec.
 */
const workflow = defaultWorkflow();
const ghost = presetWorkflow(fantome);

const FROZEN: FrozenTests = { sha: 'sha-1', files: { 'src/core/orchestrator.test.ts': 'f1', 'vitest.config.ts': 'f2' } };
/** The red check's read after `tests` corrected the frozen test: its new print, and a new test. */
const CORRECTED: FrozenTests = { sha: 'sha-2', files: { 'src/core/orchestrator.test.ts': 'f9', 'src/new.test.ts': 'f3' } };

/** ORC-302's case, as `build` reports it. */
const REPORT = {
  tests: ['src/core/orchestrator.test.ts'],
  why: '`FakeTracker.getIssue` never records its calls, so the frozen « read once » count is always 0.',
  criterion: 'Criterion 3: an abandoned run reads the ticket once.',
  fix: 'Count the reads by wrapping `getIssue` in the test.',
};

const base = { status: 'done' as const, summary: 's', tests_added: [], why: '', assumptions: [], risks: [], untested: [], review_hints: [] };
const conflict = (report = REPORT): AgentOutput => ({ ...base, status: 'blocked', question: 'Can a maintainer refreeze the tests?', reason: 'frozen_conflict', frozen_conflict: report });
const verdict = (v: 'corrected' | 'refused', why: string): AgentOutput => ({ ...base, frozen_verdict: { verdict: v, why } });

function ev<T extends EventType>(type: T, payload: EventPayloads[T]): FactoryEvent {
  return { id: `e-${type}`, type, at: 1000, projectId: 'p', ticketId: 'REL-1', schemaVersion: SCHEMA_VERSION, taint: 'trusted', payload } as FactoryEvent;
}
function ticket(patch: Partial<TicketState> = {}): TicketState {
  return { ...newTicketState('p', 'REL-1', 'Titre', 'dev', 0), delegated: true, linearSessionId: 's-dev', frozenTests: FROZEN, ...patch };
}
const finished = (job: string, output: AgentOutput | undefined, attempt: EventPayloads['run.finished']['attempt'] = 'succeeded') =>
  ev('run.finished', { runId: 'r1', job, outcome: 'success', costUsd: 0, turns: 1, lastText: '', attempt, ...(output ? { output } : {}) });
const patched = (out: ReturnType<typeof decide>, key: keyof TicketState) =>
  out.events.flatMap((e) => (e.type === 'ticket.patched' && key in e.patch ? [(e.patch as Partial<TicketState>)[key]] : []));
const starts = (out: ReturnType<typeof decide>) => out.effects.filter((e) => e.kind === 'start_run');
const blocks = (out: ReturnType<typeof decide>) => out.events.filter((e) => e.type === 'ticket.blocked');

/** `build` reported the conflict and `tests` took it: the return under way. */
const returned = (patch: Partial<TicketState> = {}) => ticket({ activeRunId: 'r1', frozenConflict: { returns: 1, refusals: 0, report: 'the report' }, ...patch });

describe('decide — a frozen test build cannot pass (ORC-499)', () => {
  it('the preset bounds the returns to tests: 1 by default, the fantome too', () => {
    expect(workflow.limits.frozenConflicts).toBe(1);
    expect(ghost.limits.frozenConflicts).toBe(1);
  });

  it('build reporting a frozen test conflict starts tests with the report, and blocks nothing', () => {
    const out = decide(ticket({ activeRunId: 'r1' }), finished('dev', conflict(), 'needs_input'), workflow);
    expect(blocks(out)).toEqual([]);
    const [start] = starts(out);
    expect(start).toMatchObject({ kind: 'start_run', job: 'tests', input: 'frozen_conflict' });
    const text = (start as { inputText: string }).inputText;
    for (const part of [...REPORT.tests, REPORT.why, REPORT.criterion, REPORT.fix]) expect(text).toContain(part);
    expect(patched(out, 'frozenConflict')).toEqual([{ returns: 1, refusals: 0, report: text }]);
  });

  it('the fantome takes the same way back, with no question', () => {
    const out = decide(ticket({ activeRunId: 'r1' }), finished('dev', conflict(), 'needs_input'), ghost);
    expect(blocks(out)).toEqual([]);
    expect(starts(out)).toEqual([expect.objectContaining({ job: 'tests', input: 'frozen_conflict' })]);
  });

  it('the counter spent, the conflict blocks the ticket on a human with the question build asked', () => {
    const out = decide(ticket({ activeRunId: 'r1', frozenConflict: { returns: 1, refusals: 0 } }), finished('dev', conflict(), 'needs_input'), workflow);
    expect(starts(out)).toEqual([]);
    expect(blocks(out)).toEqual([expect.objectContaining({ kind: 'question', job: 'dev' })]);
    expect(out.effects).toContainEqual({ kind: 'block_comment', block: expect.objectContaining({ question: 'Can a maintainer refreeze the tests?' }) });
  });

  it('a plain question of build still blocks: only a frozen test conflict goes back to tests', () => {
    const asked: AgentOutput = { ...base, status: 'blocked', question: 'Which format?' };
    const out = decide(ticket({ activeRunId: 'r1' }), finished('dev', asked, 'needs_input'), workflow);
    expect(starts(out)).toEqual([]);
    expect(blocks(out)).toEqual([expect.objectContaining({ kind: 'question' })]);
  });

  it('tests refusing (the test holds against the spec) resumes build with the refusal, no human', () => {
    const why = 'The test is right: criterion 5 copies only filter.lfs.*, the code must change.';
    const out = decide(returned(), finished('tests', verdict('refused', why)), workflow);
    expect(blocks(out)).toEqual([]);
    expect(starts(out)).toEqual([expect.objectContaining({ job: 'dev', input: 'frozen_verdict', inputText: expect.stringContaining(why), resume: true })]);
    expect(patched(out, 'frozenConflict')).toEqual([{ returns: 1, refusals: 1 }]);
    // No red check: a refusal commits nothing.
    expect(out.effects.some((e) => e.kind === 'run_verify')).toBe(false);
  });

  it('a second refusal blocks on a human, whatever the counter left', () => {
    const roomy = { ...workflow, limits: { ...workflow.limits, frozenConflicts: 3 } };
    const out = decide(returned({ frozenConflict: { returns: 2, refusals: 1, report: 'the report' } }), finished('tests', verdict('refused', 'Still right.')), roomy);
    expect(starts(out)).toEqual([]);
    expect(blocks(out)).toEqual([expect.objectContaining({ kind: 'question', job: 'dev' })]);
  });

  it('tests correcting the test goes through the red check, its judgement kept for the freeze', () => {
    const out = decide(returned(), finished('tests', verdict('corrected', 'The fake never records getIssue: the test counts with a wrapper.')), workflow);
    expect(out.effects).toContainEqual({ kind: 'run_verify', runId: 'r1', job: 'tests', output: expect.anything() });
    expect(patched(out, 'frozenConflict')).toEqual([{ returns: 1, refusals: 0, report: 'the report', judgement: 'The fake never records getIssue: the test counts with a wrapper.' }]);
  });

  describe('the correction checked red, on factory/default: the freeze waits for a maintainer (I3)', () => {
    const judged = () => returned({ activeRunId: undefined, verifyingRunId: 'r1', frozenConflict: { returns: 1, refusals: 0, report: 'the report', judgement: 'The fake never records getIssue.' } });

    it('the frozen print stays, the new test is added, and the ticket blocks on /refreeze with the judgement and the files', () => {
      const out = decide(judged(), ev('verify.passed', { runId: 'r1', job: 'tests', red: 'assertion', frozen: CORRECTED, frozenTouched: ['src/core/orchestrator.test.ts'] }), workflow);
      expect(patched(out, 'frozenTests')).toEqual([{ sha: 'sha-1', files: { 'src/new.test.ts': 'f3', 'src/core/orchestrator.test.ts': 'f1', 'vitest.config.ts': 'f2' } }]);
      expect(starts(out)).toEqual([]);
      expect(blocks(out)).toEqual([expect.objectContaining({ kind: 'question', job: 'dev' })]);
      const comment = out.effects.find((e) => e.kind === 'block_comment') as { block: { question: string; reason: string } };
      expect(comment.block.question).toContain('/refreeze');
      expect(comment.block.question).toContain('src/core/orchestrator.test.ts');
      expect(comment.block.question).toContain('sha-2');
      expect(comment.block.reason).toContain('The fake never records getIssue.');
      expect(patched(out, 'frozenConflict')).toEqual([{ returns: 1, refusals: 0 }]);
    });

    it('a red measured as not verified decides the same: the correction runs on code already written', () => {
      const failed = ev('verify.failed', { runId: 'r1', job: 'tests', failures: [], red: 'passing', frozen: CORRECTED, frozenTouched: ['src/core/orchestrator.test.ts'] });
      const out = decide(judged(), failed, workflow);
      expect(blocks(out)).toEqual([expect.objectContaining({ kind: 'question', job: 'dev' })]);
      expect(starts(out)).toEqual([]);
    });

    it('in blocking mode too: the correction runs on code already written, its red is measured, never sent back to tests', () => {
      const blocking = { ...workflow, jobs: { ...workflow.jobs, tests: { ...workflow.jobs['tests']!, red: { ...workflow.jobs['tests']!.red!, mode: 'blocking' as const } } } };
      const failed = ev('verify.failed', { runId: 'r1', job: 'tests', failures: [], red: 'passing', frozen: CORRECTED, frozenTouched: ['src/core/orchestrator.test.ts'] });
      const out = decide(judged(), failed, blocking);
      expect(starts(out)).toEqual([]);
      expect(blocks(out)).toEqual([expect.objectContaining({ kind: 'question', job: 'dev' })]);
    });

    it('a frozen test deleted, or a frozen harness changed, waits for /refreeze as well: the red check names them', () => {
      const read: FrozenTests = { sha: 'sha-2', files: { 'src/new.test.ts': 'f3', 'vitest.config.ts': 'f8' } };
      const passed = ev('verify.passed', { runId: 'r1', job: 'tests', red: 'assertion', frozen: read, frozenTouched: ['src/core/orchestrator.test.ts', 'vitest.config.ts'] });
      const out = decide(judged(), passed, workflow);
      // The new test alone comes in: the deleted file and the harness keep their prints.
      expect(patched(out, 'frozenTests')).toEqual([{ sha: 'sha-1', files: { 'src/new.test.ts': 'f3', 'src/core/orchestrator.test.ts': 'f1', 'vitest.config.ts': 'f2' } }]);
      const comment = out.effects.find((e) => e.kind === 'block_comment') as { block: { question: string } };
      expect(comment.block.question).toContain('`vitest.config.ts`');
      expect(comment.block.question).toContain('`src/core/orchestrator.test.ts`');
      // /refreeze takes every frozen file as the branch head has them, build's earlier changes included: the maintainer is told.
      expect(comment.block.question).toContain('takes them all as the branch head has them');
    });

    it('a correction that touched no frozen file needs no /refreeze: build resumes its session with the verdict', () => {
      const added: FrozenTests = { sha: 'sha-2', files: { 'src/new.test.ts': 'f3' } };
      const out = decide(judged(), ev('verify.passed', { runId: 'r1', job: 'tests', red: 'assertion', frozen: added, frozenTouched: [] }), workflow);
      expect(blocks(out)).toEqual([]);
      expect(starts(out)).toEqual([expect.objectContaining({ job: 'dev', input: 'frozen_verdict', resume: true, inputText: expect.stringContaining('The fake never records getIssue.') })]);
    });
  });

  it('on the fantome, the preset refreezes the correction itself, as it approves its spec, and build resumes', () => {
    const judged = returned({ activeRunId: undefined, verifyingRunId: 'r1', frozenConflict: { returns: 1, refusals: 0, report: 'the report', judgement: 'j' } });
    const out = decide(judged, ev('verify.passed', { runId: 'r1', job: 'tests', red: 'assertion', frozen: CORRECTED, frozenTouched: ['src/core/orchestrator.test.ts'] }), ghost);
    // The freeze keeps its commit: `factory/tests-gelés` goes on reading every change since the first freeze.
    expect(patched(out, 'frozenTests')).toEqual([{ sha: 'sha-1', files: { 'src/core/orchestrator.test.ts': 'f9', 'src/new.test.ts': 'f3', 'vitest.config.ts': 'f2' }, refrozenBy: FANTOME_APPROVER }]);
    expect(blocks(out)).toEqual([]);
    expect(starts(out)).toEqual([expect.objectContaining({ job: 'dev', input: 'frozen_verdict', resume: true })]);
    expect(patched(out, 'frozenConflict')).toEqual([{ returns: 1, refusals: 0 }]);
  });

  it('on the fantome, a frozen test the correction deleted leaves the freeze with it', () => {
    const judged = returned({ activeRunId: undefined, verifyingRunId: 'r1', frozenConflict: { returns: 1, refusals: 0, report: 'the report', judgement: 'j' } });
    const read: FrozenTests = { sha: 'sha-2', files: { 'src/new.test.ts': 'f3' } };
    const out = decide(judged, ev('verify.passed', { runId: 'r1', job: 'tests', red: 'assertion', frozen: read, frozenTouched: ['src/core/orchestrator.test.ts'] }), ghost);
    expect(patched(out, 'frozenTests')).toEqual([{ sha: 'sha-1', files: { 'src/new.test.ts': 'f3', 'vitest.config.ts': 'f2' }, refrozenBy: FANTOME_APPROVER }]);
  });

  it('on the fantome, what build changed before its report is not refrozen with the correction: a frozen harness, a harness it added', () => {
    const judged = returned({ activeRunId: undefined, verifyingRunId: 'r1', frozenConflict: { returns: 1, refusals: 0, report: 'the report', judgement: 'j' } });
    // The red check reads every harness file at the head: build's change to `vitest.config.ts` and its new setup file among them.
    const read: FrozenTests = { sha: 'sha-2', files: { 'src/core/orchestrator.test.ts': 'f9', 'vitest.config.ts': 'f8', 'vitest.setup.ts': 'f7' } };
    const out = decide(judged, ev('verify.passed', { runId: 'r1', job: 'tests', red: 'assertion', frozen: read, frozenTouched: ['src/core/orchestrator.test.ts'] }), ghost);
    expect(patched(out, 'frozenTests')).toEqual([{ sha: 'sha-1', files: { 'src/core/orchestrator.test.ts': 'f9', 'vitest.config.ts': 'f2' }, refrozenBy: FANTOME_APPROVER }]);
  });

  it('tests ending without a verdict is not told to build as a correction', () => {
    const silent = returned({ activeRunId: undefined, verifyingRunId: 'r1', frozenConflict: { returns: 1, refusals: 0, report: 'the report' } });
    const out = decide(silent, ev('verify.passed', { runId: 'r1', job: 'tests', red: 'assertion', frozen: { sha: 'sha-2', files: {} }, frozenTouched: [] }), workflow);
    const [start] = starts(out) as { inputText: string }[];
    expect(start!.inputText).toContain('gave no verdict');
    expect(start!.inputText).not.toContain('corrected the tests');
  });

  it('a ticket blocked while the red check of a correction ran keeps its block: build waits for its lift, no second block', () => {
    const stopped = returned({ activeRunId: undefined, verifyingRunId: 'r1', blocked: true, blockKind: 'stuck', blockReason: 'Stopped by a human.', frozenConflict: { returns: 1, refusals: 0, report: 'the report', judgement: 'j' } });
    const added: FrozenTests = { sha: 'sha-2', files: { 'src/new.test.ts': 'f3' } };
    const clean = decide(stopped, ev('verify.passed', { runId: 'r1', job: 'tests', red: 'assertion', frozen: added, frozenTouched: [] }), workflow);
    expect(starts(clean)).toEqual([]);
    expect(patched(clean, 'nextJob')).toEqual(['dev']);
    const touched = decide(stopped, ev('verify.passed', { runId: 'r1', job: 'tests', red: 'assertion', frozen: CORRECTED, frozenTouched: ['src/core/orchestrator.test.ts'] }), workflow);
    expect(blocks(touched)).toEqual([]);
    expect(starts(touched)).toEqual([]);
    // build is handed to the block's lift there too; factory/tests-gelés then names the touched frozen file on its verify.
    expect(patched(touched, 'nextJob')).toEqual(['dev']);
  });

  it('a red check read for a correction whose return was dropped meanwhile freezes the new tests alone, never a harness', () => {
    // The red check of a correction reads every harness at the head; a human relaunch dropped the return before its verdict.
    const dropped = returned({ activeRunId: undefined, verifyingRunId: 'r1', frozenConflict: null });
    const read: FrozenTests = { sha: 'sha-2', files: { 'src/new.test.ts': 'f3', 'vitest.setup.ts': 'f7' } };
    const out = decide(dropped, ev('verify.passed', { runId: 'r1', job: 'tests', red: 'assertion', frozen: read, frozenTouched: [] }), workflow);
    expect(patched(out, 'frozenTests')).toEqual([{ sha: 'sha-1', files: { 'src/new.test.ts': 'f3', 'src/core/orchestrator.test.ts': 'f1', 'vitest.config.ts': 'f2' } }]);
  });

  it('a red check row with no frozenTouched, an older one, is replayed as it was decided: its read is frozen as given', () => {
    const read: FrozenTests = { sha: 'sha-2', files: { 'src/new.test.ts': 'f3', 'vitest.setup.ts': 'f7' } };
    const out = decide(returned({ activeRunId: undefined, verifyingRunId: 'r1', frozenConflict: null }), ev('verify.passed', { runId: 'r1', job: 'tests', red: 'assertion', frozen: read }), workflow);
    expect(patched(out, 'frozenTests')).toEqual([{ sha: 'sha-1', files: { 'src/new.test.ts': 'f3', 'vitest.setup.ts': 'f7', 'src/core/orchestrator.test.ts': 'f1', 'vitest.config.ts': 'f2' } }]);
  });

  it('a new delegation starts the ticket afresh: a return left under way by a stopped run is dropped, its count with it', () => {
    const stopped = ticket({ delegated: false, frozenConflict: { returns: 1, refusals: 0, report: 'a return under way' } });
    const out = decide(stopped, ev('ticket.delegated', { linearSessionId: 's-2' }), workflow);
    expect(patched(out, 'frozenConflict')).toEqual([null]);
  });

  it('a human relaunch gives the returns back, as it does the other bounds, and drops a return under way', () => {
    const blocked = ticket({ blocked: true, blockKind: 'question', blockedJob: 'dev', frozenConflict: { returns: 1, refusals: 1, report: 'a return under way' } });
    const reply = { ...ev('session.prompted', { linearSessionId: 's-dev', body: 'go on', author: 'Lilian' }), actor: 'u-lead', roles: ['team_member', 'repo_writer'] } as FactoryEvent;
    const out = decide(blocked, reply, workflow as Workflow);
    expect(patched(out, 'frozenConflict')).toEqual([null]);
  });
});
