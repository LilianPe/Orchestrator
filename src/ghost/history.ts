import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { isAbsolute, join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { execCmd, HARDENING, mustExec, type Exec } from '../adapters/exec.js';
import type { DatedIssue, IssueHistory } from '../adapters/tracker/types.js';
import { originHeadOf } from '../adapters/workspace/git-workspaces.js';
import { makeRepoConfig } from '../app/repo-variables.js';
import { REPO_CONFIG_PATH } from '../config/repo-config.js';
import { FACTORY_GIT_IDENTITY } from '../product.js';

/**
 * The environment of a replayed ticket (ORC-231), as it was when the human started: the repository at the parent of the human PR's
 * merge commit, the knowledge base at its last commit before that, the linked tickets as they were. Nothing written after enters it.
 */

/** A local path as git's `file://` URL: a shallow fetch from a plain path is ignored, git copies the whole repository then. */
const remoteOf = (remote: string) => (isAbsolute(remote) ? pathToFileURL(remote).href : remote);

/**
 * The fetch of a sha from `remote`: a forge allows any sha; a local repository only by this setting of its upload-pack, which is
 * given for a local one only (over SSH, the command is the server's to run, and GitHub's runs none but its own).
 */
const fetchArgs = (remote: string, depth: number | undefined, sha: string) => [
  'fetch', '-q', '--no-tags', ...(depth ? ['--depth', String(depth)] : []),
  ...(isAbsolute(remote) || remote.startsWith('file:') ? ['--upload-pack', 'git -c uploadpack.allowAnySHA1InWant=true upload-pack'] : []),
  remoteOf(remote), sha,
];

/**
 * `dir` as a repository at `sha`: `sha` and its ancestors, or `sha` alone at `depth` 1, checked out detached, no remote. Nothing
 * after it is in it, nor anything a `git fetch` of the agent could bring back.
 */
async function checkoutAt(remote: string, sha: string, dir: string, exec: Exec, o: { depth?: number; env?: Record<string, string> } = {}): Promise<void> {
  const git = (args: string[]) => mustExec(exec, 'git', ['-C', dir, ...args], { env: { GIT_TERMINAL_PROMPT: '0', ...o.env } });
  await mkdir(dir, { recursive: true });
  await git(['init', '-q']);
  await git(fetchArgs(remote, o.depth, sha));
  await git(['checkout', '-q', '--detach', sha]);
}

/**
 * Criterion 2: the clone of a replayed ticket, at the parent of the human PR's merge commit (its first parent: the default branch
 * before the merge; for a squash, the commit it was squashed onto). Returns that start. The merge commit is read in a probe of its
 * own, thrown away: the clone never holds it.
 *
 * A rebase merge puts the PR's commits one by one on the base, the merge commit being the last of them: its parent would already
 * hold the human's work. Given `prCommits`, the PR's commit headlines oldest first, a merge commit with a single parent whose last
 * commits carry exactly these headlines is taken for a rebase, and the start is the commit before the first of them. `env`, in the
 * fetches from `remote` alone: the App's token for a private repository (ORC-442), never on their command line.
 */
export async function cloneAtStart(o: { remote: string; mergeSha: string; dir: string; prCommits?: readonly string[]; exec?: Exec; env?: Record<string, string> }): Promise<string> {
  const exec = o.exec ?? execCmd;
  const probe = await mkdtemp(join(tmpdir(), 'factory-ghost-probe-'));
  const n = o.prCommits?.length ?? 0;
  let start: string;
  try {
    const git = async (args: string[]) => (await mustExec(exec, 'git', ['-C', probe, ...args], { env: { GIT_TERMINAL_PROMPT: '0', ...o.env } })).trim();
    await git(['init', '-q']);
    await git(fetchArgs(o.remote, Math.max(2, n + 1), o.mergeSha));
    const parents = (await git(['rev-list', '--parents', '-n', '1', o.mergeSha])).split(' ').length - 1;
    const headlines = n > 1 && parents === 1 ? (await git(['log', '--no-show-signature', '--format=%s', '-n', String(n), o.mergeSha])).split('\n').reverse() : [];
    const rebased = n > 1 && headlines.length === n && headlines.every((h, i) => h === o.prCommits![i]);
    start = await git(['rev-parse', rebased ? `${o.mergeSha}~${n}` : `${o.mergeSha}^1`]);
    // With its whole history, not shallow (ORC-376): the run's worktree and the verify clone are fetched from it, and a fetch
    // refuses the refs of a shallow repository. Its ancestors only: still nothing after the start.
    await checkoutAt(o.remote, start, o.dir, exec, o.env ? { env: o.env } : {});
  } finally {
    await rm(probe, { recursive: true, force: true });
  }
  return start;
}

/**
 * The clone as the replay's project reads its repository (ORC-376): its start on `branch`, the project's default branch, and an
 * `origin` that is the clone itself, its `HEAD` on that branch. The worktree of the ticket's run is made from it, its trunk the
 * start: a fetch of `origin` brings nothing that was not there, and no forge is named in it.
 *
 * `config` (ORC-495): `.factory/config.yml` as the project's default branch holds it now, committed on the start when the start's
 * own differs. The run reads the repository's config on the default branch, as a real run does: its launch, its red check, its
 * setup and the base of its `verify` take this one; the code stays the start's, and the ticket's diff, from that commit, never holds it.
 */
export async function asRepository(o: { dir: string; branch: string; config?: string; exec?: Exec }): Promise<void> {
  const git = (args: string[], env?: Record<string, string>) => mustExec(o.exec ?? execCmd, 'git', ['-C', o.dir, ...args], env ? { env } : {});
  await git(['checkout', '-q', '-B', o.branch]);
  if (o.config !== undefined) await commitConfig(git, o.config);
  await git(['remote', 'add', 'origin', remoteOf(o.dir)]);
  await git(['update-ref', `refs/remotes/origin/${o.branch}`, 'HEAD']);
  await git(['symbolic-ref', 'refs/remotes/origin/HEAD', `refs/remotes/origin/${o.branch}`]);
}

/**
 * `config` as `.factory/config.yml` of the checkout `dir`, committed when it differs: dated as the start, so it moves no transaction
 * time. Written by git's index, never through the checkout: a `.factory` or a `config.yml` the start holds as a link would lead a
 * write outside the clone, and the history is not the factory's. The checkout then follows the commit, the link replaced.
 */
async function commitConfig(git: (args: string[], env?: Record<string, string>) => Promise<string>, config: string): Promise<void> {
  const scratch = await mkdtemp(join(tmpdir(), 'factory-ghost-config-'));
  let blob: string;
  try {
    const file = join(scratch, 'config.yml');
    await writeFile(file, config);
    blob = (await git(['hash-object', '-w', '--no-filters', '--', file])).trim();
  } finally {
    await rm(scratch, { recursive: true, force: true });
  }
  const own = await git(['ls-tree', 'HEAD', '--', REPO_CONFIG_PATH]);
  if (new RegExp(`^100(?:644|755) blob ${blob}\t`).test(own)) return;
  await git(['update-index', '--add', '--replace', '--cacheinfo', `100644,${blob},${REPO_CONFIG_PATH}`]);
  const date = (await git(['log', '-1', '--no-show-signature', '--format=%cI'])).trim();
  const identity = Object.entries(FACTORY_GIT_IDENTITY).flatMap(([k, v]) => ['-c', `${k}=${v}`]);
  // A neutral message: the agent reads the log of its worktree, and is told nothing of a replay.
  await git([...identity, '-c', 'commit.gpgsign=false', ...HARDENING.flatMap((c) => ['-c', c]), 'commit', '-q', '--no-verify', '-m', 'chore: repository configuration'], { GIT_AUTHOR_DATE: date, GIT_COMMITTER_DATE: date });
  await git(['reset', '-q', '--hard', 'HEAD']);
}

/**
 * `.factory/config.yml` on the default branch of the project's `mirror` now (ORC-495), `text` absent without the file, and its
 * commands as the daemon reads them (`makeRepoConfig`): a `.factory` that is a link, a file refused, throw. The commands and the
 * text come from one commit: a branch that moves while they are read (a fetch of the shared mirror) throws, nothing concluded.
 */
export async function defaultBranchConfig(o: { mirror: string; exec?: Exec }): Promise<{ branch: string; text?: string; commands: Record<string, string> }> {
  const exec = o.exec ?? execCmd;
  // A branch git cannot read leaves its `sha` unset: `makeRepoConfig` then throws, with the daemon's hint (origin/HEAD not set…).
  const head = async () => {
    const { ref, name } = await originHeadOf(exec, o.mirror);
    const r = await exec('git', ['-C', o.mirror, 'rev-parse', '--verify', '-q', `${ref}^{commit}`]);
    return { name, sha: r.code === 0 ? r.stdout.trim() : undefined };
  };
  const before = await head();
  const { commands } = await makeRepoConfig({ exec })({ mirror: o.mirror }, { fetch: false });
  const after = await head();
  if (!before.sha || after.name !== before.name || after.sha !== before.sha) throw new Error(`${before.name} moved while its ${REPO_CONFIG_PATH} was read: start the replay again`);
  const branch = before.name.replace(/^origin\//, '');
  const entry = await mustExec(exec, 'git', ['-C', o.mirror, 'ls-tree', before.sha, '--', REPO_CONFIG_PATH]);
  return entry.trim() ? { branch, commands, text: await mustExec(exec, 'git', ['-C', o.mirror, 'cat-file', 'blob', `${before.sha}:${REPO_CONFIG_PATH}`]) } : { branch, commands };
}

/** When the start commit was made (ms): the transaction time of the replay, for the knowledge base and the tickets. */
export async function startTime(o: { dir: string; sha: string; exec?: Exec }): Promise<number> {
  return Number((await mustExec(o.exec ?? execCmd, 'git', ['-C', o.dir, 'log', '-1', '--no-show-signature', '--format=%ct', o.sha])).trim()) * 1000;
}

/**
 * The knowledge base at transaction time (ORC-231, ORC-257): its last commit before `before` (ms), by commit date, not a date a
 * note claims, so that a note learned from the replayed PR cannot leak into its own replay. Undefined when it had none yet.
 */
export async function knowledgeAt(o: { repo: string; before: number; dir: string; exec?: Exec }): Promise<string | undefined> {
  const exec = o.exec ?? execCmd;
  const sha = (await mustExec(exec, 'git', ['-C', o.repo, 'rev-list', '-1', `--before=${new Date(o.before).toISOString()}`, 'HEAD'])).trim();
  if (!sha) return undefined;
  await checkoutAt(o.repo, sha, o.dir, exec, { depth: 1 });
  return sha;
}

/** A linked ticket as the replay reads it: its comments with their dates. */
export type HistoricalIssue = DatedIssue;

/**
 * The linked tickets as they were at `start` (ms): those created before it, with the comments written before it. Linear keeps no
 * history of a description: an edit made after the start stays, a limit the report states.
 */
export function linkedAsOf(issues: readonly HistoricalIssue[], start: number): HistoricalIssue[] {
  return issues.filter((i) => i.createdAt < start).map((i) => commentsBefore(i, start));
}

/** `i` with its comments written before `start` (ms) only. */
const commentsBefore = (i: DatedIssue, start: number): DatedIssue => ({ ...i, comments: i.comments.filter((c) => c.createdAt < start) });

/** The ticket and its linked tickets as they were at `start` (ms, ORC-376): its own comments written before it, `linkedAsOf` the others. */
export function historyAsOf(h: IssueHistory, start: number): IssueHistory {
  return { issue: commentsBefore(h.issue, start), linked: linkedAsOf(h.linked, start) };
}

/** What the agent reads of a replayed ticket beside its text (ORC-376): its thread and its linked tickets as of the start. */
export function formatHistory(h: IssueHistory): string | undefined {
  const thread = (comments: DatedIssue['comments']) => comments.map((c) => `- ${new Date(c.createdAt).toISOString()}: ${c.body.trim()}`);
  const lines = [
    ...(h.issue.comments.length ? ['### Comments on the ticket', ...thread(h.issue.comments)] : []),
    ...h.linked.flatMap((l) => [`### ${l.identifier} — ${l.title}`, l.description.trim() || '(no description)', ...thread(l.comments)]),
  ];
  return lines.length ? lines.join('\n') : undefined;
}
