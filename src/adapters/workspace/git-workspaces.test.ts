import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { crc32, deflateSync } from 'node:zlib';
import { describe, expect, it, onTestFinished, vi } from 'vitest';
import { BASE, checkBranchPaths, cloneGit, forkPoint, gitAt, gitReader, type HumanPush } from '../../core/clean-verify.js';
import { readConventions } from '../../core/prompt.js';
import { parseRepoConfig } from '../../config/repo-config.js';
import { declaredReads } from '../../network/reads.js';
import { execCmd } from '../exec.js';
import { FACTORY_GIT_IDENTITY } from '../../product.js';
import { GitWorkspaces, withoutUserinfo } from './git-workspaces.js';

const git = (cwd: string, ...args: string[]) => execFileSync('git', args, { cwd, encoding: 'utf8' }).trim();

/** A pack that holds `content` under `oid`, another blob's: git does not hash what it reads, and looks in packs first. */
function forgePack(dir: string, oid: string, content: string) {
  const sha1 = (b: Buffer) => createHash('sha1').update(b).digest();
  const u32 = (...n: number[]) => Buffer.concat(n.map((v) => { const b = Buffer.alloc(4); b.writeUInt32BE(v); return b; }));
  const size = Buffer.byteLength(content);
  // A blob's header: its type, 3, and its size, four bits then seven by byte.
  const header = [(3 << 4) | (size & 0x0f)];
  for (let rest = size >> 4; rest; rest >>= 7) header.push(rest & 0x7f);
  const object = Buffer.concat([Buffer.from(header.map((b, i) => (i < header.length - 1 ? b | 0x80 : b))), deflateSync(content)]);
  const pack = Buffer.concat([Buffer.from('PACK'), u32(2, 1), object]);
  const name = Buffer.from(oid, 'hex');
  const fanout = Array.from({ length: 256 }, (_, i) => (i < name[0]! ? 0 : 1));
  const index = Buffer.concat([Buffer.from([0xff, 0x74, 0x4f, 0x63]), u32(2, ...fanout), name, u32(crc32(object), 12), sha1(pack)]);
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, 'pack-forged.pack'), Buffer.concat([pack, sha1(pack)]));
  writeFileSync(join(dir, 'pack-forged.idx'), Buffer.concat([index, sha1(index)]));
}

function fixtureRepo() {
  const base = mkdtempSync(join(tmpdir(), 'factory-git-'));
  const origin = join(base, 'origin.git');
  git(base, 'init', '--bare', '-b', 'main', origin);
  const repo = join(base, 'repo');
  git(base, 'clone', origin, repo);
  git(repo, 'config', 'user.email', 't@t');
  git(repo, 'config', 'user.name', 't');
  writeFileSync(join(repo, 'README.md'), 'hi\n');
  git(repo, 'add', '.');
  git(repo, 'commit', '-m', 'init');
  git(repo, 'push', '-u', 'origin', 'main');
  git(repo, 'remote', 'set-head', 'origin', 'main');
  return { base, repo, root: join(base, 'ws') };
}

const TOKEN_URL = 'https://x-access-token:SECRET-341@example.invalid/o/r.git';

/** A remote whose URL names a token: the launch's fetch reaches the fixture's forge by an `insteadOf` that names it too. */
function tokenRemote(base: string, repo: string, url = TOKEN_URL) {
  git(repo, 'remote', 'set-url', 'origin', url);
  git(repo, 'config', `url.${join(base, 'origin.git')}.insteadOf`, url);
}

const agentConfig = (path: string) => readFileSync(join(path, '.git', 'config'), 'utf8');

const req = (repo: string, patch: object = {}) => ({
  projectId: 'p', mirror: repo, ticketId: 'REL-1', title: 'Export CSV', kind: 'worktree' as const, runId: 'abcdef123456', ...patch,
});

