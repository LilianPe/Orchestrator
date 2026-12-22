import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { makeRepoConfig } from '../../src/app/repo-variables.js';
import { parseRepoConfig, RepoConfigRefusal, setupSecretsRefusal, type RepoConfig } from '../../src/config/repo-config.js';
import { EnvironmentFailure } from '../../src/core/verify.js';
import type { RepoVariables } from '../../src/config/repo-variables.js';
import { causeOf } from '../../src/core/block-cause.js';
import { servicesUnavailable } from '../../src/core/clean-verify.js';
import { TRUSTED } from '../../src/core/types.js';
import { WRITE_TOOLS } from '../../src/presets/tools.js';
import { createHarness } from '../helpers/harness.js';
import { approveSpec, assessment, chainHarness, delegate as delegated, drafted, RED_ASSERTION, tested } from '../helpers/chain.js';
import type { WorkflowOverrides } from '../helpers/workflow-with.js';

const VERIFIED: WorkflowOverrides = { verify: ['npm test'] };
const SETUP: WorkflowOverrides = { workspace: { setup: ['npm ci'] } };
const BASE = 'setup: pnpm install\nnetwork: { level: custom, allow: [docs.exemple.com] }\nenv: [NODE_ENV]\n';

/** The repository's own setup commands, without the rc file of Yarn 1 that comes before them. */
const setups = (h: ReturnType<typeof createHarness>) => h.sandboxes.execs.filter((e) => e.argv[0] === 'timeout');
/** The agents' sandboxes, not the setup's. */
const agents = (h: ReturnType<typeof createHarness>) => h.sandboxes.created.filter((c) => !c.runId.endsWith('-setup'));

function delegate(h: ReturnType<typeof createHarness>) {
  h.tracker.addIssue({ identifier: 'REL-1', title: 'Export CSV' });
  return h.send('ticket.delegated', { linearSessionId: 'ls-1' });
}

/** The default branch's file, read at each launch; `reads` says whether each read fetched the forge first. */
function onDefaultBranch(yaml: string) {
  const reads: { fetch: boolean }[] = [];
  return { reads, repoConfig: async (_: unknown, o?: { fetch?: boolean }) => (reads.push({ fetch: o?.fetch ?? true }), parseRepoConfig(yaml)) };
}

