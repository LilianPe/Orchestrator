import { describe, expect, it } from 'vitest';
import { FREEZE_CHECK } from '../../src/checks/freeze.js';
import type { CleanVerifier } from '../../src/core/clean-verify.js';
import type { EventPayloads } from '../../src/core/types.js';
import { exportJournal } from '../../src/runtime/replay.js';
import { assessment, CRITERION_TEST, drafted, SPEC, toBuild } from '../helpers/chain.js';
import { createHarness, withTestCommand } from '../helpers/harness.js';

/**
 * ORC-261: the « for any input » properties of the approved spec. The factory names each one's test file, the `tests` step
 * writes it, the red check wants it, and the freeze holds it with the generators it imports.
 */
const WORKTREE = '/tmp/factory-fake/p/REL-1';
const LEAD = 'user-lilian';
const MEMBER = 'user-armand';
const PROPERTY = { statement: 'Every exported row has as many cells as the header.', domain: 'any list of audits', target: 'toCsv' };
const ACCEPTANCE = "it('exports', () => expect(toCsv([])).toBe(''));\n";
const PROPERTY_TEST = "import fc from 'fast-check';\nimport { audits } from './arb/audits';\nit('rows', () => fc.assert(fc.property(audits, (a) => true)));\n";
const GENERATOR = "import fc from 'fast-check';\nexport const audits = fc.array(fc.record({ id: fc.nat() }));\n";
const AT_FREEZE = { 'src/export.test.ts': ACCEPTANCE, 'test/rel-1.property-1.test.ts': PROPERTY_TEST, 'test/arb/audits.ts': GENERATOR, 'src/export.ts': '' };

type Harness = ReturnType<typeof createHarness>;

/** A ticket whose spec, with `properties`, is approved; the tests step committed `changed`, the build held. */
async function approved(properties: (typeof PROPERTY)[], changed: string[], head: Record<string, string> = AT_FREEZE, over: Parameters<typeof createHarness>[0] = {}, prepare?: (h: Harness) => void): Promise<Harness> {
  const h = createHarness({ ...over, authz: { maintainers: [LEAD], validators: [MEMBER], githubLogins: { [LEAD]: 'lilian-gh', [MEMBER]: 'armand-gh' } }, repoConfig: over.repoConfig ?? withTestCommand(), fullChain: true });
  prepare?.(h);
  h.tracker.addIssue({ identifier: 'REL-1', title: 'Export CSV', description: 'Exporter les audits en CSV depuis la liste des audits.' });
  h.tracker.setTeamMembers('REL', [LEAD, MEMBER]);
  h.forge.setRepoPermission('lilian-gh', 'write');
  h.forge.setRepoPermission('armand-gh', 'write');
  h.workspaces.heads.set(WORKTREE, 'sha-freeze');
  h.workspaces.steps.set(WORKTREE, { changed: changed.map((path) => ({ path, deleted: false })), head });
  h.runner.enqueue(assessment(), drafted({ ...SPEC, properties }));
  await h.send('ticket.delegated', { linearSessionId: 'as-1' }, 'REL-1', { actor: LEAD });
  await toBuild(h, { build: [{ hold: true }], actor: MEMBER, linearSessionId: 'as-1' });
  return h;
}

const verdicts = async (h: Harness) =>
  (await exportJournal(h.store, 'p', 'REL-1')).entries.flatMap((e) => (e.event.type === 'verify.failed' || e.event.type === 'verify.passed' ? [e.event.payload as EventPayloads['verify.failed']] : []));

