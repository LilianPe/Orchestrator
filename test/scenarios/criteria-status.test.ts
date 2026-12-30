import { describe, expect, it, vi } from 'vitest';
import { criteriaRun } from '../../src/checks/criteria-tests.js';
import type { CleanVerifyRequest } from '../../src/core/clean-verify.js';
import { approveSpec, assessment, chainHarness, delegate, drafted, RED_ASSERTION, REQUESTER, result, SPEC, tested, VALIDATOR, WORKTREE } from '../helpers/chain.js';
import { githubDelivery, githubIngest, pushBody, sha } from '../helpers/github-webhook.js';

/**
 * ORC-550: the PR says of each criterion of the approved spec whether `verify` ran a test of it and saw it pass, from the
 * freeze's mapping and the runner's report, and a later `verify` rewrites that block alone on the open PR.
 */
const FILE = 'src/export.test.ts';
const CRITERIA = ['Given 2 audits, then 3 lines.', 'Given no audit, then 1 line.'];
const spec = { ...SPEC, criteria: CRITERIA };
const tests = { output: { ...tested().output!, criteria_tests: [{ criterion: 1, tests: [{ file: FILE, name: 'exports' }] }, { criterion: 2, tests: [{ file: FILE, name: 'exports none' }] }] } };

function harness(hold: (head: string | undefined) => Promise<void> | undefined = () => undefined) {
  /** What the runner's report says of the next `verify`. */
  const report: Record<string, 'passed' | 'failed'> = { exports: 'passed' };
  const h: ReturnType<typeof chainHarness> = chainHarness({
    sandboxed: true,
    authz: { maintainers: [VALIDATOR] },
    cleanVerify: async (req: CleanVerifyRequest) => {
      await hold(req.head);
      const json = JSON.stringify({ testResults: [{ name: `/work/${FILE}`, assertionResults: Object.entries(report).map(([title, status]) => ({ title, status })) }] });
      return { ok: true, failures: [], sha: req.head ?? (await h.workspaces.head(req.worktree)) ?? 'head', tree: 'tree', commands: ['npm test'], criteria: criteriaRun(req.frozen?.criteriaTests ?? [], [json], [FILE]) };
    },
  });
  h.workspaces.steps.set(WORKTREE, { changed: [{ path: FILE, deleted: false }], head: { [FILE]: "it('exports', () => {});\nit('exports none', () => {});\n" } });
  h.tracker.addIssue({ identifier: 'REL-1', title: 'Export CSV', description: 'Export the audits to CSV from the list of audits.' });
  return { h, report };
}

/** The delegation to the open PR: intake, the spec, its approval, the tests step, then the build, which claims everything. */
async function opened(h: ReturnType<typeof chainHarness>): Promise<void> {
  h.checks.failNext(RED_ASSERTION);
  h.runner.enqueue(assessment(), drafted(spec), tests, { output: result('All criteria are verified.') });
  await delegate(h);
  await approveSpec(h);
}

const body = (h: ReturnType<typeof chainHarness>) => h.forge.opened[0]!.body;

describe('the state of each acceptance criterion on the PR (ORC-550)', () => {
  it('criteria 1, 2 and 4: the PR says what did not run, and a new verify on the open PR rewrites that block alone', async () => {
    const { h, report } = harness();
    await opened(h);
    expect(body(h)).toContain(`1. **Verified** by \`exports\` (\`${FILE}\`): ${CRITERIA[0]}\n2. **Not verified**, \`exports none\` (\`${FILE}\`) did not run: ${CRITERIA[1]}`);

    h.forge.opened[0]!.body = `A human's note.\n\n${body(h)}`;
    const before = body(h);
    report['exports none'] = 'passed';
    h.workspaces.heads.set(WORKTREE, 'def456');
    h.runner.enqueue({ output: result('Fixed.') });
    await h.send('session.prompted', { linearSessionId: 'ls-1', body: 'the empty list too', author: 'Lilian', ack: true, kind: 'instruction' }, 'REL-1', { actor: REQUESTER });
    await h.advance(180_000);
    expect(body(h)).toContain('All 2 acceptance criteria are verified: their tests passed on `def456`.');
    const outside = (s: string) => s.replace(/<!-- factory:criteria -->[\s\S]*<!-- \/factory:criteria -->/, '');
    expect(outside(body(h))).toBe(outside(before));
  });

  it('criterion 2: a test declared to fail verifies nothing, though its report reads passed', async () => {
    const { h } = harness();
    h.workspaces.steps.set(WORKTREE, { changed: [{ path: FILE, deleted: false }], head: { [FILE]: "it.fails('exports', () => {});\nit('exports none', () => {});\n" } });
    await opened(h);
    expect(body(h)).toContain(`1. **Not verified**, no test is recorded for it: ${CRITERIA[0]}`);
  });

  it("criterion 4: the verify of a human's push rewrites the list too", async () => {
    const { h, report } = harness();
    await opened(h);
    await h.orch.drained();
    report['exports'] = 'failed';
    const pushed = sha('c');
    const { raw, headers } = githubDelivery('push', pushBody({ login: 'lilian', type: 'User' }, pushed));
    await githubIngest(h.store, (e) => h.orch.accept(e), h.forge, () => h.clock.now())(raw, headers);
    await h.orch.drained();
    expect(body(h)).toContain(`on \`${pushed.slice(0, 12)}\``);
    expect(body(h)).toContain(`1. **Not verified**, \`exports\` (\`${FILE}\`) failed: ${CRITERIA[0]}`);
  });

  it("a maintainer's /refreeze keeps each criterion's tests", async () => {
    const { h } = harness();
    await opened(h);
    const before = (await h.ticket()).frozenTests!.criteriaTests;
    expect(before).toHaveLength(2);
    await h.send('command', { name: '/refreeze', body: '', linearSessionId: 'as-r', author: 'Lilian' }, 'REL-1', { actor: VALIDATOR });
    expect(h.tracker.activities('as-r')).toEqual([{ type: 'response', body: expect.stringMatching(/^Refrozen/) }]);
    expect((await h.ticket()).frozenTests!.criteriaTests).toEqual(before);
  });

  it('a check of a push overtaken by another writes nothing on the PR', async () => {
    let release!: () => void;
    const held = new Promise<void>((resolve) => (release = resolve));
    const [first, second] = [sha('c'), sha('d')];
    const { h } = harness((head) => (head === first ? held : undefined));
    await opened(h);
    await h.orch.drained();
    const written = vi.spyOn(h.forge, 'replacePrBlock');
    const push = async (after: string) => {
      const { raw, headers } = githubDelivery('push', pushBody({ login: 'lilian', type: 'User' }, after));
      await githubIngest(h.store, (e) => h.orch.accept(e), h.forge, () => h.clock.now())(raw, headers);
    };
    await push(first);
    // With Postgres a delivery is handled after its request: the second check must be done before the first ends.
    await vi.waitFor(async () => expect((await h.ticket()).verifyingRunId).toContain(first), { timeout: 30_000 });
    await push(second);
    await vi.waitFor(() => expect(written).toHaveBeenCalled(), { timeout: 30_000 });
    release();
    await h.orch.drained();
    expect(written.mock.calls.map((c) => c[3])).toEqual([expect.stringContaining(second.slice(0, 12))]);
  });
});
