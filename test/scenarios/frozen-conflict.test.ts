import { describe, expect, it } from 'vitest';
import { fingerprint, REFREEZE } from '../../src/checks/freeze.js';
import type { AgentOutput } from '../../src/core/agent-output.js';
import { FANTOME_APPROVER } from '../../src/presets/fantome.js';
import { assessment, chainHarness, delegate, drafted, result, tested, toBuild, VALIDATOR, WORKTREE } from '../helpers/chain.js';
import { createHarness, withTestCommand } from '../helpers/harness.js';

/**
 * ORC-499: a frozen test `build` cannot pass goes back to `tests`, the step that writes the tests, instead of waiting on a human for
 * good. The two cases of the `golden-orc-3` replay (30/11) that blocked on it: ORC-302 and ORC-341.
 */
type Harness = ReturnType<typeof createHarness>;

const conflict = (report: NonNullable<AgentOutput['frozen_conflict']>): AgentOutput => ({ ...result('s'), status: 'blocked', reason: 'frozen_conflict', frozen_conflict: report, question: 'Can a maintainer refreeze the tests?' });
const verdict = (v: 'corrected' | 'refused', why: string): AgentOutput => ({ ...result('s'), frozen_verdict: { verdict: v, why } });
const done: AgentOutput = result('Built.');

/**
 * ORC-302: the frozen tests count `getIssue` calls through `tracker.calls`, but `FakeTracker.getIssue` never records them: the count
 * is always 0, whatever the code does.
 */
const ORC_302 = {
  test: 'src/core/orchestrator.test.ts',
  frozen: "it('reads the ticket once', () => expect(tracker.calls.filter((c) => c.method === 'getIssue')).toHaveLength(1));\n",
  corrected: "it('reads the ticket once', () => expect(reads).toBe(1));\n",
  report: {
    tests: ['src/core/orchestrator.test.ts'],
    why: '`FakeTracker.getIssue` never records its calls in `tracker.calls`: the frozen « read once » count is always 0.',
    criterion: 'Criterion 3: an abandoned run reads the ticket once.',
    fix: 'Count the reads by wrapping `getIssue` in the test.',
  },
};

/**
 * ORC-341: a property allows any `filter.<name>.*` where criterion 5 allows `filter.lfs.*` only, and another returns the value of
 * `expect(...)`, which fast-check reads as a failed property.
 */
const ORC_341 = {
  test: 'src/adapters/workspace/orc-341.property-1.test.ts',
  frozen: "const FILTER = /^filter\\.[^.]+\\.(clean|smudge|process|required)$/i;\nit('copies only filter.lfs.*', () => {});\n",
  corrected: "const FILTER = /^filter\\.lfs\\.(clean|smudge|process|required)$/i;\nit('copies only filter.lfs.*', () => {});\n",
  report: {
    tests: ['src/adapters/workspace/orc-341.property-1.test.ts'],
    why: 'Its oracle allows any `filter.<name>.*`; counterexample `[["filter.other.clean",""]]`.',
    criterion: 'Criterion 5: only `filter.lfs.*` is copied.',
    fix: 'Use `FILTER = /^filter\\.lfs\\.(clean|smudge|process|required)$/i` in the test.',
  },
};

/** The tests step's mapping (ORC-502): the spec's criterion checked by the case's test. */
const TESTED_302 = tested(1, { file: ORC_302.test, name: 'reads the ticket once' });
const TESTED_341 = tested(1, { file: ORC_341.test, name: 'copies only filter.lfs.*' });

/** The step's diff shows `test` with `content` at the head: what the red check reads and freezes. */
const branchHolds = (h: Harness, test: string, content: string) => h.workspaces.steps.set(WORKTREE, { changed: [{ path: test, deleted: false }], head: { [test]: content } });

/** The held `tests` run the conflict started: the branch now holds its correction, then it ends. */
async function testsCorrect(h: Harness, test: string, content: string): Promise<void> {
  const run = h.runner.requests.filter((r) => r.prompt.startsWith('/factory:tests')).at(-1)!;
  branchHolds(h, test, content);
  h.runner.release(run.runId);
  await h.orch.drained();
}