describe('the property tests of the approved spec (ORC-261)', () => {
  it('criterion 2: the tests step is told the file of each property, and its test and generators enter the freeze', async () => {
    const h = await approved([PROPERTY], ['src/export.test.ts', 'test/rel-1.property-1.test.ts', 'test/arb/audits.ts']);
    const tests = h.runner.requests.find((r) => r.prompt.startsWith('/factory:tests'))!;
    expect(tests.prompt).toContain('## Property tests');
    expect(tests.prompt).toContain('Property 1: `rel-1.property-1.test.ts` (TypeScript, JavaScript) or `test_rel_1_property_1.py` (Python)');
    expect(Object.keys((await h.ticket()).frozenTests!.files).sort()).toEqual(['src/export.test.ts', 'test/arb/audits.ts', 'test/rel-1.property-1.test.ts']);
  });

  it('a generator the property test imports, written before the ticket, is frozen with it', async () => {
    const h = await approved([PROPERTY], ['src/export.test.ts', 'test/rel-1.property-1.test.ts']);
    expect(Object.keys((await h.ticket()).frozenTests!.files)).toContain('test/arb/audits.ts');
  });

  it('a property test at the head the step did not commit, which the red check takes, is frozen too', async () => {
    const h = await approved([PROPERTY], ['src/export.test.ts']);
    expect(Object.keys((await h.ticket()).frozenTests!.files)).toContain('test/rel-1.property-1.test.ts');
  });

  it('criterion 3: a commit that narrows a frozen generator fails verify', async () => {
    const h = await approved([PROPERTY], ['src/export.test.ts', 'test/rel-1.property-1.test.ts']);
    h.workspaces.heads.set(WORKTREE, 'sha-dev');
    const head = { ...AT_FREEZE, 'test/arb/audits.ts': GENERATOR.replace('fc.nat()', 'fc.constant(0)') };
    h.workspaces.steps.set(`${WORKTREE}@sha-freeze`, { changed: [{ path: 'test/arb/audits.ts', deleted: false }], head });
    h.workspaces.steps.set(`${WORKTREE}@sha-dev`, { changed: [], head });
    h.runner.release(h.runner.requests.find((r) => r.prompt.startsWith('/factory:build'))!.runId);
    await h.orch.drained();
    expect((await verdicts(h)).flatMap((v) => v.failures?.map((f) => f.command) ?? [])).toContain(FREEZE_CHECK);
  });

  it('an approved property left without its test: the red check says so, measured like any red (the run goes on)', async () => {
    const { 'test/rel-1.property-1.test.ts': _, ...without } = AT_FREEZE;
    const h = await approved([PROPERTY], ['src/export.test.ts'], without);
    const red = (await verdicts(h)).find((v) => v.red !== undefined)!;
    expect(red.red).toBe('missing_property');
    expect(red.failures[0]!.output).toContain('rel-1.property-1.test.ts');
    expect(h.runner.requests.some((r) => r.prompt.startsWith('/factory:build'))).toBe(true);
  });

  it('criterion 4: verify runs the property tests again, and factory/verify says the runs and the seed it drew', async () => {
    const asked: (number | undefined)[] = [];
    const cleanVerify: CleanVerifier = async (req) => {
      asked.push(req.properties);
      const properties = req.properties ? { runs: 1000, seed: 1234567, files: ['test/rel-1.property-1.test.ts'], unsettled: [], notRun: [], found: false } : undefined;
      return { ok: true, failures: [], sha: 'sha-freeze', tree: 't', commands: ['npm test'], ...(properties ? { properties } : {}) };
    };
    const h = await approved([PROPERTY], ['src/export.test.ts', 'test/rel-1.property-1.test.ts'], AT_FREEZE, { sandboxed: true, cleanVerify });
    h.runner.release(h.runner.requests.find((r) => r.prompt.startsWith('/factory:build'))!.runId);
    await h.orch.drained();
    expect(asked.at(-1)).toBe(1);
    const check = h.forge.checkRuns.find((c) => c.name === 'factory/verify');
    expect(check?.summary).toContain('1000 runs, seed 1234567');
    expect(check?.summary).toContain('`test/rel-1.property-1.test.ts`');
  });

  it('ORC-500: the red check reruns the property test in its sandbox as verify will, and a timeout there is no red, the file put back', async () => {
    const reported = (argv: readonly string[], report: string, code: number) => {
      const id = /'@@factory-report-([\w-]+)@@'/.exec(argv.join(' '))?.[1];
      return { stdout: `out\n@@factory-report-${id}@@\n${report}\n@@factory-report-end-${id}@@\n`, stderr: '', code };
    };
    // The acceptance test fails as the red needs it (ORC-502), the property test as each run makes it.
    const acceptance = { name: `/work/${CRITERION_TEST.file}`, assertionResults: [{ title: CRITERION_TEST.name, fullName: CRITERION_TEST.name, status: 'failed', failureMessages: ['AssertionError: expected 1 to be 2'] }] };
    const failing = (message: string) => JSON.stringify({ testResults: [acceptance, { name: '/work/test/rel-1.property-1.test.ts', assertionResults: [{ title: 'rows', fullName: 'rows', status: 'failed', failureMessages: [message] }] }] });
    const script = (h: Harness) => {
      h.sandboxes.execResult = (argv) => {
        const line = argv.join(' ');
        if (line.includes("cat -- 'test/rel-1.property-1.test.ts'")) return { stdout: PROPERTY_TEST, stderr: '', code: 0 };
        if (line.includes('--testTimeout=120000')) return reported(argv, failing('Error: Test timed out in 120000ms.'), 1);
        if (line.includes('@@factory-report-')) return reported(argv, failing('AssertionError: expected 1 to be 2'), 1);
        return { stdout: '', stderr: '', code: 0 };
      };
    };
    const h = await approved([PROPERTY], ['src/export.test.ts', 'test/rel-1.property-1.test.ts'], AT_FREEZE, { sandboxed: true, repoConfig: withTestCommand('npx vitest run') }, script);
    const red = (await verdicts(h)).find((v) => v.red !== undefined)!;
    expect(red.red).toBe('error');
    expect(red.failures[0]!.output).toContain('ran out of time');
    // The last write to the property file puts back what the step left there.
    const writes = h.sandboxes.execs.map((e) => e.argv.at(-1)!).filter((c) => c.includes("mv -f -- 'test/rel-1.property-1.test.ts.factory-writing' 'test/rel-1.property-1.test.ts'"));
    expect(writes).toHaveLength(2);
    expect(Buffer.from(/printf %s (\S+)/.exec(writes[1]!)![1]!, 'base64').toString()).toBe(PROPERTY_TEST);
  });

  it('criterion 5: a spec without properties asks for none, and the run goes on to the build', async () => {
    const h = await approved([], ['src/export.test.ts']);
    expect(h.runner.requests.find((r) => r.prompt.startsWith('/factory:tests'))!.prompt).not.toContain('## Property tests');
    expect((await verdicts(h)).find((v) => v.red !== undefined)!.red).toBe('assertion');
    expect(h.runner.requests.some((r) => r.prompt.startsWith('/factory:build'))).toBe(true);
  });
});
