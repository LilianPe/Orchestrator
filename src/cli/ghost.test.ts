import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { parseRepoConfig } from '../config/repo-config.js';
import { KEPT_PR } from '../store/types.js';
import { newTicketState, type FactoryEvent } from '../core/types.js';
import { MemoryStore } from '../store/memory-store.js';
import type { RunRecord, TimerRecord } from '../store/types.js';
import { GHOST_USAGE, runGhost, type GhostOptions, type HumanPr } from './ghost.js';

const dirs: string[] = [];
afterEach(() => {
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

const PRS: Record<number, HumanPr> = {
  12: { number: 12, url: 'https://github.test/pr/12', author: 'lilian', mergeSha: 'merge12', commits: ['one', 'two'] },
  34: { number: 34, url: 'https://github.test/pr/34', author: 'lilian', mergeSha: 'merge34', commits: ['only'] },
  56: { number: 56, url: 'https://github.test/pr/56', author: 'lilian', commits: [] },
};
/** The two thresholds `start` requires (ORC-385), for the tests about something else. */
const THRESHOLDS = ['--threshold', '0.6', '--as-is', '0.3'];
/** When the runs and the kept PRs of the tests are dated: the replay's start, which `now` gives. */
const NOW = 1_710_000_000_000;

/** `.factory/config.yml` on the project's default branch now, unless a test says otherwise (ORC-495). */
const CONFIG = 'commands:\n  test: npm test\n';

function withGhost(o: { sandboxes?: boolean; config?: string | null } = {}) {
  const store = new MemoryStore();
  const lines: string[] = [];
  const answers: string[] = [];
  const dir = mkdtempSync(join(tmpdir(), 'ghost-cli-'));
  dirs.push(dir);
  let ids = 0;
  const environments: { ticketId: string; prCommits: readonly string[]; config?: string }[] = [];
  const configsRead: string[] = [];
  const branchesGiven: string[] = [];
  const base: Omit<GhostOptions, 'args'> = {
    store,
    print: (l) => void lines.push(l),
    now: () => NOW,
    user: 'armand',
    newId: () => `g${++ids}`,
    dir,
    projects: [{ id: 'ghost', github: 'acme/app', fantome: true }, { id: 'live', github: 'acme/app', fantome: false }],
    // What the daemon last said of its runs (ORC-376): with sandboxes, unless a test says otherwise.
    sandboxes: async () => ('sandboxes' in o ? o.sandboxes : true),
    humanPr: async (_repo, n) => PRS[n] ?? Promise.reject(new Error(`no PR #${n}`)),
    humanDiff: async (_repo, { start, mergeSha }) => `diff --git a/x b/x ${start}..${mergeSha}`,
    defaultConfig: async (github) => {
      configsRead.push(github);
      const text = o.config === undefined ? CONFIG : o.config;
      // As the real read: the file parsed, a refused one thrown.
      return { branch: 'trunk', commands: parseRepoConfig(text ?? undefined, { defaultBranch: 'trunk' }).commands, ...(text === null ? {} : { text }) };
    },
    environment: async ({ ticketId, mergeSha, prCommits, memory, config, branch }) => {
      environments.push({ ticketId, prCommits, config });
      branchesGiven.push(branch);
      if (ticketId === 'REL-3') throw new Error('fetch refused');
      return { start: `parent-of-${mergeSha}`, ...(memory ? { knowledge: 'kb1' } : {}) };
    },
    ask: async () => answers.shift() ?? '',
  };
  const ghost = (args: string[]) => runGhost({ ...base, args });
  return { store, lines, answers, ghost, dir, environments, configsRead, branchesGiven };
}

describe('factory ghost start (ORC-231)', () => {
  it('criterion 4: refuses a replay without its threshold, written before it starts', async () => {
    const { store, lines, ghost } = withGhost();
    expect(await ghost(['start', 'ghost', '--tickets', 'REL-1=12'])).toBe(1);
    expect(lines.join('\n')).toContain('--threshold');
    expect(await store.ghostReplays()).toEqual([]);
    expect(await ghost(['start', 'ghost', '--threshold', 'high', '--as-is', '0.3', '--tickets', 'REL-1=12'])).toBe(1);
    expect(await store.ghostReplays()).toEqual([]);
  });

  it('ORC-385 criterion 1: refuses a replay without its as-is threshold, or with one above the mergeable threshold', async () => {
    const { store, lines, ghost, environments } = withGhost();
    expect(await ghost(['start', 'ghost', '--threshold', '0.6', '--tickets', 'REL-1=12'])).toBe(1);
    expect(lines.at(-1)).toContain('--as-is is required');
    expect(await ghost(['start', 'ghost', '--threshold', '0.6', '--as-is', 'some', '--tickets', 'REL-1=12'])).toBe(1);
    expect(lines.at(-1)).toContain('« some »');
    // The PRs mergeable as is are some of the mergeable ones: an as-is share above the mergeable one is a mistake, refused.
    expect(await ghost(['start', 'ghost', '--threshold', '0.3', '--as-is', '0.6', '--tickets', 'REL-1=12'])).toBe(1);
    expect(lines.at(-1)).toContain('above');
    expect(await store.ghostReplays()).toEqual([]);
    expect(environments).toEqual([]);
  });

  it('writes the replay with its threshold, then the environment of each ticket at the parent of its merge commit', async () => {
    const { store, lines, ghost, environments } = withGhost();
    expect(await ghost(['start', 'ghost', '--threshold', '60%', '--as-is', '30%', '--tickets', 'REL-1=12,REL-2=34'])).toBe(0);
    expect(await store.ghostReplay('g1')).toMatchObject({ projectId: 'ghost', threshold: 0.6, asIsThreshold: 0.3, memory: true, tickets: ['REL-1', 'REL-2'], startedAt: NOW, startedBy: 'armand' });
    expect(await store.ghostTickets('g1')).toEqual([
      expect.objectContaining({ ticketId: 'REL-1', mergeSha: 'merge12', start: 'parent-of-merge12', knowledge: 'kb1', env: 'unchecked', outcome: 'pending', humanPr: { number: 12, url: 'https://github.test/pr/12', author: 'lilian' } }),
      expect.objectContaining({ ticketId: 'REL-2', start: 'parent-of-merge34' }),
    ]);
    // The PR's commits go with it: a rebase merge starts before the first of them.
    expect(environments).toEqual([{ ticketId: 'REL-1', prCommits: ['one', 'two'], config: CONFIG }, { ticketId: 'REL-2', prCommits: ['only'], config: CONFIG }]);
    expect(lines.join('\n')).toContain('thresholds 60% mergeable, as is 30%');
    expect(lines.join('\n')).toContain('ORC-208');
  });

  it("ORC-495 criterion 1: each ticket's clone gets the config of the project's default branch now, read once for the replay", async () => {
    const { ghost, environments, configsRead, branchesGiven } = withGhost();
    expect(await ghost(['start', 'ghost', ...THRESHOLDS, '--tickets', 'REL-1=12,REL-2=34'])).toBe(0);
    expect(configsRead).toEqual(['acme/app']);
    expect(environments.map((e) => e.config)).toEqual([CONFIG, CONFIG]);
    // The clone's default branch is the one whose config was read: one read of origin/HEAD, never a second one that may differ.
    expect(branchesGiven).toEqual(['trunk', 'trunk']);
  });

  it.each([
    ['without `commands.test`', 'commands:\n  lint: npm run lint\n', /\.factory\/config\.yml on trunk has no `commands\.test`/],
    ['without the file', null, /\.factory\/config\.yml on trunk is absent, so there is no `commands\.test`/],
    ['refused', 'network:\n  level: full\n', /\.factory\/config\.yml on acme\/app's default branch is refused/],
  ])('ORC-495 criterion 2: a default branch whose config is %s, the replay is refused before it is written, the file named', async (_what, config, said) => {
    const { store, lines, ghost, environments } = withGhost({ config });
    expect(await ghost(['start', 'ghost', ...THRESHOLDS, '--tickets', 'REL-1=12'])).toBe(1);
    expect(lines.at(-1)).toMatch(said);
    expect(await store.ghostReplays()).toEqual([]);
    expect(await store.ghostTickets('g1')).toEqual([]);
    expect(environments).toEqual([]);
  });

  it('criterion 4, ORC-385 criterion 3: neither threshold of a started replay can change, not even by starting it again', async () => {
    const { store, ghost } = withGhost();
    await ghost(['start', 'ghost', ...THRESHOLDS, '--tickets', 'REL-1=12', '--id', 'pilot']);
    expect(await ghost(['start', 'ghost', '--threshold', '0.1', '--as-is', '0.3', '--tickets', 'REL-1=12', '--id', 'pilot'])).toBe(1);
    expect(await ghost(['start', 'ghost', '--threshold', '0.6', '--as-is', '0.1', '--tickets', 'REL-1=12', '--id', 'pilot'])).toBe(1);
    expect(await store.ghostReplay('pilot')).toMatchObject({ threshold: 0.6, asIsThreshold: 0.3 });
  });

  it('a replay runs on a project on the factory/fantome preset only, and on merged PRs only', async () => {
    const { store, lines, ghost } = withGhost();
    expect(await ghost(['start', 'live', ...THRESHOLDS, '--tickets', 'REL-1=12'])).toBe(1);
    expect(lines.at(-1)).toContain('factory/fantome');
    expect(await ghost(['start', 'ghost', ...THRESHOLDS, '--tickets', 'REL-1=56'])).toBe(1);
    expect(lines.at(-1)).toContain('#56 is not merged');
    expect(await store.ghostReplays()).toEqual([]);
  });

  it('ORC-376 criterion 2: a daemon without sandboxes, the replay is refused with the reason, before anything is written', async () => {
    const host = withGhost({ sandboxes: false });
    expect(await host.ghost(['start', 'ghost', ...THRESHOLDS, '--tickets', 'REL-1=12'])).toBe(1);
    expect(host.lines.at(-1)).toMatch(/no sandboxes \(a fake runner\).*in sandboxes only/);
    expect(await host.store.ghostReplays()).toEqual([]);
    expect(host.environments).toEqual([]);
    // No daemon has said yet: refused too, not run on a guess.
    const unknown = withGhost({ sandboxes: undefined });
    expect(await unknown.ghost(['start', 'ghost', ...THRESHOLDS, '--tickets', 'REL-1=12'])).toBe(1);
    expect(unknown.lines.at(-1)).toContain('sandboxes');
    expect(await unknown.store.ghostReplays()).toEqual([]);
  });

  it('ORC-376: a ticket replays once per project: another replay of it there is refused, before anything is written', async () => {
    const { store, lines, ghost } = withGhost();
    expect(await ghost(['start', 'ghost', ...THRESHOLDS, '--tickets', 'REL-1=12'])).toBe(0);
    expect(await ghost(['start', 'ghost', ...THRESHOLDS, '--tickets', 'REL-2=34,REL-1=12'])).toBe(1);
    expect(lines.at(-1)).toContain('REL-1: ghost replayed it already (g1)');
    expect((await store.ghostReplays()).map((r) => r.id)).toEqual(['g1']);
  });

  it('ORC-376: says that the daemon delegates each ticket rebuilt to the project', async () => {
    const { lines, ghost } = withGhost();
    expect(await ghost(['start', 'ghost', ...THRESHOLDS, '--tickets', 'REL-1=12'])).toBe(0);
    expect(lines.join('\n')).toContain('The daemon delegates each ticket rebuilt to ghost');
  });

  it('an environment that cannot be rebuilt: the ticket is counted apart, with why', async () => {
    const { store, ghost } = withGhost();
    expect(await ghost(['start', 'ghost', ...THRESHOLDS, '--tickets', 'REL-3=12'])).toBe(0);
    expect(await store.ghostTickets('g1')).toEqual([expect.objectContaining({ ticketId: 'REL-3', env: 'failed', envReason: 'fetch refused' })]);
  });

  it('memory off: no knowledge base given', async () => {
    const { store, ghost } = withGhost();
    await ghost(['start', 'ghost', ...THRESHOLDS, '--tickets', 'REL-1=12', '--memory', 'off']);
    expect(await store.ghostReplay('g1')).toMatchObject({ memory: false });
    expect((await store.ghostTickets('g1'))[0]).not.toHaveProperty('knowledge');
  });
});

describe('factory ghost collect, judge and report (ORC-231)', () => {
  /** A replay of REL-1 and REL-2, both run on the ghost project: each with a run's cost, its spec's assumptions and its kept PR. */
  async function replayed() {
    const g = withGhost();
    await g.ghost(['start', 'ghost', '--threshold', '0.5', '--as-is', '0.25', '--tickets', 'REL-1=12,REL-2=34']);
    for (const id of ['REL-1', 'REL-2']) {
      const spec = { job: 'spec', version: 1, at: 0, spec: { assumed: ['a', 'Unasked: b'] } };
      await g.store.putTicket({ ...newTicketState('ghost', id, 'Export CSV', 'dev', 0), spec });
      await g.store.putRun({ id: `run-${id}`, projectId: 'ghost', ticketId: id, job: 'dev', queue: 'dev', status: 'success', claudeSessionId: 's', startedAt: NOW, costUsd: 0.75, turns: 3, lastText: '', token: 't', cwd: '/w' } as RunRecord);
      const path = join(g.dir, `${id}.json`);
      writeFileSync(path, JSON.stringify({ kind: 'publish', pr: { title: `${id} Export CSV`, body: 'factory body', branch: `factory/${id.toLowerCase()}`, sha: 'abc', diff: `diff --git a/y-${id}` } }));
      await g.store.putArtifact({ id: `kept:${id}`, ticketId: id, attemptId: `run-${id}`, kind: KEPT_PR, path, sha256: 'x', createdAt: NOW });
    }
    expect(await g.ghost(['collect', 'g1'])).toBe(0);
    return g;
  }

  it('collects what each ticket ran to: its kept PR, its cost and the assumptions written in its spec', async () => {
    const { store } = await replayed();
    expect(await store.ghostTickets('g1')).toEqual([
      expect.objectContaining({ ticketId: 'REL-1', outcome: 'pr', factoryPr: 'kept:REL-1', costUsd: 0.75, assumptions: 2 }),
      expect.objectContaining({ ticketId: 'REL-2', outcome: 'pr', factoryPr: 'kept:REL-2', costUsd: 0.75, assumptions: 2 }),
    ]);
  });

  it('collects within the replay: a run or a kept PR from before it is not its own; a ticket not run yet stays pending', async () => {
    const g = withGhost();
    await g.store.putRun({ id: 'old', projectId: 'ghost', ticketId: 'REL-1', job: 'dev', queue: 'dev', status: 'success', claudeSessionId: 's', startedAt: NOW - 1, costUsd: 9, turns: 1, lastText: '', token: 't', cwd: '/w' } as RunRecord);
    await g.store.putArtifact({ id: 'kept:old', ticketId: 'REL-1', kind: KEPT_PR, path: '/nowhere', sha256: 'x', createdAt: NOW - 1 });
    await g.ghost(['start', 'ghost', '--threshold', '0.5', '--as-is', '0.25', '--tickets', 'REL-1=12']);
    await g.ghost(['collect', 'g1']);
    expect(await g.store.ghostTickets('g1')).toEqual([expect.objectContaining({ ticketId: 'REL-1', outcome: 'pending', costUsd: 0 })]);
    expect((await g.store.ghostTickets('g1'))[0]).not.toHaveProperty('factoryPr');
  });

  it('a ticket blocked on a failure of the environment is counted apart, with why; relaunched and run to a PR, it is compared again (ORC-501)', async () => {
    const g = withGhost();
    await g.ghost(['start', 'ghost', '--threshold', '0.5', '--as-is', '0.25', '--tickets', 'REL-1=12']);
    await g.store.putRun({ id: 'run-REL-1', projectId: 'ghost', ticketId: 'REL-1', job: 'dev', queue: 'dev', status: 'success', claudeSessionId: 's', startedAt: NOW, costUsd: 0.5, turns: 3, lastText: '', token: 't', cwd: '/w' } as RunRecord);
    const reason = 'The checks of dev fail on the base commit too: a failure of the environment, not of the agent\'s work.';
    const ticket = newTicketState('ghost', 'REL-1', 'Export CSV', 'dev', 0);
    await g.store.putTicket({ ...ticket, blocked: true, blockKind: 'environment', blockReason: reason });
    await g.ghost(['collect', 'g1']);
    expect(await g.store.ghostTickets('g1')).toEqual([expect.objectContaining({ ticketId: 'REL-1', env: 'unchecked', envBlock: reason, outcome: 'blocked', costUsd: 0.5 })]);
    g.lines.length = 0;
    await g.ghost(['report', 'g1']);
    expect(g.lines.join('\n')).toContain(`Environment failures (out of the comparison): REL-1 (${reason})`);

    const path = join(g.dir, 'REL-1.json');
    writeFileSync(path, '{}');
    await g.store.putTicket(ticket);
    await g.store.putArtifact({ id: 'kept:REL-1', ticketId: 'REL-1', kind: KEPT_PR, path, sha256: 'x', createdAt: NOW + 1 });
    await g.ghost(['collect', 'g1']);
    const [again] = await g.store.ghostTickets('g1');
    expect(again).toMatchObject({ env: 'unchecked', outcome: 'pr', factoryPr: 'kept:REL-1' });
    expect(again).not.toHaveProperty('envBlock');
  });

  describe('a ticket with work still to come stays pending; only one ended without a kept PR is no PR (ORC-505)', () => {
    /** REL-1 replayed, run once on the ghost project and ended there: no PR kept, no run in flight. */
    async function ranOnce() {
      const g = withGhost();
      await g.ghost(['start', 'ghost', ...THRESHOLDS, '--tickets', 'REL-1=12']);
      await g.store.putTicket(newTicketState('ghost', 'REL-1', 'Export CSV', 'dev', 0));
      await g.store.putRun({ id: 'run-1', projectId: 'ghost', ticketId: 'REL-1', job: 'tests', queue: 'dev', status: 'success', claudeSessionId: 's', startedAt: NOW, costUsd: 0.5, turns: 3, lastText: '', token: 't', cwd: '/w' } as RunRecord);
      return g;
    }
    async function collected(g: Awaited<ReturnType<typeof ranOnce>>) {
      await g.ghost(['collect', 'g1']);
      return (await g.store.ghostTickets('g1'))[0];
    }
    const queued = { projectId: 'ghost', ticketId: 'REL-1', queue: 'dev' as const, priority: 0, enqueuedAt: NOW };

    it('ended, nothing to come and no PR kept: no PR', async () => {
      expect(await collected(await ranOnce())).toMatchObject({ outcome: 'no_pr', costUsd: 0.5 });
    });

    it('its next run launched and waiting in the queue for a slot (concurrency reached): pending', async () => {
      const g = await ranOnce();
      await g.store.enqueue({ ...queued, job: 'dev' });
      expect(await collected(g)).toMatchObject({ outcome: 'pending', costUsd: 0.5 });
      expect(g.lines).toContain('  REL-1: not ended yet, $0.50, 0 assumption(s).');
    });

    it('stopped by the usage limit, its relaunch held in the queue until the reset: pending', async () => {
      const g = await ranOnce();
      await g.store.putRun({ id: 'run-2', projectId: 'ghost', ticketId: 'REL-1', job: 'tests', queue: 'dev', status: 'limit', claudeSessionId: 's', startedAt: NOW + 1, costUsd: 0.25, turns: 1, lastText: '', token: 't', cwd: '/w' } as RunRecord);
      await g.store.enqueue({ ...queued, job: 'tests', relaunchOf: 'run-2' });
      expect(await collected(g)).toMatchObject({ outcome: 'pending', costUsd: 0.75 });
    });

    it('a start decided and not executed yet (an unfinished effect of the outbox): pending', async () => {
      const g = await ranOnce();
      const event = { id: 'e1', type: 'run.finished', at: NOW, projectId: 'ghost', ticketId: 'REL-1', payload: {} } as unknown as FactoryEvent;
      await g.store.appendInbox(event);
      await g.store.decide({ event, workflow: { hash: '', definition: {} }, decide: () => ({ effects: [{ kind: 'start_run', job: 'dev', relaunchOf: 'run-1' }], timers: [], clearTimers: false }) });
      expect(await collected(g)).toMatchObject({ outcome: 'pending' });
    });

    it('an effect of its decisions already executed does not hold it: no PR', async () => {
      const g = await ranOnce();
      const event = { id: 'e1', type: 'run.finished', at: NOW, projectId: 'ghost', ticketId: 'REL-1', payload: {} } as unknown as FactoryEvent;
      await g.store.appendInbox(event);
      await g.store.decide({ event, workflow: { hash: '', definition: {} }, decide: () => ({ effects: [{ kind: 'start_run', job: 'dev', relaunchOf: 'run-1' }], timers: [], clearTimers: false }) });
      const claimed = await g.store.claimEffect('ghost', 'REL-1', 60_000);
      if (!claimed || claimed === 'busy') throw new Error('no effect to claim');
      expect(await g.store.completeEffect(claimed.id, claimed.lease)).toBe(true);
      expect(await collected(g)).toMatchObject({ outcome: 'no_pr' });
    });

    it('a queue item whose start was handled already (its run written, a leftover the next drain drops) does not hold it: no PR', async () => {
      const g = await ranOnce();
      await g.store.setMeta('mark:REL-1', 'run-1');
      await g.store.enqueue({ ...queued, job: 'tests', startMark: 'mark:REL-1' });
      expect(await collected(g)).toMatchObject({ outcome: 'no_pr' });
      await g.store.setMeta('mark:REL-1', 'run-9');
      expect(await collected(g)).toMatchObject({ outcome: 'pending' });
    });

    it('a wait on blockers the engine would no longer start from (the ticket cancelled meanwhile) does not hold it: no PR', async () => {
      const g = await ranOnce();
      const ticket = newTicketState('ghost', 'REL-1', 'Export CSV', 'cancelled', 0);
      await g.store.putTicket({ ...ticket, waitingOn: { blockers: ['REL-9'], start: { job: 'dev' } } });
      expect(await collected(g)).toMatchObject({ outcome: 'no_pr' });
    });

    it('a start armed on a timer (a message debounced): pending', async () => {
      const g = await ranOnce();
      await g.store.putTimer({ kind: 'debounce', key: 'REL-1:dev', projectId: 'ghost', ticketId: 'REL-1', fireAt: NOW + 60_000, payload: { job: 'dev' } } as TimerRecord);
      expect(await collected(g)).toMatchObject({ outcome: 'pending' });
    });

    it('its next step held until the tickets blocking it are done: pending', async () => {
      const g = await ranOnce();
      const ticket = newTicketState('ghost', 'REL-1', 'Export CSV', 'dev', 0);
      await g.store.putTicket({ ...ticket, waitingOn: { blockers: ['REL-9'], start: { job: 'dev' } } });
      expect(await collected(g)).toMatchObject({ outcome: 'pending' });
    });

    it('a dev launch under way before its run started: pending while its hold lasts, no PR once it is over', async () => {
      const g = await ranOnce();
      const ticket = newTicketState('ghost', 'REL-1', 'Export CSV', 'dev', 0);
      await g.store.putTicket({ ...ticket, launching: { runId: 'run-2', start: { job: 'dev' }, until: NOW + 1 } });
      expect(await collected(g)).toMatchObject({ outcome: 'pending' });
      await g.store.putTicket({ ...ticket, launching: { runId: 'run-2', start: { job: 'dev' }, until: NOW } });
      expect(await collected(g)).toMatchObject({ outcome: 'no_pr' });
    });

    it('the work to come of another ticket, or of the same ticket on another project, does not hold it', async () => {
      const g = await ranOnce();
      await g.store.enqueue({ ...queued, ticketId: 'REL-2', job: 'dev' });
      await g.store.enqueue({ ...queued, projectId: 'live', job: 'dev' });
      await g.store.putTimer({ kind: 'debounce', key: 'REL-1:dev', projectId: 'live', ticketId: 'REL-1', fireAt: NOW + 60_000, payload: { job: 'dev' } } as TimerRecord);
      expect(await collected(g)).toMatchObject({ outcome: 'no_pr' });
    });

    it('blocked stays blocked, and a kept PR stays a PR, whatever is still queued', async () => {
      const g = await ranOnce();
      await g.store.enqueue({ ...queued, job: 'dev' });
      await g.store.putTicket({ ...newTicketState('ghost', 'REL-1', 'Export CSV', 'dev', 0), blocked: true, blockReason: 'asked a human' });
      expect(await collected(g)).toMatchObject({ outcome: 'blocked' });
      const path = join(g.dir, 'REL-1.json');
      writeFileSync(path, '{}');
      await g.store.putArtifact({ id: 'kept:REL-1', ticketId: 'REL-1', kind: KEPT_PR, path, sha256: 'x', createdAt: NOW + 1 });
      expect(await collected(g)).toMatchObject({ outcome: 'pr', factoryPr: 'kept:REL-1' });
    });
  });

  it('a PR already graded stays the one graded when collected again', async () => {
    const { store, answers, ghost, dir } = await replayed();
    answers.push('1', '1', '1', '1');
    await ghost(['judge', 'g1', '--judge', 'armand']);
    const path = join(dir, 'newer.json');
    writeFileSync(path, '{}');
    await store.putArtifact({ id: 'kept:newer', ticketId: 'REL-1', kind: KEPT_PR, path, sha256: 'y', createdAt: NOW + 1 });
    await ghost(['collect', 'g1']);
    expect((await store.ghostTickets('g1'))[0]).toMatchObject({ ticketId: 'REL-1', factoryPr: 'kept:REL-1' });
  });

  it('a judge names their GitHub login: without it, nothing is shown', async () => {
    const { lines, ghost } = await replayed();
    lines.length = 0;
    expect(await ghost(['judge', 'g1'])).toBe(1);
    expect(lines.join('\n')).toContain('--judge');
    expect(lines.join('\n')).not.toContain('PR A');
  });

  it('criterion 5: the judge sees each pair blind, as PR A and PR B, and grades both on the fixed grid', async () => {
    const { store, lines, answers, ghost } = await replayed();
    lines.length = 0;
    answers.push('1', '3', '2', '2');
    expect(await ghost(['judge', 'g1', '--judge', 'armand'])).toBe(0);
    const screen = lines.join('\n');
    expect(screen).toContain('PR A');
    expect(screen).toContain('PR B');
    expect(screen).toContain('1 mergeable as is · 2 mergeable after edits · 3 to reject');
    // Nothing tells the factory's from the human's: no side, no branch, no description, no author.
    for (const tell of ['factory', 'human', 'lilian', 'factory body']) expect(screen.toLowerCase()).not.toContain(tell);
    expect(screen).toContain('diff --git a/');
    // The human's side: from the replay's start to the PR's merge commit (ORC-181).
    expect(screen).toContain('parent-of-merge12..merge12');
    const judgments = await store.ghostJudgments('g1');
    expect(judgments).toHaveLength(4);
    expect(new Set(judgments.map((j) => `${j.ticketId}:${j.side}`))).toEqual(new Set(['REL-1:factory', 'REL-1:human', 'REL-2:factory', 'REL-2:human']));
    // Graded again: nothing left to judge.
    lines.length = 0;
    expect(await ghost(['judge', 'g1', '--judge', 'armand'])).toBe(0);
    expect(lines.join('\n')).toContain('Nothing left to judge');
  });

  it('an answer off the grid is asked again', async () => {
    const { store, answers, ghost } = await replayed();
    answers.push('5', 'yes', '1', '1', '1', '1');
    await ghost(['judge', 'g1', '--judge', 'armand']);
    expect((await store.ghostJudgments('g1')).map((j) => j.grade)).toEqual(['as_is', 'as_is', 'as_is', 'as_is']);
  });

  it('reports ticket by ticket, with the cost and the verdict against the threshold', async () => {
    const { lines, answers, ghost } = await replayed();
    answers.push('1', '1', '1', '1');
    await ghost(['judge', 'g1', '--judge', 'armand']);
    lines.length = 0;
    expect(await ghost(['report', 'g1'])).toBe(0);
    const report = lines.join('\n');
    expect(report).toContain('REL-1');
    expect(report).toContain('thresholds 50% mergeable, as is 25%');
    // Both shares, each against its threshold.
    expect(report).toContain('Mergeable factory PRs: 2 of 2 compared (100%), threshold 50%.');
    expect(report).toContain('Mergeable as is: 2 of 2 compared (100%), threshold 25%.');
    expect(report).toContain('Total cost: $1.50');
    expect(report).toContain('Verdict: met');
    expect(report).toContain('Environment failures (out of the comparison): none');
  });

  it('ORC-385: a replay recorded with one threshold is still listed and reported, its as-is threshold not set', async () => {
    const { store, lines, ghost } = withGhost();
    await store.putGhostReplay({ id: 'old', projectId: 'ghost', threshold: 0.6, memory: true, seed: 's', tickets: [], startedAt: NOW, startedBy: 'armand' });
    expect(await ghost(['list'])).toBe(0);
    expect(lines.at(-1)).toContain('thresholds 60% mergeable, as is not set');
    lines.length = 0;
    expect(await ghost(['report', 'old'])).toBe(0);
    const report = lines.join('\n');
    expect(report).toContain('thresholds 60% mergeable, as is not set');
    expect(report).toContain('Mergeable as is: 0 of 0 compared (0%), threshold not set.');
    expect(report).toContain('no as-is threshold was set');
  });

  it('prints its usage for an unknown command', async () => {
    const { lines, ghost } = withGhost();
    expect(await ghost(['nope'])).toBe(1);
    expect(lines).toEqual([GHOST_USAGE]);
  });
});