describe('a frozen test build cannot pass (ORC-499)', () => {
  it('ORC-302 on factory/default: build reports it, tests corrects it, and the freeze waits for a maintainer’s /refreeze (I3)', async () => {
    const h = chainHarness({ authz: { maintainers: [VALIDATOR] } });
    h.tracker.addIssue({ identifier: 'REL-1', title: 'Abandon a run', description: 'An abandoned run reads its ticket once.' });
    branchHolds(h, ORC_302.test, ORC_302.frozen);
    h.runner.enqueue(assessment(), drafted());
    await delegate(h);
    await toBuild(h, { tests: TESTED_302, build: [{ output: conflict(ORC_302.report) }, { output: verdict('corrected', 'The fake never records getIssue: the test counts with a wrapper.'), hold: true }] });

    // Not blocked on a question: tests got the report.
    const testsRuns = h.runner.requests.filter((r) => r.prompt.startsWith('/factory:tests'));
    expect(testsRuns).toHaveLength(2);
    expect(testsRuns[1]!.prompt).toContain('## Frozen test conflict reported by build');
    expect(testsRuns[1]!.prompt).toContain(ORC_302.report.why);
    expect((await h.ticket()).blocked).toBe(false);

    await testsCorrect(h, ORC_302.test, ORC_302.corrected);
    const t = await h.ticket();
    // The frozen print stays until a maintainer approves the change: the ticket waits for /refreeze, the files and the judgement given.
    expect(t.frozenTests!.files[ORC_302.test]).toBe(fingerprint(ORC_302.test, ORC_302.frozen));
    expect(t).toMatchObject({ blocked: true, blockKind: 'question', blockedJob: 'dev' });
    const comment = h.tracker.comments('REL-1').at(-1)!;
    expect(comment).toContain(REFREEZE);
    expect(comment).toContain(ORC_302.test);
    expect(comment).toContain('The fake never records getIssue');

    // The maintainer refreezes, then a reply resumes build on the new frozen tests.
    await h.send('command', { name: REFREEZE, body: '', linearSessionId: 'as-r', author: 'Lilian' }, 'REL-1', { actor: VALIDATOR });
    expect((await h.ticket()).frozenTests!.files[ORC_302.test]).toBe(fingerprint(ORC_302.test, ORC_302.corrected));
    h.runner.enqueue({ output: done });
    await h.send('session.prompted', { linearSessionId: 'ls-1', body: 'refrozen, go on', author: 'Lilian' }, 'REL-1', { actor: VALIDATOR });
    expect(h.runner.requests.filter((r) => r.prompt.startsWith('/factory:build'))).toHaveLength(2);
    expect((await h.ticket()).blocked).toBe(false);
  });

  it('ORC-341 on factory/default: tests refuses (the property is right), and build resumes with the refusal, no human', async () => {
    const h = chainHarness();
    h.tracker.addIssue({ identifier: 'REL-1', title: 'Copy the LFS config', description: 'Copy only filter.lfs.* to the clone.' });
    branchHolds(h, ORC_341.test, ORC_341.corrected);
    h.runner.enqueue(assessment(), drafted());
    await delegate(h);
    const refusal = 'The property matches criterion 5: only filter.lfs.* is copied. The code copies filter.other.*: it must change.';
    await toBuild(h, { tests: TESTED_341, build: [{ output: conflict({ ...ORC_341.report, why: 'I think the oracle is too narrow.', fix: 'Allow any filter.' }) }, { output: verdict('refused', refusal) }, { output: done, hold: true }] });

    const builds = h.runner.requests.filter((r) => r.prompt.startsWith('/factory:build'));
    expect(builds).toHaveLength(2);
    expect(builds[1]!.prompt).toContain('## Frozen test conflict: verdict of the tests step');
    expect(builds[1]!.prompt).toContain(refusal);
    expect((await h.ticket()).blocked).toBe(false);
  });

  it('a second conflict, the counter spent, blocks on a human with build’s question, as before', async () => {
    const h = chainHarness();
    h.tracker.addIssue({ identifier: 'REL-1', title: 'Copy the LFS config', description: 'Copy only filter.lfs.* to the clone.' });
    branchHolds(h, ORC_341.test, ORC_341.corrected);
    h.runner.enqueue(assessment(), drafted());
    await delegate(h);
    await toBuild(h, { tests: TESTED_341, build: [{ output: conflict(ORC_341.report) }, { output: verdict('refused', 'The property holds.') }, { output: conflict(ORC_341.report) }] });

    expect(h.runner.requests.filter((r) => r.prompt.startsWith('/factory:tests'))).toHaveLength(2);
    expect(await h.ticket()).toMatchObject({ blocked: true, blockKind: 'question', blockedJob: 'dev' });
    expect(h.tracker.comments('REL-1').at(-1)).toContain('Can a maintainer refreeze the tests?');
  });

  it('ORC-341 replayed on factory/fantome: tests corrects the property and the preset refreezes it itself, with no question', async () => {
    const h = createHarness({ fantome: true, repoConfig: withTestCommand() });
    h.tracker.addIssue({ identifier: 'REL-1', title: 'Copy the LFS config', description: 'Copy only filter.lfs.* to the clone.' });
    h.workspaces.heads.set(WORKTREE, 'base-sha');
    branchHolds(h, ORC_341.test, ORC_341.frozen);
    h.checks.failNext('AssertionError: expected 1 to be 2');
    h.runner.enqueue(assessment(), drafted(), TESTED_341, { output: conflict(ORC_341.report) }, { output: verdict('corrected', 'Criterion 5 copies only filter.lfs.*.'), hold: true }, { output: done });
    await h.send('ticket.delegated', { linearSessionId: 'ls-1' });

    await testsCorrect(h, ORC_341.test, ORC_341.corrected);
    const t = await h.ticket();
    expect(t.frozenTests).toMatchObject({ refrozenBy: FANTOME_APPROVER, files: { [ORC_341.test]: fingerprint(ORC_341.test, ORC_341.corrected) } });
    expect(t.blocked).toBe(false);
    expect(h.runner.requests.map((r) => r.prompt.split('\n')[0])).toEqual(['/factory:intake', '/factory:spec-draft', '/factory:tests', '/factory:build', '/factory:tests', '/factory:build']);
  });
});