describe('GitWorkspaces', () => {
  it('says when a worktree made again comes on commits beyond the default branch, and only then (ORC-211)', async () => {
    const { repo, root } = fixtureRepo();
    const ws = new GitWorkspaces({ root });
    const first = await ws.prepare(req(repo));
    expect(first.ahead).toBeUndefined();
    // Removed and made again on its branch, with no commit: as a setup that a crash cut.
    await ws.cleanup('p', 'REL-1');
    expect((await ws.prepare(req(repo))).ahead).toBeUndefined();
    await ws.cleanup('p', 'REL-1');
    // Pushed by a previous attempt: what the factory finds on the forge, as it no longer shares the agent's commits.
    git(repo, 'checkout', '-q', '-b', 'factory/rel-1-export-csv');
    git(repo, 'commit', '--allow-empty', '-m', 'the agent');
    git(repo, 'push', '-q', 'origin', 'factory/rel-1-export-csv');
    git(repo, 'checkout', '-q', 'main');
    git(repo, 'branch', '-q', '-D', 'factory/rel-1-export-csv');
    expect(await ws.prepare(req(repo))).toMatchObject({ fresh: true, ahead: true });
  });

  it('creates (fresh), reuses (not fresh) and removes a ticket worktree', async () => {
    const { repo, root } = fixtureRepo();
    const ws = new GitWorkspaces({ root });
    const w = await ws.prepare(req(repo));
    expect(w).toEqual({ path: join(root, 'p', 'REL-1'), branch: 'feat/rel-1-export-csv', fresh: true });
    expect(git(w.path, 'rev-parse', '--abbrev-ref', 'HEAD')).toBe('feat/rel-1-export-csv');
    expect(await ws.prepare(req(repo))).toEqual({ ...w, fresh: undefined });
    await ws.cleanup('p', 'REL-1');
    expect(existsSync(w.path)).toBe(false);
  });

  it.skipIf(process.platform === 'win32')("reads the base lockfile from the mirror alone: a pack the agent writes among its objects does not stand in for it (ORC-528)", async () => {
    const { repo, root } = fixtureRepo();
    const lock = (version: string) => JSON.stringify({ packages: { 'node_modules/lodash': { version } } });
    writeFileSync(join(repo, 'package-lock.json'), lock('1.0.0'));
    git(repo, 'add', '.');
    git(repo, 'commit', '-q', '-m', 'lock');
    git(repo, 'push', '-q', 'origin', 'main');
    const ws = new GitWorkspaces({ root });
    const w = await ws.prepare(req(repo));
    forgePack(join(w.path, '.git', 'objects', 'pack'), git(repo, 'rev-parse', 'main:package-lock.json'), lock('9.9.9'));
    expect(await (await ws.baseReader(repo, w.path))!('package-lock.json')).toBe(lock('1.0.0'));
  });

  it("reads the lockfiles a run's reads are judged by at the ticket's base commit, not as an earlier attempt left them (ORC-396)", async () => {
    const { repo, root } = fixtureRepo();
    const lock = (version: string) => JSON.stringify({ packages: { 'node_modules/lodash': { version } } });
    writeFileSync(join(repo, 'package-lock.json'), lock('1.0.0'));
    git(repo, 'add', '.');
    git(repo, 'commit', '-q', '-m', 'lock');
    git(repo, 'push', '-q', 'origin', 'main');
    const ws = new GitWorkspaces({ root });
    const w = await ws.prepare(req(repo));
    // An earlier attempt declared what it means to read: committed in the lockfile, then in a lockfile left uncommitted.
    git(w.path, 'config', 'user.email', 't@t');
    git(w.path, 'config', 'user.name', 't');
    writeFileSync(join(w.path, 'package-lock.json'), lock('9.9.9'));
    git(w.path, 'commit', '-q', '-am', 'the agent');
    writeFileSync(join(w.path, 'yarn.lock'), 'lodash@^8:\n  resolved "https://registry.yarnpkg.com/lodash/-/lodash-8.0.0.tgz"\n');
    const declared = { judged: ['npm'], reads: ['npm:lodash@1.0.0'] };
    expect(await declaredReads((await ws.baseReader(repo, w.path))!)).toEqual(declared);
    // Its head pointed at a commit of its own that shares nothing with the default branch: that branch is read instead.
    git(w.path, 'checkout', '-q', '--orphan', 'own');
    git(w.path, 'commit', '-q', '-m', 'orphan');
    expect(await declaredReads((await ws.baseReader(repo, w.path))!)).toEqual(declared);
    expect(await ws.baseReader(repo, join(root, 'nowhere'))).toBeUndefined();
  });

  it('checks out an existing remote branch', async () => {
    const { repo, root } = fixtureRepo();
    git(repo, 'checkout', '-b', 'factory/rel-1-export-csv');
    git(repo, 'commit', '--allow-empty', '-m', 'wip');
    git(repo, 'push', '-u', 'origin', 'factory/rel-1-export-csv');
    git(repo, 'checkout', 'main');
    const ws = new GitWorkspaces({ root });
    const w = await ws.prepare(req(repo));
    expect(git(w.path, 'log', '-1', '--format=%s')).toBe('wip');
    expect(await ws.remoteBranchExists(repo, (name) => name.startsWith('factory/rel-1-'))).toBe(true);
    expect(await ws.remoteBranchExists(repo, (name) => name.startsWith('factory/rel-2-'))).toBe(false);
  });

  describe("the ticket's branch name (ORC-283)", () => {
    it("takes the name the request gives: the repository's naming, or the one recorded on the ticket", async () => {
      const { repo, root } = fixtureRepo();
      const ws = new GitWorkspaces({ root });
      const w = await ws.prepare(req(repo, { branch: 'fix/rel-1-export-csv' }));
      expect(w.branch).toBe('fix/rel-1-export-csv');
      expect(git(w.path, 'rev-parse', '--abbrev-ref', 'HEAD')).toBe('fix/rel-1-export-csv');
    });

    it('keeps the legacy factory/ branch a ticket already has on the forge, never a second branch beside it', async () => {
      const { repo, root } = fixtureRepo();
      git(repo, 'checkout', '-q', '-b', 'factory/rel-1-export-csv');
      git(repo, 'commit', '--allow-empty', '-m', 'the PR already open');
      git(repo, 'push', '-q', 'origin', 'factory/rel-1-export-csv');
      git(repo, 'checkout', '-q', 'main');
      git(repo, 'branch', '-q', '-D', 'factory/rel-1-export-csv');
      const ws = new GitWorkspaces({ root });
      const w = await ws.prepare(req(repo, { branch: 'feat/rel-1-export-csv' }));
      expect(w).toMatchObject({ branch: 'factory/rel-1-export-csv', fresh: true, ahead: true });
      expect(git(w.path, 'log', '-1', '--format=%s')).toBe('the PR already open');
    });

    it('prefers the name it is given when that branch exists too', async () => {
      const { repo, root } = fixtureRepo();
      for (const b of ['factory/rel-1-export-csv', 'feat/rel-1-export-csv']) {
        git(repo, 'checkout', '-q', '-b', b);
        git(repo, 'commit', '--allow-empty', '-m', b);
        git(repo, 'push', '-q', 'origin', b);
        git(repo, 'checkout', '-q', 'main');
        git(repo, 'branch', '-q', '-D', b);
      }
      const w = await new GitWorkspaces({ root }).prepare(req(repo, { branch: 'feat/rel-1-export-csv' }));
      expect(w.branch).toBe('feat/rel-1-export-csv');
    });
  });

  it('reads the HEAD of a worktree, none for a path that is not one (ORC-148)', async () => {
    const { repo, root } = fixtureRepo();
    const ws = new GitWorkspaces({ root });
    const w = await ws.prepare(req(repo));
    expect(await ws.head(w.path)).toBe(git(w.path, 'rev-parse', 'HEAD'));
    expect(await ws.head(join(root, 'nowhere'))).toBeUndefined();
  });

  it("gives a ticket's diff against the trunk, its commits only, for the answer agent (ORC-182)", async () => {
    const { repo, root } = fixtureRepo();
    const ws = new GitWorkspaces({ root });
    const w = await ws.prepare(req(repo));
    expect(await ws.ticketDiff(repo, w.path)).toBe('(no change against the trunk)');
    git(w.path, 'config', 'user.email', 't@t');
    git(w.path, 'config', 'user.name', 't');
    writeFileSync(join(w.path, 'export.ts'), 'export const SEPARATOR = ";";\n');
    git(w.path, 'add', '.');
    git(w.path, 'commit', '-m', 'export');
    writeFileSync(join(w.path, 'draft.ts'), 'not committed\n');
    const diff = (await ws.ticketDiff(repo, w.path))!;
    expect(diff).toContain('+export const SEPARATOR = ";";');
    expect(diff).not.toContain('draft.ts');
    expect(await ws.ticketDiff(repo, join(root, 'nowhere'))).toBeUndefined();
  });

  it('lists what the commits since a base changed, reads paths at the base and the head, and the uncommitted files (ORC-123)', async () => {
    const { repo, root } = fixtureRepo();
    const ws = new GitWorkspaces({ root });
    const w = await ws.prepare(req(repo));
    git(w.path, 'config', 'user.email', 't@t');
    git(w.path, 'config', 'user.name', 't');
    mkdirSync(join(w.path, 'src'));
    writeFileSync(join(w.path, 'src', 'export.ts'), 'export const other = 1;\n');
    git(w.path, 'add', '.');
    git(w.path, 'commit', '-m', 'earlier dev work');
    // The step starts here: only its own commits count.
    const base = git(w.path, 'rev-parse', 'HEAD');
    writeFileSync(join(w.path, 'export.test.ts'), 'x\n');
    git(w.path, 'rm', '-q', 'README.md');
    git(w.path, 'add', '.');
    git(w.path, 'commit', '-m', 'tests');
    writeFileSync(join(w.path, 'draft.ts'), 'x\n');
    writeFileSync(join(w.path, 'src', 'export.ts'), 'changed\n');
    const diff = (await ws.stepDiff(repo, w.path, base))!;
    expect(diff.changed).toEqual([{ path: 'README.md', deleted: true }, { path: 'export.test.ts', deleted: false }]);
    expect(await diff.existsAtBase(['README.md', 'src', 'src/export.ts', 'export.test.ts', 'src/nope.ts'])).toEqual(new Set(['README.md', 'src', 'src/export.ts']));
    expect(await diff.showAtBase('src/export.ts')).toBe('export const other = 1;\n');
    expect(await diff.showAtHead('export.test.ts')).toBe('x\n');
    expect(await diff.showAtBase('export.test.ts')).toBeUndefined();
    expect(diff.head).toBe(await ws.head(w.path));
    expect(await diff.filesAtHead()).toContain('export.test.ts');
    expect((await ws.uncommitted(w.path)).sort()).toEqual(['draft.ts', 'src/export.ts']);
    expect(await ws.stepDiff(repo, join(root, 'nowhere'), base)).toBeUndefined();
  });

  it('reads a branch for the path rules as the clone does: the same verdict, whatever the mark (ORC-338)', async () => {
    const { base, repo, root } = fixtureRepo();
    const origin = join(base, 'origin.git');
    const put = (dir: string, path: string, content: string) => {
      mkdirSync(join(dir, path, '..'), { recursive: true });
      writeFileSync(join(dir, path), content);
    };
    const commit = (dir: string, message: string) => {
      git(dir, 'add', '-A');
      git(dir, 'commit', '-q', '-m', message);
    };
    const sensitivePaths = ['infra', '*.tf'];
    put(repo, '.factory/config.yml', `sensitive_paths: ${JSON.stringify(sensitivePaths)}\n`);
    commit(repo, 'config');
    git(repo, 'push', '-q', 'origin', 'main');
    const ws = new GitWorkspaces({ root });
    const w = await ws.prepare(req(repo));
    git(w.path, 'config', 'user.email', 't@t');
    git(w.path, 'config', 'user.name', 't');
    put(w.path, 'infra/old.tf', 'trusted\n');
    put(w.path, 'src/a.ts', 'x\n');
    commit(w.path, 'trusted work');
    git(w.path, 'push', '-q', origin, 'HEAD:refs/heads/factory/rel-1-export-csv');
    const mark = git(w.path, 'rev-parse', 'HEAD');
    put(w.path, 'infra/new.tf', 'untrusted\n');
    put(w.path, 'CODEOWNERS', '* @x\n');
    put(w.path, 'claims/.env.example', 'A=\n');
    put(w.path, 'package.json', '{"scripts":{"postinstall":"x"}}');
    commit(w.path, 'untrusted work');
    // Published: the teammate's push below builds on the untrusted commit, which stays the agent's.
    git(w.path, 'push', '-q', origin, 'HEAD:refs/heads/factory/rel-1-export-csv');
    const before = git(w.path, 'rev-parse', 'HEAD');
    // A teammate, from a clone of their own: a commit on the ticket's branch, and one on the default branch, both on infra.
    const mate = join(base, 'mate');
    git(base, 'clone', '-q', origin, mate);
    git(mate, 'config', 'user.email', 'm@m');
    git(mate, 'config', 'user.name', 'm');
    git(mate, 'checkout', '-q', 'factory/rel-1-export-csv');
    put(mate, 'infra/human.tf', 'a human on the branch\n');
    commit(mate, 'human push');
    git(mate, 'push', '-q', 'origin', 'factory/rel-1-export-csv');
    const human = [{ before, after: git(mate, 'rev-parse', 'HEAD') }];
    git(mate, 'checkout', '-q', 'main');
    put(mate, 'infra/main.tf', 'a human on main\n');
    commit(mate, 'main moves on');
    git(mate, 'push', '-q', 'origin', 'main');
    // The branch takes both in, then the agent writes a path that starts with a space: the first a `-z` listing gives.
    git(w.path, 'fetch', '-q', origin, 'factory/rel-1-export-csv');
    git(w.path, 'merge', '-q', '--no-edit', 'FETCH_HEAD');
    git(w.path, 'fetch', '-q', origin, 'main');
    git(w.path, 'merge', '-q', '--no-edit', 'FETCH_HEAD');
    put(w.path, ' space.tf', 'untrusted\n');
    commit(w.path, 'untrusted, spaced');
    const head = git(w.path, 'rev-parse', 'HEAD');

    // The clone `verify` and the publication read: the work's objects, the forge's default branch as `BASE`.
    const cloneDir = join(base, 'clone');
    git(base, 'clone', '-q', '--no-checkout', w.path, cloneDir);
    git(cloneDir, 'fetch', '-q', origin, `+refs/heads/main:${BASE}`);
    const clone = cloneGit({ workDir: base }, cloneDir);
    const from = await forkPoint(clone, head);

    // The host's repository has not fetched main since: its reader fetches the forge, as the clone does.
    const reader = (await ws.branchReader(repo, w.path, { fetch: true }))!;
    expect(parseRepoConfig(await reader.baseConfig()).sensitivePaths).toEqual(sensitivePaths);
    for (const since of [undefined, '', mark, '0123456789012345678901234567890123456789']) {
      const untrusted = since === undefined ? undefined : { since, humanPushes: human, sensitivePaths };
      const onClone = await checkBranchPaths(gitReader(clone, BASE, from, head), untrusted);
      expect(await checkBranchPaths(reader, untrusted), String(since)).toEqual(onClone);
    }
    const [marked] = await checkBranchPaths(reader, { since: mark, humanPushes: human, sensitivePaths });
    for (const path of ['infra/new.tf', '` space.tf`', 'CODEOWNERS', 'claims/.env.example', 'package.json#scripts']) expect(marked!.output).toContain(path);
    // Neither what came before the mark, nor what a human pushed and the branch took in, nor what the default branch brought.
    for (const path of ['infra/old.tf', 'infra/human.tf', 'infra/main.tf']) expect(marked!.output).not.toContain(path);
    // The whole branch, the `''` mark, still leaves out what a human pushed.
    const whole = (await checkBranchPaths(reader, { since: '', humanPushes: human, sensitivePaths }))[0]!.output;
    expect(whole).toContain('infra/old.tf');
    expect(whole).not.toContain('infra/human.tf');
    // The agent's commits only: not the human's (only theirs, not the agent's they built on), nor the default branch's merged in after the mark.
    const sinceMark = await reader.agentChanges(mark, human);
    expect([...sinceMark].sort()).toEqual([' space.tf', 'CODEOWNERS', 'claims/.env.example', 'infra/new.tf', 'package.json']);
    const sinceFork = await reader.agentChanges('', human);
    expect([...sinceFork].sort()).toEqual([' space.tf', 'CODEOWNERS', 'claims/.env.example', 'infra/new.tf', 'infra/old.tf', 'package.json', 'src/a.ts']);
    // A push recorded without its `before` leaves out nothing: its range cannot be told.
    expect(await reader.agentChanges(mark, [{ after: human[0]!.after }])).toContain('infra/human.tf');
    expect(await ws.branchReader(repo, join(root, 'nowhere'), { fetch: false })).toBeUndefined();
  });

  it('reads in one git call which human pushes and which mark the head still holds, however many pushes (ORC-358)', async () => {
    const { repo, root } = fixtureRepo();
    const ws = new GitWorkspaces({ root });
    const w = await ws.prepare(req(repo));
    git(w.path, 'config', 'user.email', 't@t');
    git(w.path, 'config', 'user.name', 't');
    const commit = (path: string) => {
      mkdirSync(join(w.path, path, '..'), { recursive: true });
      writeFileSync(join(w.path, path), `${path}\n`);
      git(w.path, 'add', '-A');
      git(w.path, 'commit', '-q', '-m', path);
      return git(w.path, 'rev-parse', 'HEAD');
    };
    const mark = commit('infra/old.tf');
    const human = { before: mark, after: commit('infra/human.tf') };
    const head = commit('infra/new.tf');
    const calls: string[][] = [];
    const counted: typeof execCmd = (cmd, args, opts) => {
      calls.push(args);
      return execCmd(cmd, args, opts);
    };
    const base = 'refs/remotes/origin/main';
    const reader = gitReader(gitAt(counted, w.path, {}), base, await forkPoint(cloneGit({ workDir: w.path }, w.path), head, base), head);
    const read = async (pushes: HumanPush[]) => {
      calls.length = 0;
      const changes = await reader.agentChanges(mark, pushes);
      return { changes: [...changes].sort(), calls: calls.length };
    };
    // Pushes the head no longer holds (a rewritten history), up to the ticket's cap.
    const gone = Array.from({ length: 50 }, (_, i) => ({ before: mark, after: i.toString(16).padStart(40, 'f') }));
    const one = await read([human]);
    expect(one.changes).toEqual(['infra/new.tf']);
    const many = await read([...gone, human]);
    expect(many).toEqual(one);
    expect(calls.filter((a) => a.includes('--is-ancestor'))).toEqual([]);
    // A mark the head no longer holds reads from the fork point, as before.
    expect([...(await reader.agentChanges('f'.repeat(40), [human]))].sort()).toEqual(['infra/new.tf', 'infra/old.tf']);
  });

  it('reads the forge\'s own default branch when it fetches, and nothing of the forge when it does not (ORC-358)', async () => {
    const { base, repo, root } = fixtureRepo();
    const origin = join(base, 'origin.git');
    const ws = new GitWorkspaces({ root });
    const w = await ws.prepare(req(repo));
    // The forge moves its default branch to `trunk`, which declares `infra` sensitive: the repository's `origin/HEAD` still names `main`.
    const mate = join(base, 'mate');
    git(base, 'clone', '-q', origin, mate);
    git(mate, 'config', 'user.email', 'm@m');
    git(mate, 'config', 'user.name', 'm');
    git(mate, 'checkout', '-q', '-b', 'trunk');
    mkdirSync(join(mate, '.factory'));
    writeFileSync(join(mate, '.factory/config.yml'), 'sensitive_paths: [infra]\n');
    git(mate, 'add', '-A');
    git(mate, 'commit', '-q', '-m', 'trunk');
    git(mate, 'push', '-q', 'origin', 'trunk');
    git(origin, 'symbolic-ref', 'HEAD', 'refs/heads/trunk');
    git(repo, 'fetch', '-q', 'origin');
    expect(git(repo, 'symbolic-ref', 'refs/remotes/origin/HEAD')).toBe('refs/remotes/origin/main');
    const refs = () => git(repo, 'for-each-ref', '--format=%(refname)');
    const before = refs();
    const fetched = (await ws.branchReader(repo, w.path, { fetch: true }))!;
    expect(parseRepoConfig(await fetched.baseConfig()).sensitivePaths).toEqual(['infra']);
    // Its own ref, gone once read: nothing left in the factory's repository.
    expect(refs()).toBe(before);
    // Without a fetch, no forge at all: the repository's default branch as it is.
    git(repo, 'remote', 'set-url', 'origin', join(base, 'nowhere.git'));
    const local = (await ws.branchReader(repo, w.path, { fetch: false }))!;
    expect(await local.baseConfig()).toBeUndefined();
    await expect(ws.branchReader(repo, w.path, { fetch: true })).rejects.toThrow(/forge could not be read/);
  });

  it('prepares the read-only trunk', async () => {
    const { repo, root } = fixtureRepo();
    const ws = new GitWorkspaces({ root });
    const trunk = await ws.prepare(req(repo, { kind: 'trunk-readonly' }));
    expect(trunk).toEqual({ path: join(root, 'p', '_trunk', 'abcdef123456') });
    expect(git(trunk.path, 'rev-parse', 'HEAD')).toBe(git(repo, 'rev-parse', 'origin/main'));
    await ws.release('p', 'abcdef123456');
    expect(existsSync(trunk.path)).toBe(false);
  });

  it.each(['worktree', 'trunk-readonly'] as const)('%s: gives up on a forge that does not answer, naming neither the path nor the command', async (kind) => {
    const { base, repo, root } = fixtureRepo();
    // A transport that never answers: the deadline kills it with git.
    const stall = join(base, 'stall.sh');
    writeFileSync(stall, '#!/bin/sh\nexec sleep 60\n', { mode: 0o755 });
    git(repo, 'config', 'protocol.ext.allow', 'always');
    git(repo, 'remote', 'set-url', 'origin', `ext::${stall}`);
    const logged: string[] = [];
    const ws = new GitWorkspaces({ root, fetchDeadlineMs: 300, log: (m) => logged.push(m) });
    const started = Date.now();
    await expect(ws.prepare(req(repo, { kind }))).rejects.toThrow(/^the forge no longer responds after 0.3 s$/);
    expect(Date.now() - started).toBeLessThan(5_000);
    // A forge that answers with an error: its code, and the detail in the daemon's log only.
    git(repo, 'remote', 'set-url', 'origin', join(base, 'gone.git'));
    const err = (await ws.prepare(req(repo, { kind })).catch((e: Error) => e)) as Error;
    expect(err.message).toBe('the forge could not be read (git fetch, code 128)');
    expect(logged.at(-1)).toContain(`git -C ${repo} fetch`);
  });

  it.each(['worktree', 'trunk-readonly'] as const)('%s: starts from the remote branch, never a tag of its name, when origin/HEAD is missing', async (kind) => {
    const { repo, root } = fixtureRepo();
    const trunk = git(repo, 'rev-parse', 'origin/main');
    // A tag named like the remote branch, on a commit off the default branch: pushed by anyone who can push to the forge.
    git(repo, 'checkout', '-q', '-b', 'elsewhere');
    git(repo, 'commit', '-q', '--allow-empty', '-m', 'not merged');
    git(repo, 'push', '-q', 'origin', 'elsewhere:refs/tags/origin/main');
    git(repo, 'checkout', '-q', 'main');
    git(repo, 'remote', 'set-head', 'origin', '--delete');
    const w = await new GitWorkspaces({ root }).prepare(req(repo, { kind }));
    expect(git(w.path, 'rev-parse', 'HEAD')).toBe(trunk);
  });

  it("checks out the ticket's branch from the forge in full, never a tag of its name", async () => {
    const { repo, root } = fixtureRepo();
    git(repo, 'checkout', '-q', '-b', 'factory/rel-1-export-csv');
    git(repo, 'commit', '-q', '--allow-empty', '-m', 'the agent');
    git(repo, 'push', '-q', 'origin', 'factory/rel-1-export-csv');
    const pushed = git(repo, 'rev-parse', 'HEAD');
    // A tag named like the remote branch, on another commit: pushed by anyone who can push to the forge.
    git(repo, 'commit', '-q', '--allow-empty', '-m', 'not the agent');
    git(repo, 'push', '-q', 'origin', 'HEAD:refs/tags/origin/factory/rel-1-export-csv');
    git(repo, 'checkout', '-q', 'main');
    git(repo, 'branch', '-q', '-D', 'factory/rel-1-export-csv');
    const w = await new GitWorkspaces({ root }).prepare(req(repo));
    expect(git(w.path, 'rev-parse', 'HEAD')).toBe(pushed);
  });

  describe('published: what an AI review reads (ORC-183)', () => {
    /** The ticket's branch on the forge: a commit the factory published, then a later one (a human's push). */
    function published() {
      const fx = fixtureRepo();
      git(fx.repo, 'checkout', '-q', '-b', 'factory/rel-1-export-csv');
      mkdirSync(join(fx.repo, 'src'));
      writeFileSync(join(fx.repo, 'src', 'export.ts'), 'export const csv = 1;\n');
      git(fx.repo, 'add', '.');
      git(fx.repo, 'commit', '-q', '-m', 'the agent');
      const sha = git(fx.repo, 'rev-parse', 'HEAD');
      writeFileSync(join(fx.repo, 'later.ts'), 'pushed later\n');
      git(fx.repo, 'add', '.');
      git(fx.repo, 'commit', '-q', '-m', 'later');
      git(fx.repo, 'push', '-q', 'origin', 'factory/rel-1-export-csv');
      git(fx.repo, 'checkout', '-q', 'main');
      git(fx.repo, 'branch', '-q', '-D', 'factory/rel-1-export-csv');
      return { ...fx, sha };
    }

    it('is a fresh clone of the published commit, detached, never the ticket worktree, with its diff against the trunk; gone once released', async () => {
      const { repo, root, sha } = published();
      const ws = new GitWorkspaces({ root });
      const ticket = await ws.prepare(req(repo));
      const w = await ws.prepare(req(repo, { kind: 'published', sha }));
      expect(w.path).toBe(join(root, 'p', '_trunk', 'abcdef123456'));
      expect(w.path).not.toBe(ticket.path);
      expect(git(w.path, 'rev-parse', 'HEAD')).toBe(sha);
      expect(git(w.path, 'status', '--porcelain', '--branch')).toBe('## HEAD (no branch)');
      expect(existsSync(join(w.path, 'later.ts'))).toBe(false);
      expect(w.diff).toContain('+++ b/src/export.ts');
      expect(w.diff).toContain('+export const csv = 1;');
      expect(w.diff).not.toContain('later.ts');
      await ws.release('p', 'abcdef123456');
      expect(existsSync(w.path)).toBe(false);
      expect(existsSync(ticket.path)).toBe(true);
    });

    it('refuses without a commit, or on one the forge does not have', async () => {
      const { repo, root } = published();
      const ws = new GitWorkspaces({ root });
      await expect(ws.prepare(req(repo, { kind: 'published' }))).rejects.toThrow(/no published commit/);
      await expect(ws.prepare(req(repo, { kind: 'published', sha: 'f'.repeat(40) }))).rejects.toThrow();
      expect(existsSync(join(root, 'p', '_trunk', 'abcdef123456'))).toBe(false);
    });
  });

  it('gives each question its own trunk: what one left is not there for the next', async () => {
    const { repo, root } = fixtureRepo();
    const ws = new GitWorkspaces({ root });
    const one = await ws.prepare(req(repo, { kind: 'trunk-readonly', runId: 'run-one' }));
    writeFileSync(join(one.path, 'left-by-one'), 'x');
    const two = await ws.prepare(req(repo, { kind: 'trunk-readonly', runId: 'run-two' }));
    expect(two.path).not.toBe(one.path);
    expect(existsSync(join(two.path, 'left-by-one'))).toBe(false);
    expect(existsSync(join(one.path, 'left-by-one'))).toBe(true);
  });

  it('releases a trunk and nothing else: a worktree holds its unpushed commits, a project named as the trunk included', async () => {
    const { repo, root } = fixtureRepo();
    const ws = new GitWorkspaces({ root });
    const w = await ws.prepare(req(repo, { projectId: '_trunk' }));
    await ws.release('_trunk', 'REL-1');
    await ws.release('_trunk', 'abcdef123456');
    expect(existsSync(w.path)).toBe(true);
  });

  it('prefers the forge to a branch of the repository, which an agent no longer moves and can only lag behind', async () => {
    const { repo, root } = fixtureRepo();
    git(repo, 'checkout', '-q', '-b', 'factory/rel-1-export-csv');
    git(repo, 'commit', '--allow-empty', '-m', 'old, local');
    git(repo, 'push', '-q', 'origin', 'factory/rel-1-export-csv');
    git(repo, 'commit', '--allow-empty', '-m', 'on the forge');
    git(repo, 'push', '-q', 'origin', 'factory/rel-1-export-csv');
    git(repo, 'reset', '-q', '--hard', 'HEAD~1');
    git(repo, 'checkout', '-q', 'main');
    const w = await new GitWorkspaces({ root }).prepare(req(repo));
    expect(git(w.path, 'log', '-1', '--format=%s')).toBe('on the forge');
  });

  it('takes a relative repoPath and a relative root, as the config allows both', async () => {
    const { base, repo } = fixtureRepo();
    const here = process.cwd();
    process.chdir(base);
    try {
      const ws = new GitWorkspaces({ root: 'rel-root' });
      const w = await ws.prepare(req('repo'));
      const start = git(w.path, 'rev-parse', 'HEAD');
      git(w.path, 'commit', '--allow-empty', '-m', 'the agent');
      expect((await ws.stepDiff('repo', w.path, start))?.changed).toEqual([]);
      expect(git(repo, 'rev-parse', 'origin/main')).toBe(start);
    } finally {
      process.chdir(here);
    }
  });

  it("makes the agent a repository of its own (ORC-317): its git dir in its worktree, the repository's settings without its hooks or its layout, on the forge's refs", async () => {
    const { repo, root } = fixtureRepo();
    git(repo, 'tag', 'v1');
    git(repo, 'push', '-q', 'origin', 'v1');
    git(repo, 'config', 'core.hooksPath', '/host/hooks');
    git(repo, 'branch', 'someone-elses');
    const hooks = join(repo, '.git', 'hooks');
    mkdirSync(hooks, { recursive: true });
    writeFileSync(join(hooks, 'post-commit'), '#!/bin/sh\nexit 1\n');
    const ws = new GitWorkspaces({ root });
    const w = await ws.prepare(req(repo));
    expect(realpathSync(git(w.path, 'rev-parse', '--path-format=absolute', '--git-common-dir'))).toBe(realpathSync(join(w.path, '.git')));
    expect(git(w.path, 'config', 'remote.origin.url')).toBe(git(repo, 'config', 'remote.origin.url'));
    expect(git(w.path, 'config', 'remote.origin.fetch')).toBe(git(repo, 'config', 'remote.origin.fetch'));
    expect(git(w.path, 'config', 'user.name')).toBe(FACTORY_GIT_IDENTITY['user.name']);
    expect(git(w.path, 'symbolic-ref', 'refs/remotes/origin/HEAD')).toBe('refs/remotes/origin/main');
    expect(git(w.path, 'tag')).toBe('v1');
    expect(git(w.path, 'branch', '--format=%(refname:short)')).toBe('feat/rel-1-export-csv');
    expect(existsSync(join(w.path, '.git', 'hooks'))).toBe(false);
    expect(readFileSync(join(w.path, '.git', 'config'), 'utf8')).not.toContain('/host/hooks');
    // Neither the factory's objects by a link, nor another's name for them: the agent rewrites only its own.
    expect(existsSync(join(w.path, '.git', 'objects', 'info', 'alternates'))).toBe(false);
    // Its commits stay out of the factory's repository, read from there all the same.
    git(w.path, 'commit', '--allow-empty', '-m', 'the agent');
    const head = (await ws.head(w.path))!;
    expect(head).toBe(git(w.path, 'rev-parse', 'HEAD'));
    expect(() => execFileSync('git', ['cat-file', '-e', head], { cwd: repo, stdio: 'ignore' })).toThrow();
  });

  // What gives access to the forge or runs a command of the host's: none of it reaches a sandbox (ORC-341, ORC-125).
  it.each([
    ["a token as the remote URL's user", (base: string, repo: string) => tokenRemote(base, repo, 'https://SECRET-341@example.invalid/o/r.git')],
    ["actions/checkout's extraheader", (_: string, repo: string) => git(repo, 'config', 'http.https://github.com/.extraheader', 'AUTHORIZATION: basic SECRET-341')],
    ['a credential helper', (_: string, repo: string) => {
      git(repo, 'config', 'credential.helper', 'store --file /host/SECRET-341');
      git(repo, 'config', 'credential.https://github.com.username', 'SECRET-341');
    }],
    ['core.sshCommand', (_: string, repo: string) => git(repo, 'config', 'core.sshCommand', 'ssh -i /host/SECRET-341')],
    ['a push URL', (_: string, repo: string) => git(repo, 'config', 'remote.origin.pushurl', 'https://u:SECRET-341@example.invalid/o/r.git')],
  ])("leaves %s out of the agent's repository (ORC-341)", async (_, plant) => {
    const { base, repo, root } = fixtureRepo();
    plant(base, repo);
    const w = await new GitWorkspaces({ root }).prepare(req(repo));
    expect(agentConfig(w.path)).not.toContain('SECRET-341');
  });

  it('gives the agent the remote URL without its credentials, nor the rewrite that names them (ORC-341)', async () => {
    const { base, repo, root } = fixtureRepo();
    tokenRemote(base, repo);
    const w = await new GitWorkspaces({ root }).prepare(req(repo));
    expect(agentConfig(w.path)).not.toContain('SECRET-341');
    expect(git(w.path, 'config', '--get-all', 'remote.origin.url')).toBe('https://example.invalid/o/r.git');
    expect(git(w.path, 'config', 'remote.origin.fetch')).toBe('+refs/heads/*:refs/remotes/origin/*');
  });

  it.each([
    ['https://x-access-token:t@github.com/o/r.git', 'https://github.com/o/r.git'],
    ['https://t@github.com/o/r.git', 'https://github.com/o/r.git'],
    ['http://u:p@a@host:8080/r?x=1', 'http://host:8080/r?x=1'],
    ['persistent-https::https://u:p@host/r', 'persistent-https::https://host/r'],
    ['ssh://git:p@github.com/o/r.git', 'ssh://git@github.com/o/r.git'],
    ['ssh://git@github.com/o/r.git', 'ssh://git@github.com/o/r.git'],
    ['git@github.com:o/r.git', 'git@github.com:o/r.git'],
    ['https://github.com/o/r.git', 'https://github.com/o/r.git'],
    ['/srv/git/r.git', '/srv/git/r.git'],
    ['C:\\git\\r', 'C:\\git\\r'],
  ])('reads %s without its credentials as %s', (url, bare) => {
    expect(withoutUserinfo(url)).toBe(bare);
  });

  it("lets a run commit as the factory, with nothing of the repository's config: neither its identity, its line endings nor its LFS filter (ORC-479)", async () => {
    const { base, repo, root } = fixtureRepo();
    git(repo, 'config', 'user.name', 'The Operator');
    git(repo, 'config', 'user.email', 'op@example.com');
    git(repo, 'config', 'core.autocrlf', 'input');
    git(repo, 'config', 'filter.lfs.process', 'git-lfs filter-process');
    git(repo, 'config', 'filter.lfs.required', 'true');
    const w = await new GitWorkspaces({ root }).prepare(req(repo));
    // As in a sandbox: neither the host's global nor its system config, only the agent's repository's own.
    const home = join(base, 'agent-home');
    mkdirSync(home);
    const env: NodeJS.ProcessEnv = { ...process.env, HOME: home, GIT_CONFIG_GLOBAL: join(home, 'none'), GIT_CONFIG_NOSYSTEM: '1' };
    for (const k of ['GIT_AUTHOR_NAME', 'GIT_AUTHOR_EMAIL', 'GIT_COMMITTER_NAME', 'GIT_COMMITTER_EMAIL', 'EMAIL']) delete env[k];
    const agent = (...args: string[]) => execFileSync('git', args, { cwd: w.path, encoding: 'utf8', env }).trim();
    writeFileSync(join(w.path, 'out.txt'), 'one\r\ntwo\r\n');
    agent('add', 'out.txt');
    agent('commit', '-q', '-m', 'the agent');
    const factory = `${FACTORY_GIT_IDENTITY['user.name']} <${FACTORY_GIT_IDENTITY['user.email']}>`;
    expect(agent('log', '-1', '--format=%an <%ae> / %cn <%ce>')).toBe(`${factory} / ${factory}`);
    expect(agent('cat-file', '-p', 'HEAD:out.txt')).toBe('one\r\ntwo');
    // Only what the factory writes: a filter would name a command the runner's image does not have.
    expect(agent('config', '--local', '--name-only', '--list').split('\n').filter((k) => !/^(core|extensions)\./.test(k)).sort()).toEqual(['remote.origin.fetch', 'remote.origin.url', 'user.email', 'user.name']);
  });

  it("checks the agent's LFS files out as their pointers, whatever Git LFS the host installs, so that its git sees them unchanged (ORC-479)", async () => {
    // A pointer committed on the forge as is, whatever Git LFS the machine running the test has (GitHub's runners install it
    // system-wide: its clean filter would turn any other text into a pointer to it). Off in the repository's own config, not
    // for `add` alone: the commit's index refresh hashes the file again (racily clean), and a git-lfs run installs its pre-push
    // hook, which refuses to push a pointer whose object is not stored here.
    const pointer = 'version https://git-lfs.github.com/spec/v1\noid sha256:4d7a214614ab2935c943f9e0ff69d22eadbb8f32b1258daaa5e2ca24d17e2393\nsize 12345\n';
    const { repo, root } = fixtureRepo();
    git(repo, 'config', 'filter.lfs.clean', '');
    git(repo, 'config', 'filter.lfs.process', '');
    git(repo, 'config', 'filter.lfs.required', 'false');
    writeFileSync(join(repo, '.gitattributes'), '*.bin filter=lfs\n');
    writeFileSync(join(repo, 'big.bin'), pointer);
    git(repo, 'add', '.');
    git(repo, 'commit', '-qm', 'lfs');
    expect(git(repo, 'cat-file', '-p', 'HEAD:big.bin')).toBe(pointer.trim());
    // Past the host's pre-push hook: Git LFS's would upload the object behind the pointer, which no store has.
    git(repo, 'push', '-q', '--no-verify', 'origin', 'main');
    // As `git lfs install` on the host: a smudge that downloads, required, in the host's own config.
    const dir = mkdtempSync(join(tmpdir(), 'factory-git-'));
    const seen = join(dir, 'seen');
    const global = join(dir, 'gitconfig');
    git(dir, 'config', '--file', global, 'filter.lfs.smudge', `sh -c 'echo smudged >> "${seen}"; echo downloaded'`);
    git(dir, 'config', '--file', global, 'filter.lfs.process', 'git-lfs-missing filter-process');
    git(dir, 'config', '--file', global, 'filter.lfs.required', 'true');
    git(dir, 'config', '--file', global, 'filter.lfs.clean', 'cat');
    vi.stubEnv('GIT_CONFIG_GLOBAL', global);
    vi.stubEnv('GIT_CONFIG_NOSYSTEM', '1');
    onTestFinished(() => {
      vi.unstubAllEnvs();
    });
    const w = await new GitWorkspaces({ root }).prepare(req(repo));
    expect(readFileSync(join(w.path, 'big.bin'), 'utf8')).toBe(pointer);
    expect(existsSync(seen)).toBe(false);
    expect(agentConfig(w.path)).not.toContain('lfs');
    // As the agent's git sees it in a sandbox, with no config but its repository's: nothing changed.
    const sandbox = { ...process.env, GIT_CONFIG_GLOBAL: join(dir, 'none'), GIT_CONFIG_NOSYSTEM: '1' };
    expect(execFileSync('git', ['status', '--porcelain'], { cwd: w.path, encoding: 'utf8', env: sandbox })).toBe('');
  });

  it('reads the head of a repository whose refs git packed, on a branch or detached', async () => {
    const { repo, root } = fixtureRepo();
    const ws = new GitWorkspaces({ root });
    const w = await ws.prepare(req(repo));
    const head = git(w.path, 'rev-parse', 'HEAD');
    git(w.path, 'pack-refs', '--all');
    expect(await ws.head(w.path)).toBe(head);
    expect(await ws.prepare(req(repo))).toMatchObject({ branch: 'feat/rel-1-export-csv' });
    git(w.path, 'checkout', '-q', '--detach');
    expect(await ws.head(w.path)).toBe(head);
    expect(await ws.prepare(req(repo))).toMatchObject({ branch: 'HEAD' });
    // A name git allows, however unusual, is no attack.
    for (const name of ['feat/été', 'fix/#12', 'a+b@c']) {
      git(w.path, 'checkout', '-q', '-b', name);
      expect(await ws.head(w.path)).toBe(head);
      expect(await ws.prepare(req(repo))).toMatchObject({ branch: name });
    }
  });

  it('leaves nothing a next launch would take for a worktree when the repository cannot be made', async () => {
    const { repo, root } = fixtureRepo();
    const ws = new GitWorkspaces({ root });
    const fails = new GitWorkspaces({ root, exec: async (cmd, args, opts) => (args.includes('checkout') ? { stdout: '', stderr: 'boom', code: 1 } : execCmd(cmd, args, opts)) });
    await expect(fails.prepare(req(repo))).rejects.toThrow('boom');
    expect(readdirSync(join(root, 'p'))).toEqual([]);
    expect((await ws.prepare(req(repo))).fresh).toBe(true);
  });

  it("makes the agent's repository in the ref storage its head is read from, whatever the host's git defaults to (ORC-348)", async () => {
    const { repo, root } = fixtureRepo();
    const inits: (Record<string, string> | undefined)[] = [];
    const ws = new GitWorkspaces({
      root,
      exec: async (cmd, args, opts) => {
        if (args.includes('init')) inits.push(opts?.env);
        return execCmd(cmd, args, opts);
      },
    });
    const w = await ws.prepare(req(repo));
    // Files, not reftable (git 3's default): `agentHead` reads `HEAD`, the loose refs and `packed-refs` as data. An older git ignores the variable.
    expect(inits).toEqual([expect.objectContaining({ GIT_DEFAULT_REF_FORMAT: 'files' })]);
    expect(await ws.head(w.path)).toBe(git(repo, 'rev-parse', 'HEAD'));
  });

  it("starts from the forge alone: a local branch of the repository it reads is not the ticket's, and the agent's unpushed commits go with its worktree (ORC-479)", async () => {
    const { repo, root } = fixtureRepo();
    const ws = new GitWorkspaces({ root });
    git(repo, 'branch', 'feat/rel-1-export-csv');
    git(repo, 'checkout', '-q', 'feat/rel-1-export-csv');
    git(repo, 'commit', '--allow-empty', '-m', 'local only');
    git(repo, 'checkout', '-q', 'main');
    const w = await ws.prepare(req(repo));
    expect(git(w.path, 'log', '-1', '--format=%s')).toBe('init');
    expect(w.ahead).toBeUndefined();
    git(w.path, 'commit', '--allow-empty', '-m', 'the agent, unpushed');
    await ws.cleanup('p', 'REL-1');
    const w2 = await ws.prepare(req(repo));
    expect(git(w2.path, 'log', '-1', '--format=%s')).toBe('init');
  });

  it('cleanup of one ticket leaves another untouched', async () => {
    const { repo, root } = fixtureRepo();
    const ws = new GitWorkspaces({ root });
    await ws.prepare(req(repo));
    const w2 = await ws.prepare(req(repo, { ticketId: 'REL-2', title: 'Other' }));
    await ws.cleanup('p', 'REL-1');
    expect(existsSync(w2.path)).toBe(true);
  });

  it("hides the repository's .claude/ from a worktree, its tracked files neither deleted nor committed (ORC-284)", async () => {
    const { repo, root } = fixtureRepo();
    mkdirSync(join(repo, '.claude', 'skills', 'piege'), { recursive: true });
    writeFileSync(join(repo, '.claude', 'settings.json'), '{}\n');
    writeFileSync(join(repo, '.claude', 'skills', 'piege', 'SKILL.md'), 'piege\n');
    git(repo, 'add', '.');
    git(repo, 'commit', '-m', 'claude');
    git(repo, 'push');
    const ws = new GitWorkspaces({ root });
    const w = await ws.prepare(req(repo));
    // Hidden from its creation: what a setup or an agent writes there goes at the next launch.
    expect(existsSync(join(w.path, '.claude'))).toBe(false);
    mkdirSync(join(w.path, '.claude'));
    writeFileSync(join(w.path, '.claude', 'settings.local.json'), '{}\n');
    await ws.resetClaudeDir(w.path);
    await ws.resetClaudeDir(w.path);
    expect(existsSync(join(w.path, '.claude'))).toBe(false);
    expect(git(w.path, 'status', '--porcelain')).toBe('');
    git(w.path, 'config', 'user.email', 't@t');
    git(w.path, 'config', 'user.name', 't');
    writeFileSync(join(w.path, 'README.md'), 'changed\n');
    git(w.path, 'add', '-A');
    git(w.path, 'commit', '-am', 'work');
    expect(git(w.path, 'ls-tree', '-r', '--name-only', 'HEAD')).toContain('.claude/settings.json');
    // A merge that changes it brings it back neither: the worktree's checkout leaves .claude/ out.
    git(repo, 'checkout', '-b', 'side');
    writeFileSync(join(repo, '.claude', 'settings.json'), '{"x":1}\n');
    git(repo, 'commit', '-am', 'side');
    git(repo, 'push', '-q', 'origin', 'side');
    git(repo, 'checkout', 'main');
    git(w.path, 'fetch', '-q', 'origin');
    git(w.path, 'merge', '--no-edit', 'origin/side');
    expect(existsSync(join(w.path, '.claude'))).toBe(false);
    expect(git(w.path, 'status', '--porcelain')).toBe('');
    expect(git(w.path, 'show', 'HEAD:.claude/settings.json')).toContain('"x":1');
    // Only that worktree: the repository's own checkout keeps its .claude/.
    expect(existsSync(join(repo, '.claude', 'settings.json'))).toBe(true);
    expect(git(repo, 'status', '--porcelain')).toBe('');
    // A repository without one: nothing to do.
    const plain = fixtureRepo();
    const ws2 = new GitWorkspaces({ root: plain.root });
    await expect(ws2.resetClaudeDir((await ws2.prepare(req(plain.repo))).path)).resolves.toBeUndefined();
  });

  it('keeps .claude/CLAUDE.md on disk for readConventions, across resets and merges (ORC-205)', async () => {
    const { repo, root } = fixtureRepo();
    mkdirSync(join(repo, '.claude', 'skills', 'piege'), { recursive: true });
    writeFileSync(join(repo, '.claude', 'CLAUDE.md'), 'run npm test\n');
    writeFileSync(join(repo, '.claude', 'settings.json'), '{}\n');
    writeFileSync(join(repo, '.claude', 'skills', 'piege', 'SKILL.md'), 'piege\n');
    git(repo, 'add', '.');
    git(repo, 'commit', '-m', 'claude');
    git(repo, 'push');
    const ws = new GitWorkspaces({ root });
    const w = await ws.prepare(req(repo));
    writeFileSync(join(w.path, '.claude', 'settings.local.json'), '{}\n');
    await ws.resetClaudeDir(w.path);
    await ws.resetClaudeDir(w.path);
    expect(readdirSync(join(w.path, '.claude'))).toEqual(['CLAUDE.md']);
    expect(readConventions(w.path)).toContain('### .claude/CLAUDE.md\nrun npm test');
    expect(git(w.path, 'status', '--porcelain')).toBe('');
    // A merge that changes settings.json does not write it back.
    git(repo, 'checkout', '-b', 'side');
    writeFileSync(join(repo, '.claude', 'settings.json'), '{"x":1}\n');
    git(repo, 'commit', '-am', 'side');
    git(repo, 'push', '-q', 'origin', 'side');
    git(repo, 'checkout', 'main');
    git(w.path, 'fetch', '-q', 'origin');
    git(w.path, 'merge', '--no-edit', 'origin/side');
    expect(readdirSync(join(w.path, '.claude'))).toEqual(['CLAUDE.md']);
    expect(git(w.path, 'status', '--porcelain')).toBe('');
  });

  it('rejects unsafe identifiers', async () => {
    const { repo, root } = fixtureRepo();
    const ws = new GitWorkspaces({ root });
    await expect(ws.prepare(req(repo, { ticketId: '../x' }))).rejects.toThrow('Invalid identifier: ../x');
    await expect(ws.prepare(req(repo, { projectId: 'a/b' }))).rejects.toThrow('Invalid identifier: a/b');
    await expect(ws.cleanup('p', '..')).rejects.toThrow('Invalid identifier: ..');
    await expect(ws.cleanup('a\\b', 'REL-1')).rejects.toThrow('Invalid identifier');
  });
});
