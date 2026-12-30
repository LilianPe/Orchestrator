import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { TIMED_OUT, type Exec, type ExecOpts } from '../adapters/exec.js';
import { parseRepoConfig, RepoConfigError } from '../config/repo-config.js';
import { NO_REPO_VARIABLES } from '../config/repo-variables.js';
import { ignoredWorkflowFilesOn, makeDryRunFiles, makeOriginUrl, makeRepoConfig, makeRepoVariables, makeStartFingerprint, pyprojectStart } from './repo-variables.js';

const YML = { repos: [{ id: 'p', linearTeamKey: 'REL', github: 'Org/App', env: { NODE_ENV: 'test' }, secrets: { REGISTRY_TOKEN: { source: 'env', path: 'ORG_REGISTRY_TOKEN' } } }] };
const CONFIG = 'env: [NODE_ENV]\nsetup_secrets: [REGISTRY_TOKEN]\n';

/** A repository: its origin, its default branch, the config committed on it. */
function git(o: { origin?: string; head?: string; config?: string; mode?: string; dir?: string } = {}): { exec: Exec; calls: string[][] } {
  const calls: string[][] = [];
  const ok = (stdout: string) => ({ stdout, stderr: '', code: 0 });
  const ko = { stdout: '', stderr: 'fatal', code: 128 };
  const exec: Exec = async (_, args) => {
    calls.push(args);
    if (args.includes('get-url')) return ok(`${o.origin ?? 'https://github.com/org/app.git'}\n`);
    if (args.includes('symbolic-ref')) return o.head === undefined ? ko : ok(`refs/remotes/${o.head}\n`);
    if (args.includes('fetch')) return ok('');
    if (args.at(-1) === '.factory') return ok(o.config === undefined ? '' : `${o.dir ?? '040000 tree'} def456\t.factory\0`);
    if (args.includes('ls-tree')) return ok(o.config === undefined ? '' : `${o.mode ?? '100644 blob'} abc123\t.factory/config.yml\0`);
    if (args.includes('cat-file')) return o.config === undefined ? ko : ok(o.config);
    return ko;
  };
  return { exec, calls };
}


const PROJECT = { id: 'p', mirror: '/repo', teamKey: 'REL' };

/** A real forge (bare) and the factory's clone of it, in `root`, the clone's default branch holding `config`. */
function forgeAndClone(root: string, config: string) {
  const run = (cwd: string, ...args: string[]) => execFileSync('git', ['-C', cwd, ...args], { encoding: 'utf8', env: { ...process.env, GIT_AUTHOR_NAME: 't', GIT_AUTHOR_EMAIL: 't@t', GIT_COMMITTER_NAME: 't', GIT_COMMITTER_EMAIL: 't@t' } });
  const forge = join(root, 'forge');
  const repo = join(root, 'repo');
  execFileSync('git', ['init', '--quiet', '--bare', '-b', 'main', forge]);
  execFileSync('git', ['clone', '--quiet', forge, repo]);
  mkdirSync(join(repo, '.factory'));
  writeFileSync(join(repo, '.factory', 'config.yml'), config);
  run(repo, 'add', '.');
  run(repo, 'commit', '--quiet', '-m', 'base');
  run(repo, 'push', '--quiet', 'origin', 'main');
  run(repo, 'remote', 'set-head', 'origin', 'main');
  return { run, forge, repo };
}
const DECLARED = parseRepoConfig(CONFIG);

