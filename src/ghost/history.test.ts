import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { execCmd, type Exec } from '../adapters/exec.js';
import { GitWorkspaces } from '../adapters/workspace/git-workspaces.js';
import { makeRepoConfig } from '../app/repo-variables.js';
import { asRepository, cloneAtStart, defaultBranchConfig, formatHistory, historyAsOf, knowledgeAt, linkedAsOf, startTime } from './history.js';

const dirs: string[] = [];
const temp = () => {
  const d = mkdtempSync(join(tmpdir(), 'ghost-history-'));
  dirs.push(d);
  return d;
};
afterEach(() => {
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

/** git in `cwd`, at a fixed committer date when given (seconds since the epoch). */
function git(cwd: string, args: string[], at?: number): string {
  const date = at === undefined ? {} : { GIT_COMMITTER_DATE: `${at} +0000`, GIT_AUTHOR_DATE: `${at} +0000` };
  return execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@t', '-c', 'init.defaultBranch=main', ...args], { cwd, env: { ...process.env, ...date }, encoding: 'utf8' }).trim();
}
function commit(repo: string, file: string, at?: number): string {
  writeFileSync(join(repo, file), file);
  git(repo, ['add', file]);
  git(repo, ['commit', '-qm', file], at);
  return git(repo, ['rev-parse', 'HEAD']);
}
/** HEAD of `repo` replaced by the same commit carrying a signature, as a forge signs its web merges: returns it. */
function signHead(repo: string): string {
  const raw = git(repo, ['cat-file', 'commit', 'HEAD']);
  const sig = 'gpgsig -----BEGIN PGP SIGNATURE-----\n \n iQEzBAABCAAdFiEE\n =abcd\n -----END PGP SIGNATURE-----';
  const signed = execFileSync('git', ['hash-object', '-t', 'commit', '-w', '--stdin'], { cwd: repo, input: raw.replace(/\n\n/, `\n${sig}\n\n`) + '\n', encoding: 'utf8' }).trim();
  git(repo, ['reset', '-q', '--hard', signed]);
  return signed;
}
/** A repository a forge would serve: any commit fetchable by its sha, as GitHub allows. */
function origin(): string {
  const repo = temp();
  git(repo, ['init', '-q']);
  git(repo, ['config', 'uploadpack.allowAnySHA1InWant', 'true']);
  return repo;
}

describe('the historical environment of a replayed ticket (ORC-231)', () => {
  it('criterion 2: the clone holds the parent of the merge commit and no commit after it', async () => {
    const repo = origin();
    const first = commit(repo, 'a.txt');
    const base = commit(repo, 'b.txt');
    git(repo, ['checkout', '-qb', 'feature']);
    const work = commit(repo, 'feature.txt');
    git(repo, ['checkout', '-q', 'main']);
    git(repo, ['merge', '--no-ff', '-qm', 'merge the PR', 'feature']);
    const merge = git(repo, ['rev-parse', 'HEAD']);
    const later = commit(repo, 'later.txt');

    const dir = join(temp(), 'clone');
    expect(await cloneAtStart({ remote: repo, mergeSha: merge, dir })).toBe(base);
    expect(git(dir, ['rev-parse', 'HEAD'])).toBe(base);
    // The start and its history (ORC-376): a complete repository the run's worktree is fetched from, nothing after the start.
    expect(git(dir, ['rev-list', '--all']).split('\n')).toEqual([base, first]);
    expect(existsSync(join(dir, '.git', 'shallow'))).toBe(false);
    for (const sha of [merge, work, later]) expect(() => git(dir, ['cat-file', '-e', sha])).toThrow();
    expect(existsSync(join(dir, 'b.txt'))).toBe(true);
    expect(existsSync(join(dir, 'feature.txt'))).toBe(false);
    expect(existsSync(join(dir, 'later.txt'))).toBe(false);
    // Nothing points back at the forge: a fetch of the agent's finds no remote.
    expect(git(dir, ['remote'])).toBe('');
  });

  it('a squash merge has one parent: the start is the commit the PR was squashed onto', async () => {
    const repo = origin();
    const base = commit(repo, 'a.txt');
    const squash = commit(repo, 'squashed.txt');
    commit(repo, 'later.txt');
    const dir = join(temp(), 'clone');
    expect(await cloneAtStart({ remote: repo, mergeSha: squash, dir })).toBe(base);
    expect(git(dir, ['rev-list', '--all']).split('\n')).toEqual([base]);
  });

  it("a rebase merge has the PR's commits replayed on the base: the start is before the first of them, none in the clone", async () => {
    const repo = origin();
    const base = commit(repo, 'a.txt');
    const first = commit(repo, 'one.txt');
    const second = commit(repo, 'two.txt');
    const last = commit(repo, 'three.txt');
    commit(repo, 'later.txt');
    const dir = join(temp(), 'clone');
    expect(await cloneAtStart({ remote: repo, mergeSha: last, dir, prCommits: ['one.txt', 'two.txt', 'three.txt'] })).toBe(base);
    expect(git(dir, ['rev-list', '--all']).split('\n')).toEqual([base]);
    for (const sha of [first, second]) expect(() => git(dir, ['cat-file', '-e', sha])).toThrow();
  });

  it("a squash of several commits is no rebase: its single commit does not carry the last commit's message", async () => {
    const repo = origin();
    const base = commit(repo, 'a.txt');
    const squash = commit(repo, 'squashed.txt');
    const dir = join(temp(), 'clone');
    expect(await cloneAtStart({ remote: repo, mergeSha: squash, dir, prCommits: ['wip', 'fix tests'] })).toBe(base);
  });

  it('the knowledge base at transaction time: its last commit before the start, and nothing committed after', async () => {
    const kb = origin();
    const t0 = 1_700_000_000;
    const before = commit(kb, 'note-before.md', t0);
    commit(kb, 'note-learned-from-the-pr.md', t0 + 3600);
    const dir = join(temp(), 'kb');
    expect(await knowledgeAt({ repo: kb, before: (t0 + 60) * 1000, dir })).toBe(before);
    expect(git(dir, ['rev-list', '--all']).split('\n')).toEqual([before]);
    expect(existsSync(join(dir, 'note-before.md'))).toBe(true);
    expect(existsSync(join(dir, 'note-learned-from-the-pr.md'))).toBe(false);
  });

  it('a knowledge base with nothing before the start: none', async () => {
    const kb = origin();
    commit(kb, 'note.md', 1_700_000_000);
    expect(await knowledgeAt({ repo: kb, before: 1_600_000_000_000, dir: join(temp(), 'kb') })).toBeUndefined();
  });

  it('the linked tickets as they were at the start: none created after, no comment written after', () => {
    const start = 1000;
    const linked = linkedAsOf(
      [
        { identifier: 'REL-2', title: 'Before', description: 'd', createdAt: 500, comments: [{ body: 'old', createdAt: 600 }, { body: 'the answer, later', createdAt: 1500 }] },
        { identifier: 'REL-3', title: 'After', description: 'd', createdAt: 1200, comments: [] },
      ],
      start,
    );
    expect(linked).toEqual([{ identifier: 'REL-2', title: 'Before', description: 'd', createdAt: 500, comments: [{ body: 'old', createdAt: 600 }] }]);
  });

  it("ORC-376: the clone stands for the project's repository: the ticket's worktree is made from it, on the start, and nothing after", async () => {
    const repo = origin();
    const t0 = 1_700_000_000;
    commit(repo, 'a.txt', t0);
    const base = commit(repo, 'b.txt', t0 + 60);
    const squash = commit(repo, 'squashed.txt', t0 + 120);
    commit(repo, 'later.txt', t0 + 180);
    const dir = join(temp(), 'repo');
    expect(await cloneAtStart({ remote: repo, mergeSha: squash, dir })).toBe(base);
    await asRepository({ dir, branch: 'main' });
    expect(git(dir, ['symbolic-ref', 'refs/remotes/origin/HEAD'])).toBe('refs/remotes/origin/main');
    expect(git(dir, ['rev-parse', 'origin/main'])).toBe(base);
    expect(await startTime({ dir, sha: base })).toBe((t0 + 60) * 1000);

    const ws = new GitWorkspaces({ root: temp() });
    const made = await ws.prepare({ projectId: 'ghost', mirror: dir, ticketId: 'REL-1', title: 'Export CSV', kind: 'worktree', runId: 'r1' });
    expect(made.fresh).toBe(true);
    expect(git(made.path, ['rev-parse', 'HEAD'])).toBe(base);
    expect(existsSync(join(made.path, 'b.txt'))).toBe(true);
    for (const f of ['squashed.txt', 'later.txt']) expect(existsSync(join(made.path, f))).toBe(false);
    for (const sha of [squash]) expect(() => git(made.path, ['cat-file', '-e', sha])).toThrow();
  });

  it("ORC-495 criterion 1: the default branch's config of now, one commit on the start: what reads the default branch reads it, the ticket's diff never holds it", async () => {
    const repo = origin();
    const t0 = 1_700_000_000;
    const base = commit(repo, 'a.txt', t0);
    const squash = commit(repo, 'squashed.txt', t0 + 60);
    const dir = join(temp(), 'repo');
    expect(await cloneAtStart({ remote: repo, mergeSha: squash, dir })).toBe(base);
    const now = 'commands:\n  test: npx vitest run\n';
    await asRepository({ dir, branch: 'main', config: now });

    const trunk = git(dir, ['rev-parse', 'origin/main']);
    expect(git(dir, ['rev-parse', `${trunk}^`])).toBe(base);
    expect(git(dir, ['diff', '--name-only', base, trunk])).toBe('.factory/config.yml');
    // The launch's read, which the red check and the setup take, and the clean verify's base: all on the default branch.
    expect((await makeRepoConfig()({ mirror: dir }, { fetch: false })).commands).toEqual({ test: 'npx vitest run' });
    // The start stays the human's: its date is the replay's transaction time.
    expect(await startTime({ dir, sha: base })).toBe(t0 * 1000);

    const ws = new GitWorkspaces({ root: temp() });
    const made = await ws.prepare({ projectId: 'ghost', mirror: dir, ticketId: 'REL-1', title: 'Export CSV', kind: 'worktree', runId: 'r1' });
    expect(git(made.path, ['rev-parse', 'HEAD'])).toBe(trunk);
    commit(made.path, 'export.ts');
    const diff = (await ws.ticketDiff(dir, made.path))!;
    expect(diff).toContain('export.ts');
    expect(diff).not.toContain('config.yml');
  });

  it("ORC-495: a start with a config of its own gets the default branch's in its place", async () => {
    const repo = origin();
    mkdirSync(join(repo, '.factory'));
    writeFileSync(join(repo, '.factory', 'config.yml'), 'commands:\n  test: npm run old-test\n');
    git(repo, ['add', '.factory']);
    git(repo, ['commit', '-qm', 'old config']);
    const squash = commit(repo, 'squashed.txt');
    const dir = join(temp(), 'repo');
    await cloneAtStart({ remote: repo, mergeSha: squash, dir });
    await asRepository({ dir, branch: 'main', config: 'commands:\n  test: npx vitest run\n' });
    expect((await makeRepoConfig()({ mirror: dir }, { fetch: false })).commands).toEqual({ test: 'npx vitest run' });
    // A message that tells the agent nothing of a replay.
    expect(git(dir, ['log', '-1', '--format=%s'])).toBe('chore: repository configuration');
  });

  it.each([
    ['the file', (repo: string) => (mkdirSync(join(repo, '.factory')), symlinkSync('../../../outside/victim', join(repo, '.factory', 'config.yml')))],
    ['its folder', (repo: string) => symlinkSync('../../outside', join(repo, '.factory'))],
  ])('ORC-495: a start whose config is a link (%s) is never written through: nothing outside the clone changes', async (_what, link) => {
    const repo = origin();
    link(repo);
    git(repo, ['add', '.factory']);
    git(repo, ['commit', '-qm', 'link']);
    const squash = commit(repo, 'squashed.txt');
    const root = temp();
    const outside = join(root, 'outside');
    mkdirSync(outside);
    writeFileSync(join(outside, 'victim'), 'untouched');
    writeFileSync(join(outside, 'config.yml'), 'untouched');
    const dir = join(root, 'clones', 'repo');
    await cloneAtStart({ remote: repo, mergeSha: squash, dir });
    await asRepository({ dir, branch: 'main', config: 'commands:\n  test: npm test\n' });
    for (const f of ['victim', 'config.yml']) expect(readFileSync(join(outside, f), 'utf8')).toBe('untouched');
    expect((await makeRepoConfig()({ mirror: dir }, { fetch: false })).commands).toEqual({ test: 'npm test' });
    expect(git(dir, ['status', '--porcelain'])).toBe('');
  });

  it("ORC-495: the default branch's config of now, read on the project's mirror as the daemon reads it", async () => {
    const repo = origin();
    commit(repo, 'a.txt');
    const mirrorOf = () => {
      const mirror = join(temp(), 'mirror');
      git(temp(), ['clone', '-q', repo, mirror]);
      return mirror;
    };
    expect(await defaultBranchConfig({ mirror: mirrorOf() })).toEqual({ branch: 'main', commands: {} });
    const config = 'commands:\n  test: npm test\n';
    mkdirSync(join(repo, '.factory'));
    writeFileSync(join(repo, '.factory', 'config.yml'), config);
    git(repo, ['add', '.factory']);
    git(repo, ['commit', '-qm', 'config']);
    expect(await defaultBranchConfig({ mirror: mirrorOf() })).toEqual({ branch: 'main', text: config, commands: { test: 'npm test' } });
    git(repo, ['rm', '-rq', '.factory']);
    symlinkSync('/etc', join(repo, '.factory'));
    git(repo, ['add', '.factory']);
    git(repo, ['commit', '-qm', 'link']);
    await expect(defaultBranchConfig({ mirror: mirrorOf() })).rejects.toThrow();
  });

  it("ORC-495: a mirror whose origin/HEAD is not set is refused with the daemon's hint, never a raw git error", async () => {
    const repo = origin();
    git(repo, ['checkout', '-qb', 'master']);
    commit(repo, 'a.txt');
    const mirror = join(temp(), 'mirror');
    git(temp(), ['clone', '-q', repo, mirror]);
    git(mirror, ['remote', 'set-head', 'origin', '-d']);
    await expect(defaultBranchConfig({ mirror })).rejects.toThrow(/origin\/HEAD is not set/);
  });

  it("ORC-495: a default branch that moves while its config is read is refused, never its commands from one commit and its text from another", async () => {
    const repo = origin();
    mkdirSync(join(repo, '.factory'));
    writeFileSync(join(repo, '.factory', 'config.yml'), 'commands:\n  test: npm test\n');
    git(repo, ['add', '.factory']);
    git(repo, ['commit', '-qm', 'config']);
    git(repo, ['checkout', '-qb', 'later']);
    writeFileSync(join(repo, '.factory', 'config.yml'), 'commands:\n  lint: npm run lint\n');
    git(repo, ['commit', '-qam', 'no test']);
    git(repo, ['checkout', '-q', 'main']);
    const mirror = join(temp(), 'mirror');
    git(temp(), ['clone', '-q', repo, mirror]);
    // A fetch of the shared mirror lands right after the commands were read, as the daemon's can.
    let moved = false;
    const exec: Exec = async (cmd, args, opts) => {
      const r = await execCmd(cmd, args, opts);
      if (!moved && args.includes('cat-file') && args.includes('blob')) {
        moved = true;
        git(mirror, ['update-ref', 'refs/remotes/origin/main', 'refs/remotes/origin/later']);
      }
      return r;
    };
    await expect(defaultBranchConfig({ mirror, exec })).rejects.toThrow(/moved/);
  });

  it("ORC-495: the config commit takes nothing of the host's git: no hook, no line-ending filter, the start's date", async () => {
    const repo = origin();
    const t0 = 1_700_000_000;
    commit(repo, 'a.txt', t0);
    const squash = commit(repo, 'squashed.txt', t0 + 60);
    const dir = join(temp(), 'repo');
    await cloneAtStart({ remote: repo, mergeSha: squash, dir });
    const hook = join(dir, '.git', 'hooks', 'prepare-commit-msg');
    writeFileSync(hook, '#!/bin/sh\necho "replay of the factory" > "$1"\n', { mode: 0o755 });
    git(dir, ['config', 'core.autocrlf', 'input']);
    const config = 'commands:\r\n  test: npm test\r\n';
    await asRepository({ dir, branch: 'main', config });
    expect(git(dir, ['log', '-1', '--format=%s'])).toBe('chore: repository configuration');
    expect(git(dir, ['log', '-1', '--format=%ct %at'])).toBe(`${t0} ${t0}`);
    expect(git(dir, ['cat-file', 'blob', 'HEAD:.factory/config.yml'])).toBe(config.trimEnd());
  });

  it("ORC-495: a signed start read by a git that shows signatures: its date stays the start's, gpg's lines never in it", async () => {
    const repo = origin();
    const t0 = 1_700_000_000;
    commit(repo, 'a.txt', t0);
    // A start signed as a forge's web merge is: gpg verifies it, and writes its lines, whenever `log.showSignature` is on.
    const base = signHead(repo);
    const squash = commit(repo, 'squashed.txt', t0 + 60);
    const dir = join(temp(), 'repo');
    expect(await cloneAtStart({ remote: repo, mergeSha: squash, dir })).toBe(base);
    git(dir, ['config', 'log.showSignature', 'true']);
    await asRepository({ dir, branch: 'main', config: 'commands:\n  test: npm test\n' });
    expect(git(dir, ['log', '-1', '--no-show-signature', '--format=%ct %at'])).toBe(`${t0} ${t0}`);
    expect(await startTime({ dir, sha: base })).toBe(t0 * 1000);
  });

  it("ORC-495: a rebase merge of signed commits read by a git that shows signatures: the start is still the commit before the PR", async () => {
    const repo = origin();
    const base = commit(repo, 'a.txt');
    commit(repo, 'one.txt');
    signHead(repo);
    commit(repo, 'two.txt');
    const merge = signHead(repo);
    const dir = join(temp(), 'repo');
    // The host's git config, as `log.showSignature=true` in its ~/.gitconfig.
    const env = { GIT_CONFIG_COUNT: '1', GIT_CONFIG_KEY_0: 'log.showSignature', GIT_CONFIG_VALUE_0: 'true' };
    expect(await cloneAtStart({ remote: repo, mergeSha: merge, prCommits: ['one.txt', 'two.txt'], dir, env })).toBe(base);
  });

  it("ORC-495: a start that holds the default branch's config already gets no commit of the factory", async () => {
    const repo = origin();
    const config = 'commands:\n  test: npm test\n';
    mkdirSync(join(repo, '.factory'));
    writeFileSync(join(repo, '.factory', 'config.yml'), config);
    git(repo, ['add', '.factory']);
    git(repo, ['commit', '-qm', 'config']);
    const base = git(repo, ['rev-parse', 'HEAD']);
    const squash = commit(repo, 'squashed.txt');
    const dir = join(temp(), 'repo');
    await cloneAtStart({ remote: repo, mergeSha: squash, dir });
    await asRepository({ dir, branch: 'main', config });
    expect(git(dir, ['rev-parse', 'origin/main'])).toBe(base);
  });

  it("ORC-495: a start whose config is the same text, executable, gets no commit either: its content is compared, not its mode", async () => {
    const repo = origin();
    const config = 'commands:\n  test: npm test\n';
    mkdirSync(join(repo, '.factory'));
    writeFileSync(join(repo, '.factory', 'config.yml'), config, { mode: 0o755 });
    git(repo, ['add', '.factory']);
    git(repo, ['commit', '-qm', 'config']);
    expect(git(repo, ['ls-tree', 'HEAD', '--', '.factory/config.yml'])).toMatch(/^100755 /);
    const base = git(repo, ['rev-parse', 'HEAD']);
    const squash = commit(repo, 'squashed.txt');
    const dir = join(temp(), 'repo');
    await cloneAtStart({ remote: repo, mergeSha: squash, dir });
    await asRepository({ dir, branch: 'main', config });
    expect(git(dir, ['rev-parse', 'origin/main'])).toBe(base);
  });

  it('ORC-376: the ticket as of its start: its comments and its linked tickets of before, written for the agent', () => {
    const start = 1000;
    const h = historyAsOf(
      {
        issue: { identifier: 'REL-1', title: 'Export', description: 'd', createdAt: 100, comments: [{ body: 'Which format?', createdAt: 900 }, { body: 'Done in #12', createdAt: 1100 }] },
        linked: [
          { identifier: 'REL-2', title: 'Audit list', description: 'The list.', createdAt: 500, comments: [{ body: 'old', createdAt: 600 }, { body: 'later', createdAt: 1500 }] },
          { identifier: 'REL-3', title: 'After', description: 'd', createdAt: 1200, comments: [] },
        ],
      },
      start,
    );
    expect(h.issue.comments).toEqual([{ body: 'Which format?', createdAt: 900 }]);
    expect(h.linked.map((l) => l.identifier)).toEqual(['REL-2']);
    const text = formatHistory(h)!;
    expect(text).toContain('Which format?');
    expect(text).toContain('### REL-2 — Audit list');
    expect(text).toContain('old');
    for (const later of ['Done in #12', 'later', 'REL-3']) expect(text).not.toContain(later);
    expect(formatHistory({ issue: { ...h.issue, comments: [] }, linked: [] })).toBeUndefined();
  });
});