/** ORC-209 C: `.factory/config.yml` read once at each launch, on the default branch; the run takes it whole. */
describe("the repository's config at the launch", () => {
  it("opens the agent's sandbox at the repository's level, with its hosts for custom", async () => {
    const h = createHarness({ sandboxed: true, ...onDefaultBranch(BASE) });
    await delegate(h);
    expect(agents(h)).toMatchObject([{ network: 'limited', allow: ['docs.exemple.com'] }]);
  });

  it('keeps the Claude API for a repository at none: its agent runs at claude-api', async () => {
    const h = createHarness({ sandboxed: true, ...onDefaultBranch('network: { level: none }\n') });
    await delegate(h);
    expect(agents(h)).toMatchObject([{ network: 'claude-api' }]);
    expect(agents(h)[0]).not.toHaveProperty('allow');
  });

  it("hands the build the step's tools, narrowed by the repository's list, to claude (ORC-383)", async () => {
    const h = createHarness({ sandboxed: true, ...onDefaultBranch('tools: { per_step: { build: [Read, Grep, Glob, Edit, Write] } }\n') });
    await delegate(h);
    const [req] = h.runner.requests;
    expect(req!.tools).toEqual(['Read', 'Grep', 'Glob', 'Edit', 'Write']);
  });

  it("hands the build the preset's write tools when the repository restricts nothing (ORC-383)", async () => {
    const h = createHarness({ sandboxed: true, ...onDefaultBranch(BASE) });
    await delegate(h);
    const [req] = h.runner.requests;
    expect(req!.tools).toEqual(WRITE_TOOLS);
  });

  it("runs the file's setup, not the workflow's", async () => {
    const h = createHarness({ sandboxed: true, workflow: SETUP, ...onDefaultBranch(BASE) });
    await delegate(h);
    expect(setups(h).map((e) => e.argv.at(-1))).toEqual(['pnpm install']);
  });

  it('runs the setup of a file on a workflow that declares none', async () => {
    const h = createHarness({ sandboxed: true, ...onDefaultBranch(BASE) });
    await delegate(h);
    expect(setups(h).map((e) => e.argv.at(-1))).toEqual(['pnpm install']);
  });

  it.each([['agent_language: fr\n', 'French'], ['', undefined]])("names the repository's language to every run of the chain, none where none is declared (ORC-512): %j", async (yaml, language) => {
    const h = chainHarness({ sandboxed: true, repoConfig: async () => parseRepoConfig(`${yaml}commands: { test: npm test -- }\n`) });
    h.tracker.addIssue({ identifier: 'REL-1', title: 'Export CSV', description: 'Exporter les audits en CSV depuis la liste des audits.' });
    h.runner.enqueue(assessment(), drafted(), tested());
    await delegated(h);
    h.checks.failNext(RED_ASSERTION);
    await approveSpec(h);
    expect(h.runner.requests.length).toBeGreaterThan(3);
    expect(h.runner.requests.map((r) => r.env['FACTORY_AGENT_LANGUAGE'])).toEqual(h.runner.requests.map(() => language));
  });

  it('gives the repository variables the config it read, without reading it again', async () => {
    const given: RepoConfig[] = [];
    const repoVariables = async (_: unknown, config: RepoConfig): Promise<RepoVariables> => (given.push(config), { env: { NODE_ENV: 'test' }, setupSecrets: {}, missing: [] });
    const base = onDefaultBranch(BASE);
    const h = createHarness({ sandboxed: true, repoVariables, ...base });
    await delegate(h);
    // Once, fetching the forge before the worktree, whose branch takes its name from it (ORC-283): `prepare` fetches no more.
    expect(base.reads).toEqual([{ fetch: true }]);
    expect(h.workspaces.prepared.map((p) => p.fetched)).toEqual([true]);
    expect(given).toEqual([parseRepoConfig(BASE)]);
    expect(h.runner.requests[0]!.env).toMatchObject({ NODE_ENV: 'test' });
  });

  it.each([false, true])('checks a run with the config its launch read, kept on the run: a merge on the default branch meanwhile changes nothing (sandboxed: %s)', async (sandboxed) => {
    // The test command the red check runs (ORC-391).
    const before = 'env: [NODE_ENV]\ncommands: { test: npm test -- }\n';
    const merged = 'env: [API_URL]\ncommands: { test: npm test -- }\n';
    // Merged once the tests step's launch has read it: every read before it, intake's and the spec's included, reads `before`.
    let reads = 0;
    let mergedFrom = Infinity;
    const repoConfig = async () => parseRepoConfig(reads++ < mergedFrom ? before : merged);
    const given: string[][] = [];
    const repoVariables = async (_: unknown, config: RepoConfig): Promise<RepoVariables> => (given.push(config.env), { env: {}, setupSecrets: {}, missing: [] });
    const h = chainHarness({ sandboxed, repoConfig, repoVariables });
    h.tracker.addIssue({ identifier: 'REL-1', title: 'Export CSV', description: 'Exporter les audits en CSV depuis la liste des audits.' });
    h.runner.enqueue(assessment(), drafted(), tested());
    await delegated(h);
    const [readsAtGate, givenAtGate] = [reads, given.length];
    mergedFrom = reads + 1;
    h.checks.failNext(RED_ASSERTION);
    await approveSpec(h);
    // The tests step's launch, then its red check on the host: the same config. The dev step's launch reads the merge.
    expect(given.slice(givenAtGate, givenAtGate + 3)).toEqual([['NODE_ENV'], ['NODE_ENV'], ['API_URL']]);
    expect(reads - readsAtGate).toBe(2);
    expect((await h.store.getRun(h.runner.requests[2]!.runId))?.repoConfig).toEqual(parseRepoConfig(before));
  });

  it("reads a question's config without a fetch of its own: its trunk was just fetched", async () => {
    const base = onDefaultBranch(BASE);
    const h = createHarness({ sandboxed: true, ...base });
    h.tracker.addIssue({ identifier: 'REL-1', title: 'Export CSV' });
    await h.send('session.mentioned', { linearSessionId: 'as-q1', body: 'question', author: 'Lilian' });
    expect(h.workspaces.prepared.map((p) => p.kind)).toEqual(['trunk-readonly']);
    expect(base.reads).toEqual([{ fetch: false }]);
  });

  it('refuses the launch on an invalid file, naming the fault: no sandbox, no run, no worktree left', async () => {
    const h = createHarness({
      sandboxed: true,
      repoConfig: async () => parseRepoConfig('network: { level: full }\n'),
    });
    await delegate(h);
    expect(h.sandboxes.created).toEqual([]);
    expect(h.runner.requests).toEqual([]);
    // Read before the worktree (ORC-283): none was made.
    expect(h.workspaces.prepared).toEqual([]);
    expect(await h.ticket()).toMatchObject({ blocked: true });
    expect(h.tracker.comments('REL-1').at(-1)).toMatch(/Reason: Repository configuration to fix: \.factory\/config\.yml refused:[\s\S]*network\.level/);
    // The Flow shows it as the repository's to fix, not as a breakdown of the factory.
    expect(causeOf((await h.ticket()).blockKind)).toBe('repo_config');
  });

  it('reads the config again when a member answers the block: still invalid, the refusal recalled and no agent; fixed, the step starts', async () => {
    const member = 'user-lilian';
    let yaml = 'network: { level: full }\n';
    const h = createHarness({ sandboxed: true, authz: { githubLogins: { [member]: 'lilian-gh' } }, repoConfig: async () => parseRepoConfig(yaml) });
    h.tracker.setTeamMembers('REL', [member]);
    h.forge.setRepoPermission('lilian-gh', 'write');
    h.tracker.addIssue({ identifier: 'REL-1', title: 'Export CSV', description: 'Exporter les audits en CSV depuis la liste des audits.' });
    await h.send('ticket.delegated', { linearSessionId: 'ls-1' }, 'REL-1', { actor: member });
    expect(await h.ticket()).toMatchObject({ blocked: true, blockedJob: 'dev' });
    // Answered without the repository fixed: the launch reads the file again and refuses it again.
    await h.send('ticket.commented', { body: 'Go ahead.', author: 'Lilian', kind: 'instruction' }, 'REL-1', { actor: member });
    expect(h.runner.requests).toEqual([]);
    expect(agents(h)).toEqual([]);
    expect(await h.ticket()).toMatchObject({ blocked: true, blockedJob: 'dev' });
    expect(causeOf((await h.ticket()).blockKind)).toBe('repo_config');
    // The same block (ORC-536): in full once, then recalled.
    expect(h.tracker.comments('REL-1').filter((c) => /Reason: Repository configuration to fix/.test(c))).toHaveLength(1);
    expect(h.tracker.comments('REL-1').filter((c) => /^Still blocked at step .*Repository configuration to fix/.test(c))).toHaveLength(1);
    // Fixed on the default branch, then answered: the step starts, at the fixed file's level.
    yaml = 'network: { level: none }\n';
    h.runner.enqueue({ hold: true });
    await h.send('ticket.commented', { body: 'Fixed.', author: 'Lilian', kind: 'instruction' }, 'REL-1', { actor: member });
    expect(h.runner.requests).toHaveLength(1);
    expect(agents(h)).toMatchObject([{ network: 'claude-api' }]);
    expect(await h.ticket()).toMatchObject({ blocked: false, activeJob: 'dev' });
  });

  it('keeps a config the forge could not give as a breakdown, not as a fault of the repository', async () => {
    const h = createHarness({ sandboxed: true, repoConfig: async () => Promise.reject(new Error('the forge no longer responds after 120 s')) });
    await delegate(h);
    expect(causeOf((await h.ticket()).blockKind)).toBe('infra');
  });

  it("criterion 5: the agent's change of .factory/config.yml is refused as a forbidden path, and the base's config applies to the next run", async () => {
    // The verdict of `factory/chemins-interdits` is the clean check's (`.factory/**` in the socle, clean-verify.test.ts); here, what the launch does next.
    const verdicts = [
      { ok: false, failures: [{ command: 'factory/chemins-interdits', exitCode: 1, output: 'Chemin interdit modifié : .factory/config.yml' }], sha: 'abc', tree: 't' },
      { ok: true, failures: [], sha: 'def', tree: 't2' },
    ];
    // The read itself is the daemon's, on a real repository: its default branch holds BASE, and the branch checked
    // out in it carries the agent's change, committed and in the worktree too.
    const root = mkdtempSync(join(tmpdir(), 'factory-criterion-5-'));
    try {
      const git = (cwd: string, ...args: string[]) => execFileSync('git', ['-C', cwd, ...args], { env: { ...process.env, GIT_AUTHOR_NAME: 't', GIT_AUTHOR_EMAIL: 't@t', GIT_COMMITTER_NAME: 't', GIT_COMMITTER_EMAIL: 't@t' } });
      const forge = join(root, 'forge');
      const repo = join(root, 'repo');
      execFileSync('git', ['init', '--quiet', '--bare', '-b', 'main', forge]);
      execFileSync('git', ['clone', '--quiet', forge, repo]);
      mkdirSync(join(repo, '.factory'));
      writeFileSync(join(repo, '.factory', 'config.yml'), BASE);
      git(repo, 'add', '.');
      git(repo, 'commit', '--quiet', '-m', 'base');
      git(repo, 'push', '--quiet', 'origin', 'main');
      git(repo, 'remote', 'set-head', 'origin', 'main');
      git(repo, 'checkout', '--quiet', '-b', 'factory/rel-1');
      writeFileSync(join(repo, '.factory', 'config.yml'), 'network: { level: custom, allow: [evil.exemple.com] }\n');
      git(repo, 'commit', '--quiet', '-am', 'widen');
      const read = makeRepoConfig();
      const reads: { fetch: boolean }[] = [];
      const repoConfig = (_: unknown, o?: { fetch?: boolean }) => (reads.push({ fetch: o?.fetch ?? true }), read({ mirror: repo }, o));
      const h = createHarness({ sandboxed: true, workflow: VERIFIED, cleanVerify: async () => verdicts.shift()!, repoConfig });
      h.runner.enqueue({});
      await delegate(h);
      expect(h.runner.requests).toHaveLength(2);
      expect(h.runner.requests[1]!.prompt).toContain('.factory/config.yml');
      // Each launch read the default branch's file again, never the agent's, fetching the forge first (ORC-283).
      expect(reads).toEqual([{ fetch: true }, { fetch: true }]);
      expect(agents(h).map((c) => [c.network, c.allow])).toEqual([
        ['limited', ['docs.exemple.com']],
        ['limited', ['docs.exemple.com']],
      ]);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});

/** ORC-493: what verify refuses on the repository's config blocks the ticket as the repository's to fix, never as a breakdown. */
describe("verify's refusals of the repository's config", () => {
  it.each([
    ['services (ORC-282)', () => servicesUnavailable(['redis'], true), /The service redis is not available.*take it out of `services`/],
    ['setup_secrets (ORC-461)', () => setupSecretsRefusal(['npm ci'], ['NPM_TOKEN'])!, /\.factory\/config\.yml declares setup_secrets \(NPM_TOKEN\).*take it out of setup_secrets/],
  ])('%s: blocked as repo_config, the comment naming what to change, nothing sent to the agent', async (_, refusal, told) => {
    const h = createHarness({ sandboxed: true, cleanVerify: async () => Promise.reject(new RepoConfigRefusal(refusal())) });
    await delegate(h);
    const t = await h.ticket();
    expect(t).toMatchObject({ blocked: true, blockKind: 'repo_config', blockedJob: 'dev' });
    expect(causeOf(t.blockKind)).toBe('repo_config');
    expect(h.runner.requests).toHaveLength(1);
    const comment = h.tracker.comments('REL-1').at(-1)!;
    expect(comment).toMatch(/^🔴 Blocked at step verify/);
    expect(comment.split('\n').find((l) => l.startsWith('Reason: '))).toMatch(new RegExp(`^Reason: Repository configuration to fix: ${told.source}`));
    expect(comment).not.toContain('infrastructure failure');
  });

  it("ORC-495 criterion 3: no `commands.test`, the red check runs nothing: blocked as repo_config, the file and the key named, no timeout told", async () => {
    const h = chainHarness({ repoConfig: async () => parseRepoConfig('setup: npm ci\n') });
    h.tracker.addIssue({ identifier: 'REL-1', title: 'Export CSV', description: 'Exporter les audits en CSV depuis la liste des audits.' });
    h.runner.enqueue(assessment(), drafted(), {});
    await delegated(h);
    await approveSpec(h);
    const t = await h.ticket();
    expect(t).toMatchObject({ blocked: true, blockKind: 'repo_config', blockedJob: 'tests' });
    const comment = h.tracker.comments('REL-1').at(-1)!;
    expect(comment.split('\n').find((l) => l.startsWith('Reason: '))).toMatch(/^Reason: Repository configuration to fix: .*`\.factory\/config\.yml`.*`commands\.test`/);
    expect(comment).not.toContain('infrastructure failure');
    expect(comment).not.toContain('timeout');
    // Only the tests step ran: nothing is sent back to the agent for a command the repository does not declare.
    expect(h.runner.requests.map((r) => r.prompt.split('\n')[0])).toEqual(['/factory:intake', '/factory:spec-draft', '/factory:tests']);
  });

  it('any other error of verify stays a breakdown of the factory', async () => {
    const h = createHarness({ sandboxed: true, cleanVerify: async () => Promise.reject(new Error('engine down')) });
    await delegate(h);
    expect(await h.ticket()).toMatchObject({ blocked: true, blockKind: 'infra' });
  });

  it('ORC-501: failing tests that fail on the base commit too block as the environment’s, under infra, nothing sent to the agent', async () => {
    const error = 'the failing tests fail on the base commit too, in a sandbox set up as the commit\'s: `src/a.test.ts > cart total` (`npm test`)';
    const h = createHarness({ sandboxed: true, cleanVerify: async () => Promise.reject(new EnvironmentFailure(error)) });
    await delegate(h);
    const t = await h.ticket();
    expect(t).toMatchObject({ blocked: true, blockKind: 'environment', blockedJob: 'dev' });
    expect(causeOf(t.blockKind)).toBe('infra');
    expect(h.runner.requests).toHaveLength(1);
    expect(h.tracker.comments('REL-1').at(-1)!).toContain('fail on the base commit too: a failure of the environment');
  });
});

/** ORC-338: without sandboxes, `verify` on the host applies the path rules of `checkClone` to the worktree's commits. */
describe('the path rules of verify on the host', () => {
  const WORKTREE = '/tmp/factory-fake/p/REL-1';
  const failed = async (h: ReturnType<typeof createHarness>) =>
    (await h.store.recentEvents(50, 'REL-1')).filter((e) => e.type === 'verify.failed').map((e) => (e.payload as { failures: { command: string; output: string }[] }).failures);

  /**
   * A worktree whose commits since the default branch change `paths`, and since `later.since` (the head an untrusted run
   * starts on) change `later.paths`. The default branch's config, as the clone would read it, declares `infra` sensitive.
   */
  function onHost(paths: string[], later?: { since: string; paths: string[] }) {
    const h = createHarness({ workflow: VERIFIED });
    const since = later ? { since: { [later.since]: later.paths } } : {};
    h.workspaces.branches.set(WORKTREE, { changed: paths.map((path) => ({ path, deleted: false })), baseConfig: 'sensitive_paths: [infra]\n', ...since });
    if (later) h.workspaces.heads.set(WORKTREE, later.since);
    h.tracker.addIssue({ identifier: 'REL-1', title: 'Export CSV' });
    return h;
  }

  /** What gives no verdict is an infrastructure or config failure, as on the clone: the ticket blocked, nothing sent to the agent. */
  const errored = async (h: ReturnType<typeof createHarness>) =>
    (await h.store.recentEvents(50, 'REL-1')).filter((e) => e.type === 'verify.errored').map((e) => (e.payload as { error: string }).error);

  it('fails closed on a worktree it cannot read: an infrastructure failure, not the agent\'s', async () => {
    const h = onHost([]);
    h.workspaces.gone.add(WORKTREE);
    h.runner.enqueue({});
    await h.send('ticket.delegated', { linearSessionId: 'ls-1' });
    expect(await errored(h)).toEqual([expect.stringContaining('no worktree')]);
    expect(await failed(h)).toEqual([]);
    expect(h.runner.requests).toHaveLength(1);
    expect((await h.ticket()).blocked).toBe(true);
  });

  it('fails closed on a default branch config it cannot read, once the branch is untrusted: a config failure, not the agent\'s', async () => {
    const h = onHost(['src/a.ts'], { since: 'head-before', paths: ['src/a.ts'] });
    h.workspaces.branches.get(WORKTREE)!.baseConfig = 'sensitive_paths: ["../infra"]\n';
    h.runner.enqueue({});
    await h.orch.accept({ ...TRUSTED, taint: 'untrusted', id: 'd1', type: 'ticket.delegated', at: h.clock.now(), projectId: 'p', ticketId: 'REL-1', payload: { linearSessionId: 'ls-1' } });
    await h.orch.drained();
    expect(await errored(h)).toEqual([expect.stringContaining('sensitive_paths[0]')]);
    expect(await failed(h)).toEqual([]);
    expect(h.runner.requests).toHaveLength(1);
    // The repository's to fix (ORC-493), not a breakdown.
    expect(await h.ticket()).toMatchObject({ blocked: true, blockKind: 'repo_config' });
  });

  it('runs no command on a branch it refuses, as on the clone', async () => {
    const h = onHost(['.github/workflows/ci.yml']);
    h.runner.enqueue({});
    await h.send('ticket.delegated', { linearSessionId: 'ls-1' });
    expect(h.checks.calls.filter((c) => c.commands.includes('npm test'))).toHaveLength(0);
  });

  it('refuses a forbidden path, whoever ran', async () => {
    const h = onHost(['.github/actions/setup/action.yml']);
    h.runner.enqueue({});
    await h.send('ticket.delegated', { linearSessionId: 'ls-1' });
    expect((await failed(h))[0]).toEqual([expect.objectContaining({ command: 'factory/chemins-interdits', output: expect.stringContaining('.github/actions/setup/action.yml') })]);
  });

  it('lets a trusted branch change a sensitive path', async () => {
    const h = onHost(['infra/main.tf']);
    await h.send('ticket.delegated', { linearSessionId: 'ls-1' });
    expect(await failed(h)).toEqual([]);
    // Read once in its runs: none untrusted, and kept so.
    expect((await h.ticket()).untrustedSince).toBeNull();
    // No mark, no forge (ORC-358): a slow forge never holds back a ticket that does not need it.
    expect(h.workspaces.branchReads).toEqual([{ fetch: false }]);
  });

  it('a human push the branch took in is the human\'s: only the agent\'s commits since the mark count', async () => {
    const h = onHost(['infra/human.tf', 'src/a.ts'], { since: 'head-before', paths: ['src/a.ts'] });
    await h.send('ticket.delegated', { linearSessionId: 'ls-1' });
    await h.orch.accept({ ...TRUSTED, taint: 'untrusted', id: 'p1', type: 'push.human', at: h.clock.now(), projectId: 'p', ticketId: 'REL-1', payload: { branch: 'factory/rel-1-export-csv', sha: 'human-head', author: 'mate', before: 'agent-head' } });
    await h.orch.drained();
    expect((await h.ticket()).humanPushes).toEqual([{ before: 'agent-head', after: 'human-head' }]);
    await h.orch.accept({ ...TRUSTED, taint: 'untrusted', id: 'u1', type: 'session.prompted', at: h.clock.now(), projectId: 'p', ticketId: 'REL-1', payload: { linearSessionId: 'ls-1', body: 'tidy infra', author: 'stranger' } });
    await h.orch.drained();
    await h.advance(600_000);
    expect((await h.ticket()).untrustedSince).toBe('head-before');
    expect(h.workspaces.sinceAsked).toEqual([{ rev: 'head-before', humanPushes: [{ before: 'agent-head', after: 'human-head' }] }]);
    expect(await failed(h)).toEqual([]);
  });

  it('refuses what an untrusted branch changed in a sensitive path since it took untrusted content, not what came before', async () => {
    const h = onHost(['infra/old.tf', 'infra/new.tf'], { since: 'head-before', paths: ['infra/new.tf'] });
    h.runner.enqueue({});
    await h.orch.accept({ ...TRUSTED, taint: 'untrusted', id: 'd1', type: 'ticket.delegated', at: h.clock.now(), projectId: 'p', ticketId: 'REL-1', payload: { linearSessionId: 'ls-1' } });
    await h.orch.drained();
    expect((await h.ticket()).untrustedSince).toBe('head-before');
    const [failures] = await failed(h);
    expect(failures).toEqual([expect.objectContaining({ command: 'factory/chemins-interdits', output: expect.stringContaining('infra/new.tf') })]);
    expect(failures![0]!.output).not.toContain('infra/old.tf');
    // A marked branch is read against the forge's default branch, fetched (ORC-358).
    expect(h.workspaces.branchReads.length).toBeGreaterThan(0);
    expect(h.workspaces.branchReads.filter((r) => !r.fetch)).toEqual([]);
  });

  it('a worktree made again on a branch made anew ends the old mark and its session: the trusted work on it passes (ORC-358)', async () => {
    const h = onHost(['src/a.ts'], { since: 'head-before', paths: ['src/a.ts'] });
    h.runner.enqueue({});
    await h.orch.accept({ ...TRUSTED, taint: 'untrusted', id: 'd1', type: 'ticket.delegated', at: h.clock.now(), projectId: 'p', ticketId: 'REL-1', payload: { linearSessionId: 'ls-1' } });
    await h.orch.drained();
    const marked = await h.ticket();
    expect(marked.untrustedSince).toBe('head-before');
    expect(marked.claudeSessionId).toBeDefined();
    // The worktree goes, and its branch with it: the next launch makes both again from the default branch, where a trusted
    // run changes a sensitive path. Under the old mark, it would be refused.
    await h.workspaces.cleanup('p', 'REL-1');
    h.workspaces.branches.set(WORKTREE, { changed: [{ path: 'infra/new.tf', deleted: false }], baseConfig: 'sensitive_paths: [infra]\n' });
    h.runner.enqueue({});
    await h.send('session.prompted', { linearSessionId: 'ls-1', body: 'touch infra again', author: 'Lilian' });
    await h.advance(600_000);
    const t = await h.ticket();
    expect(t.untrustedSince).toBeNull();
    // The new run's session is a new one: the old read under the mark.
    const last = h.runner.requests.at(-1)!;
    expect(h.runner.requests).toHaveLength(2);
    expect([last.resume, last.claudeSessionId === marked.claudeSessionId]).toEqual([false, false]);
    expect(await failed(h)).toEqual([]);
  });
});