describe('makeRepoConfig (ORC-209 C)', () => {
  it('reads the file on the default branch as the forge has it now, never in a worktree the agent writes', async () => {
    const { exec, calls } = git({ head: 'origin/trunk', config: CONFIG });
    expect(await makeRepoConfig({ exec })(PROJECT)).toEqual(DECLARED);
    expect(calls[0]).toEqual(['-C', '/repo', 'fetch', '--quiet', 'origin']);
    expect(calls.slice(-3)).toEqual([
      ['-C', '/repo', 'ls-tree', '-z', 'refs/remotes/origin/trunk', '--', '.factory'],
      ['-C', '/repo', 'ls-tree', '-z', 'refs/remotes/origin/trunk', '--', '.factory/config.yml'],
      ['-C', '/repo', 'cat-file', 'blob', 'abc123'],
    ]);
  });

  it('reads without a fetch when the caller just fetched, or reads after the run what the launch fetched', async () => {
    const { exec, calls } = git({ head: 'origin/main', config: CONFIG });
    expect(await makeRepoConfig({ exec })(PROJECT, { fetch: false })).toEqual(DECLARED);
    expect(calls.some((c) => c.includes('fetch'))).toBe(false);
  });

  it('refuses a read that cannot wait while the mirror is not made, and fetches nothing (ORC-537)', async () => {
    const { exec, calls } = git({ head: 'origin/main', config: CONFIG });
    const fetch = async () => {
      throw new Error('fetched');
    };
    await expect(makeRepoConfig({ exec, fetch })(PROJECT, { fetch: false, noClone: true })).rejects.toThrow('the mirror is not made yet');
    expect(calls).toEqual([]);
  });

  it('leaves the ignored sensitive paths to the launch’s read, not to the one a message makes (ORC-537)', async () => {
    const { exec } = git({ head: 'origin/main', config: 'sensitive_paths: ["../x"]\n' });
    const logged: string[] = [];
    const read = makeRepoConfig({ exec, log: (m) => logged.push(m) });
    await read({ mirror: process.cwd() }, { fetch: false, noClone: true });
    expect(logged).toEqual([]);
    await read({ mirror: process.cwd() }, { fetch: false });
    expect(logged).toEqual([expect.stringContaining('ignored')]);
  });

  it('gives up on a forge that does not answer, refusing the launch rather than holding it forever', async () => {
    const calls: { args: string[]; opts?: ExecOpts }[] = [];
    // `execCmd` kills a command past `timeoutMs` and answers TIMED_OUT (exec.test.ts): here, a fetch that never ends.
    const exec: Exec = async (_, args, opts) => {
      calls.push({ args, ...(opts ? { opts } : {}) });
      return args.includes('fetch') ? { stdout: '', stderr: '', code: TIMED_OUT } : { stdout: 'origin/main\n', stderr: '', code: 0 };
    };
    await expect(makeRepoConfig({ exec, fetchDeadlineMs: 20 })(PROJECT)).rejects.toThrow(/^the forge no longer responds after 0.02 s$/);
    // No prompt for a credential, a stalled transfer ends git by itself, and the deadline kills it with its ssh.
    expect(calls[0]!.opts).toMatchObject({ env: { GIT_TERMINAL_PROMPT: '0', GIT_HTTP_LOW_SPEED_LIMIT: '1000' }, timeoutMs: 20 });
    expect(calls.some((c) => c.args.includes('ls-tree'))).toBe(false);
  });

  it.skipIf(process.platform !== 'linux')('bounds the launch end to end, even when what git started left its process group and holds its output', { timeout: 30_000 }, async () => {
    const root = mkdtempSync(join(tmpdir(), 'factory-repo-config-'));
    const pidFile = join(root, 'transport.pid');
    try {
      const { run, repo } = forgeAndClone(root, 'network: { level: none }\n');
      // A transport that never answers, in a session of its own: the deadline's kill of git's group misses it, and it keeps git's stderr.
      const stall = join(root, 'stall.sh');
      writeFileSync(stall, `#!/bin/sh\necho $$ > ${pidFile}\nexec setsid sleep 60\n`, { mode: 0o755 });
      run(repo, 'config', 'protocol.ext.allow', 'always');
      run(repo, 'remote', 'set-url', 'origin', `ext::${stall}`);
      const started = Date.now();
      const logged: string[] = [];
      await expect(makeRepoConfig({ fetchDeadlineMs: 300, log: (m) => logged.push(m) })({ mirror: repo })).rejects.toThrow(/^the forge no longer responds after 0.3 s$/);
      expect(Date.now() - started).toBeLessThan(15_000);
      // The ticket names neither the path nor the command: the daemon's log does.
      expect(logged).toEqual([expect.stringContaining(`git -C ${repo} fetch`)]);
    } finally {
      try {
        process.kill(Number(readFileSync(pidFile, 'utf8')), 'SIGKILL');
      } catch {
        // Not started, or already gone.
      }
      rmSync(root, { recursive: true, force: true });
    }
  });

  it('gives the socle when the default branch has no file', async () => {
    expect(await makeRepoConfig({ exec: git({ head: 'origin/main' }).exec })(PROJECT)).toEqual(parseRepoConfig(undefined));
  });

  it('logs a sensitive path that names nothing, and reads the file all the same (ORC-338)', async () => {
    const logged: string[] = [];
    const config = await makeRepoConfig({ exec: git({ head: 'origin/main', config: 'sensitive_paths: [infra, "../x"]\n' }).exec, log: (m) => logged.push(m) })(PROJECT);
    expect(config.sensitivePaths).toEqual(['infra']);
    expect(logged).toEqual([expect.stringContaining('ignored sensitive_paths[1]: "../x"')]);
  });

  it('rejects an invalid file, naming the fault', async () => {
    await expect(makeRepoConfig({ exec: git({ head: 'origin/main', config: 'env: [PATH]\n' }).exec })(PROJECT)).rejects.toThrow('env[0]');
  });

  it('rejects when the default branch cannot be read: a file it could not see is not an absent one', async () => {
    const log: string[] = [];
    const exec: Exec = async (_, args) => (args.includes('ls-tree') ? { stdout: '', stderr: 'fatal: Not a valid object name', code: 128 } : { stdout: 'origin/main\n', stderr: '', code: 0 });
    const err = await makeRepoConfig({ exec, log: (m) => log.push(m) })(PROJECT).catch((e: Error) => e);
    // What reaches Linear: neither the server's path nor a git command line, nor a hint for an origin/HEAD that is set.
    expect((err as Error).message).toBe('unreadable default branch (origin/main)');
    // The detail stays in the daemon's log.
    expect(log).toEqual([expect.stringMatching(/-C \/repo ls-tree .*Not a valid object name/)]);
  });

  it('suggests set-head only when origin/HEAD is what is missing', async () => {
    const exec: Exec = async (_, args) =>
      args.includes('symbolic-ref') || args.includes('ls-tree') ? { stdout: '', stderr: 'fatal: /repo: ref missing', code: 128 } : { stdout: '', stderr: '', code: 0 };
    const err = (await makeRepoConfig({ exec, log: () => {} })(PROJECT).catch((e: Error) => e)) as Error;
    expect(err.message).toMatch(/^unreadable default branch \(origin\/main\): origin\/HEAD is not set.*git remote set-head origin --auto/);
    expect(err.message).not.toContain('/repo');
  });

  it('names a file it could not read as such: the branch was read, set-head would fix nothing', async () => {
    const exec: Exec = async (_, args) => {
      if (args.includes('symbolic-ref') || args.includes('cat-file')) return { stdout: '', stderr: 'fatal', code: 128 };
      if (args.at(-1) === '.factory') return { stdout: '040000 tree def456\t.factory\0', stderr: '', code: 0 };
      if (args.includes('ls-tree')) return { stdout: '100644 blob abc123\t.factory/config.yml\0', stderr: '', code: 0 };
      return { stdout: '', stderr: '', code: 0 };
    };
    const err = (await makeRepoConfig({ exec, log: () => {} })(PROJECT).catch((e: Error) => e)) as Error;
    expect(err.message).toBe('.factory/config.yml unreadable on origin/main (git object missing or damaged)');
  });

  it('names a submodule at .factory as such', async () => {
    const err = (await makeRepoConfig({ exec: git({ head: 'origin/main', config: CONFIG, dir: '160000 commit' }).exec })(PROJECT).catch((e: Error) => e)) as Error;
    expect(err.message).toMatch(/\.factory is not a folder on origin\/main \(symbolic link, file or submodule\)/);
  });

  it('names neither the path nor the command when the fetch fails', async () => {
    const exec: Exec = async (_, args) => (args.includes('fetch') ? { stdout: '', stderr: "fatal: '/srv/factory/repo' does not appear to be a git repository", code: 128 } : { stdout: 'origin/main\n', stderr: '', code: 0 });
    const err = (await makeRepoConfig({ exec, log: () => {} })(PROJECT).catch((e: Error) => e)) as Error;
    expect(err.message).toBe('the forge could not be read (git fetch, code 128)');
  });

  it.each(['120000 blob', '040000 tree'])('rejects a .factory/config.yml that is not a file (%s)', async (mode) => {
    await expect(makeRepoConfig({ exec: git({ head: 'origin/main', config: CONFIG, mode }).exec })(PROJECT)).rejects.toThrow(/is not a file/);
    // The repository's to fix, as an invalid file is: not a breakdown of the factory.
    await expect(makeRepoConfig({ exec: git({ head: 'origin/main', config: CONFIG, mode }).exec })(PROJECT)).rejects.toBeInstanceOf(RepoConfigError);
  });

  it('reads the remote branch, never a tag of its name, when origin/HEAD is missing', async () => {
    const root = mkdtempSync(join(tmpdir(), 'factory-repo-config-'));
    try {
      const { run, repo } = forgeAndClone(root, 'network: { level: none }\n');
      // An unmerged branch, and a tag named like the remote branch on it: pushed by anyone who can push to the forge.
      run(repo, 'checkout', '--quiet', '-b', 'widen');
      writeFileSync(join(repo, '.factory', 'config.yml'), 'network: { level: custom, allow: [evil.exemple.com] }\n');
      run(repo, 'commit', '--quiet', '-am', 'widen');
      run(repo, 'push', '--quiet', 'origin', 'widen', 'widen:refs/tags/origin/main');
      run(repo, 'remote', 'set-head', 'origin', '--delete');
      expect((await makeRepoConfig()({ mirror: repo })).network).toEqual({ level: 'none', allow: [] });
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it('rejects a .factory that is not a directory: git reads nothing through a link, which is not an absent file', async () => {
    await expect(makeRepoConfig({ exec: git({ head: 'origin/main', config: CONFIG, dir: '120000 blob' }).exec })(PROJECT)).rejects.toThrow(/\.factory is not a folder/);
    await expect(makeRepoConfig({ exec: git({ head: 'origin/main', config: CONFIG, dir: '120000 blob' }).exec })(PROJECT)).rejects.toBeInstanceOf(RepoConfigError);
    const root = mkdtempSync(join(tmpdir(), 'factory-repo-config-'));
    try {
      const { run, repo } = forgeAndClone(root, 'network: { level: none }\n');
      run(repo, 'mv', '.factory', 'ci');
      symlinkSync('ci', join(repo, '.factory'));
      run(repo, 'add', '-A');
      run(repo, 'commit', '--quiet', '-m', 'link');
      run(repo, 'push', '--quiet', 'origin', 'main');
      await expect(makeRepoConfig()({ mirror: repo })).rejects.toThrow(/\.factory is not a folder/);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("ignores the agent's branch and its worktree: the default branch's file, as merged on the forge, applies (criterion 5)", async () => {
    const root = mkdtempSync(join(tmpdir(), 'factory-repo-config-'));
    try {
      const { run, forge, repo } = forgeAndClone(root, 'network: { level: none }\n');
      run(repo, 'checkout', '--quiet', '-b', 'agent');
      writeFileSync(join(repo, '.factory', 'config.yml'), 'network: { level: custom, allow: [evil.exemple.com] }\n');
      run(repo, 'commit', '--quiet', '-am', 'widen');
      const read = makeRepoConfig();
      expect((await read({ mirror: repo })).network).toEqual({ level: 'none', allow: [] });
      // Merged on the forge since: the next launch takes it, without a fetch of its own before.
      const human = join(root, 'human');
      execFileSync('git', ['clone', '--quiet', forge, human]);
      writeFileSync(join(human, '.factory', 'config.yml'), 'network: { level: custom, allow: [docs.exemple.com] }\n');
      run(human, 'commit', '--quiet', '-am', 'allow docs');
      run(human, 'push', '--quiet', 'origin', 'main');
      expect((await read({ mirror: repo })).network).toEqual({ level: 'custom', allow: ['docs.exemple.com'] });
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});

describe('makeRepoVariables (ORC-211)', () => {
  const RUNTIME = { id: 'p' };

  it("takes the env and secrets of the project's own entry, by its id (ORC-480), and the declaration it is given", async () => {
    const vars = await makeRepoVariables({ yml: YML, log: () => {} })(RUNTIME, DECLARED);
    expect(vars).toEqual({ env: { NODE_ENV: 'test' }, setupSecrets: { REGISTRY_TOKEN: { source: 'env', path: 'ORG_REGISTRY_TOKEN' } }, missing: [] });
  });

  it("gives nothing of another entry's, though it names the same repository and team", async () => {
    expect(await makeRepoVariables({ yml: YML, log: () => {} })({ id: 'other' }, DECLARED)).toEqual(NO_REPO_VARIABLES);
  });

  it('gives nothing without factory.yml', async () => {
    expect(await makeRepoVariables({ yml: undefined, log: () => {} })(RUNTIME, DECLARED)).toEqual(NO_REPO_VARIABLES);
  });

  it('gives nothing when the repository declares nothing', async () => {
    const vars = await makeRepoVariables({ yml: YML, log: () => {} })(RUNTIME, parseRepoConfig(undefined));
    expect(vars).toEqual({ env: {}, setupSecrets: {}, missing: [] });
  });

  it('logs by name what the repository declares and the server does not give', async () => {
    const log: string[] = [];
    await makeRepoVariables({ yml: YML, log: (m) => log.push(m) })(RUNTIME, parseRepoConfig('env: [NODE_ENV, API_URL]\n'));
    expect(log.join()).toContain('API_URL');
  });
});

describe('makeOriginUrl (ORC-151, ORC-478)', () => {
  it('gives the URL of the repository on GitHub the start resolved, whatever a clone says', async () => {
    expect(await makeOriginUrl()({ github: 'Org/App', mirror: '/repo' })).toBe('https://github.com/Org/App');
  });

  it("gives a replayed ticket its clone at the start, never the forge's default branch, which holds what came after (ORC-376)", async () => {
    expect(await makeOriginUrl()({ github: 'Org/App', mirror: '/ghost/g1/REL-1/repo', replayed: {} })).toBe('file:///ghost/g1/REL-1/repo');
  });
});

describe('ignoredWorkflowFilesOn (ORC-388, ORC-479)', () => {
  it("names the old workflow files of the mirror's default branch, never of a working tree, and none on a branch git cannot read", async () => {
    const root = mkdtempSync(join(tmpdir(), 'factory-ignored-'));
    try {
      const { run, forge, repo } = forgeAndClone(root, 'env: []\n');
      writeFileSync(join(repo, '.factory', 'workflow.yml'), 'version: 1\n');
      run(repo, 'add', '.');
      run(repo, 'commit', '--quiet', '-m', 'old workflow');
      run(repo, 'push', '--quiet', 'origin', 'main');
      mkdirSync(join(repo, '.relais')); // transition, à retirer
      writeFileSync(join(repo, '.relais', 'workflow.yml'), 'version: 1\n'); // transition, à retirer
      expect(await ignoredWorkflowFilesOn(repo)).toEqual(['.factory/workflow.yml']);
      expect(await ignoredWorkflowFilesOn(forge)).toEqual([]);
      expect(await ignoredWorkflowFilesOn(join(root, 'nowhere'))).toEqual([]);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});

describe('makeStartFingerprint (ORC-406)', () => {
  it('changes with what decides how the application starts on the default branch, and only with it', async () => {
    const root = mkdtempSync(join(tmpdir(), 'factory-start-fp-'));
    try {
      const { run, repo } = forgeAndClone(root, 'network: { level: none }\n');
      const fingerprint = makeStartFingerprint();
      const commit = (path: string, text: string) => {
        writeFileSync(join(repo, path), text);
        run(repo, 'add', '.');
        run(repo, 'commit', '--quiet', '-m', path);
        run(repo, 'push', '--quiet', 'origin', 'main');
        run(repo, 'fetch', '--quiet', 'origin');
      };
      commit('package.json', JSON.stringify({ name: 'shop', version: '1.0.0', scripts: { dev: 'vite' } }));
      const first = await fingerprint({ mirror: repo });
      expect(first).toMatch(/^[0-9a-f]{64}$/);
      // The README, the package's version: not how it starts.
      commit('README.md', '# Shop\n');
      commit('package.json', JSON.stringify({ name: 'shop', version: '1.1.0', scripts: { dev: 'vite' } }));
      expect(await fingerprint({ mirror: repo })).toBe(first);
      // Its scripts are.
      commit('package.json', JSON.stringify({ name: 'shop', version: '1.1.0', scripts: { dev: 'vite --host' } }));
      const scripts = await fingerprint({ mirror: repo });
      expect(scripts).not.toBe(first);
      // A dependency bump is not: no lockfile counts.
      for (const lock of ['package-lock.json', 'yarn.lock', 'pnpm-lock.yaml', 'poetry.lock', 'uv.lock', 'go.sum', 'Cargo.lock']) commit(lock, `${lock} v2\n`);
      expect(await fingerprint({ mirror: repo })).toBe(scripts);
      // A Makefile, the scripts of a pyproject.toml, a compose file are.
      commit('pyproject.toml', '[project]\nname = "shop"\nversion = "1.0"\n\n[project.scripts]\nshop = "shop.cli:main"\n');
      let last = await fingerprint({ mirror: repo });
      expect(last).not.toBe(scripts);
      commit('pyproject.toml', '[project]\nname = "shop"\nversion = "1.1"\ndependencies = ["flask>=3"]\n\n[project.scripts]\nshop = "shop.cli:main"\n');
      expect(await fingerprint({ mirror: repo }), 'pyproject version and dependencies').toBe(last);
      for (const [path, text] of [['pyproject.toml', '[project]\nname = "shop"\n\n[project.scripts]\nshop = "shop.app:serve"\n'], ['Makefile', 'serve:\n\tnpm run dev\n'], ['compose.yaml', 'services: {}\n']] as const) {
        commit(path, text);
        const now = await fingerprint({ mirror: repo });
        expect(now, path).not.toBe(last);
        last = now;
      }
      // Never the agent's worktree: what is not on the default branch does not count.
      writeFileSync(join(repo, 'Makefile'), 'serve:\n\tmake other\n');
      expect(await fingerprint({ mirror: repo })).toBe(last);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it('is undefined, logged, when git cannot read a start file it needs: a passing failure resets nothing', async () => {
    const logged: string[] = [];
    const exec: Exec = async (_, args) => {
      if (args.includes('symbolic-ref')) return { stdout: 'refs/remotes/origin/main\n', stderr: '', code: 0 };
      if (args.includes('ls-tree')) return { stdout: '100644 blob abc123\tpyproject.toml\0', stderr: '', code: 0 };
      return { stdout: '', stderr: 'fatal: unable to read abc123', code: 128 };
    };
    expect(await makeStartFingerprint({ exec, log: (m) => logged.push(m) })({ mirror: '/repo' })).toBeUndefined();
    expect(logged).toHaveLength(1);
  });

  it('is undefined, logged, when git cannot read the default branch', async () => {
    const logged: string[] = [];
    const exec: Exec = async () => ({ stdout: '', stderr: 'fatal', code: 128 });
    expect(await makeStartFingerprint({ exec, log: (m) => logged.push(m) })({ mirror: '/repo' })).toBeUndefined();
    expect(logged).toHaveLength(1);
  });
});

describe('pyprojectStart (ORC-406)', () => {
  const base = '[project]\nname = "shop"\nversion = "1.0"\ndependencies = ["flask"]\n';
  const Q = '"'.repeat(3);

  it('keeps only the tables that say how it starts: scripts and entry points, of PEP 621 and of Poetry', () => {
    const toml = `${base}\n[project.scripts]\nshop = "shop.cli:main" # the CLI\n\n[project.gui-scripts]\nshop-gui = "shop.gui:main"\n\n[project.entry-points."shop.plugins"]\nx = "shop.x"\n\n[tool.poetry.scripts]\nserve = "shop.app:serve"\n\n[tool.ruff]\nline-length = 100\n`;
    const kept = pyprojectStart(toml);
    for (const value of ['shop.cli:main', 'shop.gui:main', 'shop.x', 'shop.app:serve']) expect(kept).toContain(value);
    expect(kept).not.toContain('version');
    expect(kept).not.toContain('line-length');
    expect(pyprojectStart(toml.replace('version = "1.0"', 'version = "2.0"').replace('line-length = 100', 'line-length = 120'))).toBe(kept);
    expect(pyprojectStart(toml.replace('shop.cli:main', 'shop.cli:run'))).not.toBe(kept);
    expect(pyprojectStart(base)).toBe('');
  });

  it('keeps the task runners: PDM, Hatch, Rye, poethepoet, taskipy', () => {
    for (const table of ['tool.pdm.scripts', 'tool.hatch.envs.default.scripts', 'tool.rye.scripts', 'tool.poe.tasks', 'tool.taskipy.tasks']) {
      const toml = `${base}\n[${table}]\ndev = "flask run"\n`;
      expect(pyprojectStart(toml), table).toContain('flask run');
      expect(pyprojectStart(toml.replace('version = "1.0"', 'version = "2.0"')), table).toBe(pyprojectStart(toml));
    }
  });

  it('keeps scripts set by an inline, dotted or quoted key, wherever their table is; never a key of the same name in another tool', () => {
    for (const toml of [`${base}scripts = { shop = "shop.cli:main" }\n`, `${base}scripts.shop = "shop.cli:main"\n`, `${base}"scripts" = { shop = "shop.cli:main" }\n`, `${base}[tool]\npoetry.scripts.shop = "shop.cli:main"\n`, `${base}["project"."scripts"]\nshop = "shop.cli:main"\n`]) {
      expect(pyprojectStart(toml), toml).toContain('shop.cli:main');
      expect(pyprojectStart(toml.replace('version = "1.0"', 'version = "2.0"')), toml).toBe(pyprojectStart(toml));
    }
    const mypy = `${base}\n[tool.mypy]\nplugins = ["pydantic.mypy"]\n\n[tool.coverage.run]\nplugins = ["x"]\n`;
    expect(pyprojectStart(mypy)).toBe('');
  });

  it('does not count the order of the scripts', () => {
    expect(pyprojectStart(`${base}\n[project.scripts]\na = "m:a"\nb = "m:b"\n`)).toBe(pyprojectStart(`${base}\n[project.scripts]\nb = "m:b"\na = "m:a"\n`));
  });

  it('reads a multi-line string or a value over several lines as TOML does: a long description counts for nothing', () => {
    expect(pyprojectStart(`${base}description = ${Q}\nmany\nlines\n${Q}\n`)).toBe('');
    expect(pyprojectStart(`${base}description = ${Q}\nmany\nlines\n${Q}\n\n[project.scripts]\nshop = "shop.cli:main"\n`)).toBe(pyprojectStart(`${base}\n[project.scripts]\nshop = "shop.cli:main"\n`));
    expect(pyprojectStart(`${base}scripts.dev = [\n  "a",\n]\n`)).toContain('"a"');
  });

  it('reads the whole file where it does not parse', () => {
    const broken = `${base}[project.scripts\nshop = "shop.cli:main"\n`;
    expect(pyprojectStart(broken)).toBe(broken);
  });
});

describe('makeDryRunFiles (ORC-409)', () => {
  it("reads the default branch's head, its lockfiles at the root and .factory/config.yml by their blobs, never the worktree", async () => {
    const root = mkdtempSync(join(tmpdir(), 'factory-dry-files-'));
    try {
      const { run, repo } = forgeAndClone(root, 'network: { level: none }\n');
      writeFileSync(join(repo, 'uv.lock'), 'version = 1\n');
      mkdirSync(join(repo, 'web'));
      writeFileSync(join(repo, 'web', 'yarn.lock'), '# not at the root\n');
      run(repo, 'add', '.');
      run(repo, 'commit', '--quiet', '-m', 'locks');
      run(repo, 'push', '--quiet', 'origin', 'main');
      run(repo, 'fetch', '--quiet', 'origin');
      const blob = (path: string) => run(repo, 'rev-parse', `origin/main:${path}`).trim();
      // Not on the default branch: not read.
      writeFileSync(join(repo, '.factory', 'config.yml'), 'env: [X]\n');
      expect(await makeDryRunFiles()({ mirror: repo })).toEqual({
        sha: run(repo, 'rev-parse', 'origin/main').trim(),
        lockfiles: { 'uv.lock': blob('uv.lock') },
        config: blob('.factory/config.yml'),
      });
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it('a default branch git cannot read rejects, without the server path in what reaches the ticket', async () => {
    const logs: string[] = [];
    const { exec } = git({ head: 'origin/main' });
    await expect(makeDryRunFiles({ exec, log: (m) => logs.push(m) })({ mirror: '/srv/secret/repo' })).rejects.toThrow(/^the dry run's fingerprint: unreadable default branch \(origin\/main\)$/);
    expect(logs.join('\n')).toContain('/srv/secret/repo');
  });
});
