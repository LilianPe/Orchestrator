import { describe, expect, it, vi } from 'vitest';
import type { Store } from '../../src/store/types.js';
import { measureTicket } from '../../src/core/measures.js';
import { createHarness } from '../helpers/harness.js';

/**
 * ORC-148: a human with the merge right moves the ticket to Done, and the factory merges the PR, on the commit it
 * showed in Human Review. Anything else (no right, a push since, a red check) merges nothing and the ticket goes
 * back to Human Review with the reason.
 */
type Harness = ReturnType<typeof createHarness>;
const BRANCH = 'feat/rel-1-export-csv';
const PR = { number: 3, url: 'https://github.com/acme/app/pull/3' };
const WORKTREE = '/tmp/factory-fake/p/REL-1';

async function inHumanReview(opts: Parameters<typeof createHarness>[0] = {}): Promise<Harness> {
  const h = createHarness({ ...opts, authz: { githubLogins: { 'user-lilian': 'lilian-gh', 'user-armand': 'armand-gh' } } });
  h.tracker.addIssue({ identifier: 'REL-1', title: 'Export CSV', description: 'Exporter les audits en CSV depuis la liste des audits.' });
  h.tracker.setTeamMembers('REL', ['user-lilian', 'user-armand']);
  h.forge.setRepoPermission('lilian-gh', 'write');
  h.forge.setRepoPermission('armand-gh', 'read');
  // The agent's PR, green, on its head: the commit the factory shows when it moves the ticket to Human Review.
  h.forge.setPr(BRANCH, { ...PR, state: 'OPEN', headSha: 'abc123', checks: 'pass', failedChecks: [] });
  // The agent's worktree ends its run on that head too: the forge's head is recorded only when it is the run's.
  h.workspaces.heads.set(WORKTREE, 'abc123');
  h.runner.enqueue({ events: [{ kind: 'init', sessionId: 'x' }, { kind: 'text', text: 'PR ouverte.' }] });
  await h.send('ticket.delegated', { linearSessionId: 'ls-1' }, 'REL-1', { actor: 'user-lilian' });
  await h.send('pr.opened', { ...PR, branch: BRANCH });
  expect(await h.ticket()).toMatchObject({ logical: 'human_review', reviewSha: 'abc123' });
  return h;
}

const comments = (h: Harness) => h.tracker.calls.filter((c) => c.method === 'comment').map((c) => String(c.args[1]));
const lastMove = (h: Harness) => h.tracker.calls.filter((c) => c.method === 'moveTo').at(-1)?.args[1];

describe('Done by a human, merge by the factory (ORC-148)', () => {
  it('merges the PR on the reviewed commit when a human with the merge right moves the ticket to Done', async () => {
    const h = await inHumanReview();
    await h.send('status.changed', { from: 'human_review', to: 'done' }, 'REL-1', { actor: 'user-lilian' });
    expect(h.forge.merges).toEqual([{ number: 3, sha: 'abc123' }]);
  });

  it('merges nothing for a human without the merge right: refusal answered, back to Human Review', async () => {
    const h = await inHumanReview();
    await h.send('status.changed', { from: 'human_review', to: 'done' }, 'REL-1', { actor: 'user-armand' });
    expect(h.forge.merges).toEqual([]);
    expect(comments(h).at(-1)).toMatch(/^Refused: moving the ticket to Done/);
    expect(lastMove(h)).toBe('Human Review');
  });

  it('merges nothing after a push since the review: the agent takes it in, the AI review reads it once published, then the next Done merges it (ORC-183)', async () => {
    const h = await inHumanReview();
    h.forge.setPr(BRANCH, { ...PR, state: 'OPEN', headSha: 'def456', checks: 'pass', failedChecks: [] });
    await h.send('status.changed', { from: 'human_review', to: 'done' }, 'REL-1', { actor: 'user-lilian' });
    expect(h.forge.merges).toEqual([]);
    // The AI review reads only what the factory published: the push goes back to the human, with the way to a merge.
    expect(comments(h).at(-1)).toMatch(/push since the review.*reads only the commits the factory published/);
    expect(lastMove(h)).toBe('Human Review');
    expect(h.runner.requests).toHaveLength(1);
    expect((await h.ticket()).reviewSha).toBe('abc123');
    // A reply: the agent takes the push in (its feedback skill), its worktree ends on def456, which the factory verifies and publishes.
    h.workspaces.heads.set(WORKTREE, 'def456');
    await h.send('session.prompted', { linearSessionId: 'ls-1', body: 'prends mon push', author: 'Lilian' }, 'REL-1', { actor: 'user-lilian' });
    await h.advance(180_000);
    expect((await h.ticket()).verifiedSha).toBe('def456');
    // Then the move to AI Review: the review reads the published def456, and shows it in Human Review.
    await h.send('status.changed', { from: 'human_review', to: 'ai_review' }, 'REL-1', { actor: 'user-lilian' });
    expect(h.workspaces.prepared.filter((w) => w.kind === 'published').map((w) => w.sha)).toEqual(['def456', 'def456']);
    expect(lastMove(h)).toBe('Human Review');
    expect((await h.ticket()).reviewSha).toBe('def456');
    await h.send('status.changed', { from: 'human_review', to: 'done' }, 'REL-1', { actor: 'user-lilian' });
    expect(h.forge.merges).toEqual([{ number: 3, sha: 'def456' }]);
  });

  it('the late webhook of the factory\'s move to AI Review (after its 60 s echo) starts no second review', async () => {
    // The factory moves the ticket to AI Review at the end of `dev` (ORC-183); its first lens is at work.
    const h = createHarness({ aiReview: true, authz: { githubLogins: { 'user-lilian': 'lilian-gh' } } });
    h.tracker.addIssue({ identifier: 'REL-1', title: 'Export CSV', description: 'Exporter les audits en CSV depuis la liste des audits.' });
    h.tracker.setTeamMembers('REL', ['user-lilian']);
    h.forge.setRepoPermission('lilian-gh', 'write');
    h.workspaces.heads.set(WORKTREE, 'abc123');
    h.runner.enqueue({ events: [{ kind: 'init', sessionId: 'x' }] }, { hold: true });
    await h.send('ticket.delegated', { linearSessionId: 'ls-1' }, 'REL-1', { actor: 'user-lilian' });
    expect(lastMove(h)).toBe('AI Review');
    const runs = h.runner.requests.length;
    expect(runs).toBe(2);
    await h.advance(61_000);
    await h.send('status.changed', { from: 'dev', to: 'ai_review' }, 'REL-1', { actor: 'user-lilian' });
    expect(h.runner.requests).toHaveLength(runs);
    expect(await h.store.listQueue()).toEqual([]);
    expect((await h.ticket()).pendingJob).toBeUndefined();
  });

  it('a push between the factory\'s reading and its merge, refused by GitHub, is a push since the review too', async () => {
    const h = await inHumanReview();
    const shown = await h.forge.findPr('', BRANCH);
    h.forge.setPr(BRANCH, { ...PR, state: 'OPEN', headSha: 'def456', checks: 'pass', failedChecks: [] });
    // The factory still reads the reviewed head; GitHub, given that head, refuses the merge (409).
    vi.spyOn(h.forge, 'findPr').mockResolvedValueOnce(shown);
    await h.send('status.changed', { from: 'human_review', to: 'done' }, 'REL-1', { actor: 'user-lilian' });
    expect(h.forge.merges).toEqual([]);
    expect(comments(h).some((c) => /push since the review.*reads only the commits the factory published/.test(c))).toBe(true);
    expect(h.runner.requests).toHaveLength(1);
    expect((await h.ticket()).reviewSha).toBe('abc123');
  });

  it('an AI review publishes nothing, and a head pushed since it is never recorded as reviewed (ORC-183, ORC-125)', async () => {
    const h = await inHumanReview();
    const asked = h.publisher.asked.length;
    h.forge.setPr(BRANCH, { ...PR, state: 'OPEN', headSha: 'def456', checks: 'pass', failedChecks: [] });
    await h.send('status.changed', { from: 'human_review', to: 'ai_review' }, 'REL-1', { actor: 'user-lilian' });
    // It read the published abc123, in a clone of its own: nothing of it goes to the branch.
    expect(h.workspaces.prepared.filter((w) => w.kind === 'published').map((w) => w.sha)).toEqual(['abc123', 'abc123']);
    expect(h.publisher.asked).toHaveLength(asked);
    expect(lastMove(h)).toBe('Human Review');
    expect((await h.ticket()).reviewSha).not.toBe('def456');
    expect((await h.forge.findPr('', BRANCH))?.headSha).toBe('def456');
  });

  it('refuses to merge another PR than the ticket\'s, found on its branch', async () => {
    const h = await inHumanReview();
    h.forge.setPr(BRANCH, { number: 5, url: 'https://github.com/acme/app/pull/5', state: 'OPEN', headSha: 'abc123', checks: 'pass', failedChecks: [] });
    await h.send('status.changed', { from: 'human_review', to: 'done' }, 'REL-1', { actor: 'user-lilian' });
    expect(h.forge.merges).toEqual([]);
    expect(comments(h).at(-1)).toMatch(/the branch's PR \(#5\) is not the ticket's \(#3\)/);
  });

  it('merges nothing on a red check, and says why', async () => {
    const h = await inHumanReview();
    // Read on the forge at the merge, on the reviewed commit itself: never a stale green from an older one.
    h.forge.setPr(BRANCH, { ...PR, state: 'OPEN', headSha: 'abc123', checks: 'fail', failedChecks: ['test'] });
    await h.send('status.changed', { from: 'human_review', to: 'done' }, 'REL-1', { actor: 'user-lilian' });
    expect(h.forge.merges).toEqual([]);
    expect(comments(h).at(-1)).toMatch(/checks of the reviewed commit are not green \(test\)/);
    expect(lastMove(h)).toBe('Human Review');
  });

  it('merges nothing on a check in a state the forge does not know, and names it (ORC-304)', async () => {
    const h = await inHumanReview();
    h.forge.setPr(BRANCH, { ...PR, state: 'OPEN', headSha: 'abc123', checks: 'pending', failedChecks: [], unknownChecks: ['deploy'] });
    await h.send('status.changed', { from: 'human_review', to: 'done' }, 'REL-1', { actor: 'user-lilian' });
    expect(h.forge.merges).toEqual([]);
    expect(comments(h).at(-1)).toMatch(/checks of the reviewed commit are not green \(pending; in a state the forge does not know: deploy\)/);
    expect(lastMove(h)).toBe('Human Review');
  });

  it('a refusal is decided once: its effect replayed after the checks turned green still answers it, never merges', async () => {
    // The refusal's inbox write fails three times: the effect is retried (a replay), and by then the checks are green.
    let failures = 3;
    const h = await inHumanReview({
      effectRetry: { attempts: 6, baseMs: 1, capMs: 1 },
      // A new object, not an assignment: the Postgres harness's store is a proxy, which would ignore one.
      wrapStore: (inner) =>
        Object.assign(Object.create(inner) as Store, {
          appendInbox: async (e: Parameters<Store['appendInbox']>[0]) => {
            if (e.id.startsWith('merge-refused:') && failures > 0) {
              failures--;
              throw new Error('inbox unavailable');
            }
            return inner.appendInbox(e);
          },
        }),
    });
    h.forge.setPr(BRANCH, { ...PR, state: 'OPEN', headSha: 'abc123', checks: 'pending', failedChecks: [] });
    await h.send('status.changed', { from: 'human_review', to: 'done' }, 'REL-1', { actor: 'user-lilian' });
    // Replays are still owed when the checks turn green, and every one of them happens after.
    expect(failures).toBeGreaterThan(0);
    h.forge.setPr(BRANCH, { ...PR, state: 'OPEN', headSha: 'abc123', checks: 'pass', failedChecks: [] });
    for (let i = 0; i < 6; i++) await h.advance(10);
    expect(failures).toBe(0);
    expect(h.forge.merges).toEqual([]);
    expect(comments(h).at(-1)).toMatch(/checks of the reviewed commit are not green \(pending\)/);
    expect(lastMove(h)).toBe('Human Review');
  });

  it('a push-since-review refusal saved before ORC-331, in French, replays as a moved head: a push since the review', async () => {
    let failures = 1;
    const h = await inHumanReview({
      effectRetry: { attempts: 6, baseMs: 1, capMs: 1 },
      wrapStore: (inner) =>
        Object.assign(Object.create(inner) as Store, {
          appendInbox: async (e: Parameters<Store['appendInbox']>[0]) => {
            if (e.id.startsWith('merge-refused:') && failures > 0) {
              failures--;
              throw new Error('inbox unavailable');
            }
            return inner.appendInbox(e);
          },
          // The refusal as the factory saved it before its messages moved to English.
          getMeta: async (key: string) => (key.endsWith(':refused') ? 'la branche a reçu un push depuis la review' : inner.getMeta(key)),
        }),
    });
    h.forge.setPr(BRANCH, { ...PR, state: 'OPEN', headSha: 'def456', checks: 'pass', failedChecks: [] });
    h.workspaces.heads.set(WORKTREE, 'def456');
    h.runner.enqueue({ events: [{ kind: 'init', sessionId: 'y' }, { kind: 'text', text: 'Rien à redire.' }] });
    await h.send('status.changed', { from: 'human_review', to: 'done' }, 'REL-1', { actor: 'user-lilian' });
    for (let i = 0; i < 6; i++) await h.advance(10);
    expect(failures).toBe(0);
    expect(h.forge.merges).toEqual([]);
    expect(comments(h).some((c) => /reads only the commits the factory published/.test(c))).toBe(true);
  });

  it('a refusal saved since ORC-345 replays by its flag, whatever its sentence says: a reworded moved head is a push since the review', async () => {
    let failures = 1;
    const saved: Record<string, string> = {};
    const h = await inHumanReview({
      effectRetry: { attempts: 6, baseMs: 1, capMs: 1 },
      wrapStore: (inner) =>
        Object.assign(Object.create(inner) as Store, {
          appendInbox: async (e: Parameters<Store['appendInbox']>[0]) => {
            if (e.id.startsWith('merge-refused:') && failures > 0) {
              failures--;
              throw new Error('inbox unavailable');
            }
            return inner.appendInbox(e);
          },
          setMeta: async (key: string, value: string) => {
            if (key.endsWith(':refused')) saved[key] = value;
            return inner.setMeta(key, value);
          },
          // The refusal as saved, its sentence reworded since: the flag decides.
          getMeta: async (key: string) => (key.endsWith(':refused') ? JSON.stringify({ reason: 'Someone pushed after the review.', headMoved: true }) : inner.getMeta(key)),
        }),
    });
    h.forge.setPr(BRANCH, { ...PR, state: 'OPEN', headSha: 'def456', checks: 'pass', failedChecks: [] });
    h.workspaces.heads.set(WORKTREE, 'def456');
    h.runner.enqueue({ events: [{ kind: 'init', sessionId: 'y' }, { kind: 'text', text: 'Rien à redire.' }] });
    await h.send('status.changed', { from: 'human_review', to: 'done' }, 'REL-1', { actor: 'user-lilian' });
    for (let i = 0; i < 6; i++) await h.advance(10);
    expect(failures).toBe(0);
    // Saved with the flag the shell saw, not a sentence to compare.
    expect(Object.values(saved).map((v) => JSON.parse(v) as unknown)).toEqual([{ reason: 'the branch received a push since the review', headMoved: true }]);
    expect(h.forge.merges).toEqual([]);
    expect(comments(h).some((c) => /reads only the commits the factory published/.test(c))).toBe(true);
  });

  it('a PR merged on GitHub meanwhile, on another head, is no refusal: the ticket stays in Done', async () => {
    const h = await inHumanReview();
    h.forge.setPr(BRANCH, { ...PR, state: 'MERGED', headSha: 'def456', checks: 'pass', failedChecks: [] });
    await h.send('status.changed', { from: 'human_review', to: 'done' }, 'REL-1', { actor: 'user-lilian' });
    expect(h.forge.merges).toEqual([]);
    expect(comments(h).some((c) => /did not merge/.test(c))).toBe(false);
    expect((await h.ticket()).logical).toBe('done');
  });

  it('merges a PR with no check in a repository with no CI: its base has none either', async () => {
    const h = await inHumanReview();
    h.forge.setPr(BRANCH, { ...PR, state: 'OPEN', headSha: 'abc123', checks: 'none', failedChecks: [] });
    await h.send('status.changed', { from: 'human_review', to: 'done' }, 'REL-1', { actor: 'user-lilian' });
    expect(h.forge.merges).toEqual([{ number: 3, sha: 'abc123' }]);
  });

  it('merges nothing on a PR with no check when the repository has CI: it has not run yet', async () => {
    const h = await inHumanReview();
    h.forge.setPr(BRANCH, { ...PR, state: 'OPEN', headSha: 'abc123', checks: 'none', failedChecks: [] });
    h.forge.baseChecks = 'pass';
    await h.send('status.changed', { from: 'human_review', to: 'done' }, 'REL-1', { actor: 'user-lilian' });
    expect(h.forge.merges).toEqual([]);
    expect(comments(h).at(-1)).toMatch(/no check ran on the reviewed commit/);
    expect(lastMove(h)).toBe('Human Review');
  });

  it('merges nothing on a PR with no check in a repository whose Actions CI runs on pull requests only', async () => {
    const h = await inHumanReview();
    h.forge.setPr(BRANCH, { ...PR, state: 'OPEN', headSha: 'abc123', checks: 'none', failedChecks: [] });
    h.forge.ciWorkflows = 1;
    await h.send('status.changed', { from: 'human_review', to: 'done' }, 'REL-1', { actor: 'user-lilian' });
    expect(h.forge.merges).toEqual([]);
    expect(comments(h).at(-1)).toMatch(/no check ran on the reviewed commit, while the repository has a CI or the factory cannot check that it has none/);
  });

  it('writes nothing on the forge when a human cancels the ticket: its PR stays open', async () => {
    // Two tickets may share one PR: the factory never closes nor merges a PR for a cancelled ticket.
    const h = await inHumanReview();
    const writes = (['ensurePr', 'mergePr', 'upsertCheckRun'] as const).map((m) => vi.spyOn(h.forge, m));
    await h.send('status.changed', { from: 'human_review', to: null, cancelled: true }, 'REL-1', { actor: 'user-lilian' });
    for (const w of writes) expect(w).not.toHaveBeenCalled();
    expect((await h.forge.findPr('', BRANCH))?.state).toBe('OPEN');
  });
});

describe('the labels a repository requires to merge (ORC-510)', () => {
  const required = { requiredMergeLabels: ['Reviewed', 'No review needed'] };
  const carry = (h: Harness, ...labels: string[]) => {
    h.tracker.issues.get('REL-1')!.labels = labels;
  };
  const done = (h: Harness) => h.send('status.changed', { from: 'human_review', to: 'done' }, 'REL-1', { actor: 'user-lilian' });

  it('merges nothing on a ticket without one: back to Human Review, the reason naming them, and the next Done merges once one is on', async () => {
    const h = await inHumanReview(required);
    carry(h, 'bug');
    await done(h);
    expect(h.forge.merges).toEqual([]);
    expect(comments(h).at(-1)).toContain(
      'I did not merge PR #3: the ticket has none of the labels this repository requires to merge (`repos[].required_merge_labels` in factory.yml): "Reviewed", "No review needed". Add one of them, then move the ticket to Done again.',
    );
    expect(lastMove(h)).toBe('Human Review');
    carry(h, 'bug', 'reviewed');
    await done(h);
    expect(h.forge.merges).toEqual([{ number: 3, sha: 'abc123' }]);
  });

  it('merges a ticket that carries one', async () => {
    const h = await inHumanReview(required);
    carry(h, 'No review needed');
    await done(h);
    expect(h.forge.merges).toEqual([{ number: 3, sha: 'abc123' }]);
  });

  it('keeps the other refusals on a ticket that carries one: a red check, a push since the review', async () => {
    for (const [pr, reason] of [
      [{ headSha: 'abc123', checks: 'fail' as const, failedChecks: ['test'] }, /checks of the reviewed commit are not green \(test\)/],
      [{ headSha: 'def456', checks: 'pass' as const, failedChecks: [] }, /push since the review/],
    ] as const) {
      const h = await inHumanReview(required);
      carry(h, 'Reviewed');
      h.forge.setPr(BRANCH, { ...PR, state: 'OPEN', ...pr, failedChecks: [...pr.failedChecks] });
      await done(h);
      expect(h.forge.merges).toEqual([]);
      expect(comments(h).at(-1)).toMatch(reason);
    }
  });

  it('merges nothing when the labels cannot be read, the failure left to the retries of the effect', async () => {
    const h = await inHumanReview(required);
    carry(h, 'Reviewed');
    const ready = vi.spyOn(h.forge, 'markPrReady');
    const read = vi.spyOn(h.tracker, 'getIssue').mockRejectedValueOnce(new Error('Linear unavailable'));
    await done(h);
    expect(read).toHaveBeenCalled();
    expect(ready).not.toHaveBeenCalled();
    expect(h.forge.merges).toEqual([]);
    expect(comments(h).at(-1)).toBe('I could not merge PR #3: Linear unavailable. The ticket goes back to Human Review, unless it has left Done since.');
    expect(lastMove(h)).toBe('Human Review');
  });

  it('a refusal for a missing label replayed after the label was added still answers it, never merges', async () => {
    let failures = 3;
    const h = await inHumanReview({
      ...required,
      effectRetry: { attempts: 6, baseMs: 1, capMs: 1 },
      wrapStore: (inner) =>
        Object.assign(Object.create(inner) as Store, {
          appendInbox: async (e: Parameters<Store['appendInbox']>[0]) => {
            if (e.id.startsWith('merge-refused:') && failures > 0) {
              failures--;
              throw new Error('inbox unavailable');
            }
            return inner.appendInbox(e);
          },
        }),
    });
    await done(h);
    expect(failures).toBeGreaterThan(0);
    carry(h, 'Reviewed');
    for (let i = 0; i < 6; i++) await h.advance(10);
    expect(failures).toBe(0);
    expect(h.forge.merges).toEqual([]);
    expect(comments(h).at(-1)).toMatch(/none of the labels this repository requires to merge/);
  });
});

/** ORC-515: a merge retried after an outage reads the ticket's status in Linear, whatever the factory last knew of it. */
describe('a merge retried after an outage, on a ticket taken out of Done meanwhile (ORC-515)', () => {
  const retried = { effectRetry: { attempts: 6, baseMs: 1_000, capMs: 1_000 } };
  const done = (h: Harness) => h.send('status.changed', { from: 'human_review', to: 'done' }, 'REL-1', { actor: 'user-lilian' });
  const retry = async (h: Harness, times = 8) => {
    for (let i = 0; i < times; i++) await h.advance(1_000);
  };
  const outages = {
    Linear: (h: Harness) => vi.spyOn(h.tracker, 'getIssue').mockRejectedValue(new Error('Linear unavailable')),
    GitHub: (h: Harness) => vi.spyOn(h.forge, 'findPr').mockRejectedValue(new Error('GitHub unavailable')),
  };
  /** The human's move in Linear; `heard`: the factory got its webhook too. */
  const moveOut = async (h: Harness, heard: boolean) => {
    if (heard) await h.send('status.changed', { from: 'done', to: 'dev' }, 'REL-1', { actor: 'user-lilian' });
    else h.tracker.issues.get('REL-1')!.stateName = 'In Progress';
  };
  const movesAfterDone = (h: Harness, from: number) => h.tracker.calls.slice(from).filter((c) => c.method === 'moveTo');

  for (const [name, outage] of Object.entries(outages)) {
    for (const heard of [true, false]) {
      it(`merges nothing after a ${name} outage, the move ${heard ? 'heard' : 'not heard yet'}: the ticket stays where it was put, and says why`, async () => {
        const h = await inHumanReview(retried);
        const spy = outage(h);
        await done(h);
        await moveOut(h, heard);
        const calls = h.tracker.calls.length;
        spy.mockRestore();
        await retry(h);
        expect(h.forge.merges).toEqual([]);
        expect(movesAfterDone(h, calls)).toEqual([]);
        expect(h.tracker.issues.get('REL-1')!.stateName).toBe('In Progress');
        expect(comments(h).at(-1)).toBe('I did not merge PR #3: the ticket is no longer in Done, it is in "In Progress" in Linear.');
      });
    }

    it(`merges once a ${name} outage ends, the ticket still in Done`, async () => {
      const h = await inHumanReview(retried);
      const spy = outage(h);
      await done(h);
      expect(h.forge.merges).toEqual([]);
      spy.mockRestore();
      await retry(h);
      expect(h.forge.merges).toEqual([{ number: 3, sha: 'abc123' }]);
    });
  }

  it('merges nothing while the status cannot be read, and retries the effect', async () => {
    const h = await inHumanReview(retried);
    const read = vi.spyOn(h.tracker, 'getIssue').mockRejectedValue(new Error('Linear unavailable'));
    const ready = vi.spyOn(h.forge, 'markPrReady');
    await done(h);
    await retry(h, 2);
    expect(read.mock.calls.length).toBeGreaterThan(1);
    expect(ready).not.toHaveBeenCalled();
    expect(h.forge.merges).toEqual([]);
  });

  it('a saved refusal replayed once the ticket left Done moves it nowhere', async () => {
    let failures = 3;
    const h = await inHumanReview({
      ...retried,
      wrapStore: (inner) =>
        Object.assign(Object.create(inner) as Store, {
          appendInbox: async (e: Parameters<Store['appendInbox']>[0]) => {
            if (e.id.startsWith('merge-refused:') && failures > 0) {
              failures--;
              throw new Error('inbox unavailable');
            }
            return inner.appendInbox(e);
          },
        }),
    });
    h.forge.setPr(BRANCH, { ...PR, state: 'OPEN', headSha: 'abc123', checks: 'fail', failedChecks: ['test'] });
    await done(h);
    await moveOut(h, false);
    const calls = h.tracker.calls.length;
    await retry(h);
    expect(failures).toBe(0);
    expect(movesAfterDone(h, calls)).toEqual([]);
    expect(comments(h).at(-1)).toContain('the ticket is no longer in Done');
  });

  for (const heard of [true, false]) {
    it(`a merge dead after its last attempt, the move ${heard ? 'heard' : 'not heard'}, leaves the ticket where it was put`, async () => {
      const h = await inHumanReview({ effectRetry: { attempts: 3, transientWindowMs: 0, baseMs: 1_000, capMs: 1_000 } });
      outages.GitHub(h);
      await done(h);
      await moveOut(h, heard);
      const calls = h.tracker.calls.length;
      await retry(h);
      expect(h.forge.merges).toEqual([]);
      expect(movesAfterDone(h, calls)).toEqual([]);
      expect(comments(h).at(-1)).toMatch(/^I could not merge PR #3: GitHub unavailable\./);
    });
  }

  const dead = { effectRetry: { attempts: 3, transientWindowMs: 0, baseMs: 1_000, capMs: 1_000 } };

  it('a move back that reached Linear but not the factory is recorded by its replay', async () => {
    const h = await inHumanReview(dead);
    outages.GitHub(h);
    const real = h.tracker.moveTo.bind(h.tracker);
    vi.spyOn(h.tracker, 'moveTo').mockImplementationOnce(async (id, state) => {
      await real(id, state);
      throw new Error('answer lost');
    });
    await done(h);
    await retry(h);
    expect((await h.ticket()).logical).toBe('human_review');
  });

  it('a dropped move back is no handover to a human, and the journal does not call it a move', async () => {
    const h = await inHumanReview(dead);
    const before = (await measureTicket(h.store, 'p', 'REL-1')).reviewRounds.human;
    outages.GitHub(h);
    await done(h);
    await moveOut(h, false);
    await retry(h);
    expect((await measureTicket(h.store, 'p', 'REL-1')).reviewRounds.human).toBe(before);
    const { events } = await h.store.measureFacts('p', 'REL-1');
    expect(events.filter((e) => e.type === 'effect.done' && e.payload.dropped)).toHaveLength(1);
  });

  it('the move back of a refusal, retried once the ticket left Done, moves it nowhere', async () => {
    const h = await inHumanReview(retried);
    h.forge.setPr(BRANCH, { ...PR, state: 'OPEN', headSha: 'abc123', checks: 'fail', failedChecks: ['test'] });
    const write = vi.spyOn(h.tracker, 'moveTo').mockRejectedValueOnce(new Error('Linear unavailable'));
    await done(h);
    await moveOut(h, false);
    await retry(h);
    write.mockRestore();
    expect(h.tracker.issues.get('REL-1')!.stateName).toBe('In Progress');
  });

  it('a saved refusal of a ticket back in Done replays with its move back to Human Review', async () => {
    let failures = 1;
    const h = await inHumanReview({
      ...retried,
      wrapStore: (inner) =>
        Object.assign(Object.create(inner) as Store, {
          appendInbox: async (e: Parameters<Store['appendInbox']>[0]) => {
            if (e.id.startsWith('merge-refused:') && failures > 0) {
              failures--;
              throw new Error('inbox unavailable');
            }
            return inner.appendInbox(e);
          },
        }),
    });
    const spy = outages.GitHub(h);
    await done(h);
    const doneName = h.tracker.issues.get('REL-1')!.stateName;
    await moveOut(h, false);
    spy.mockRestore();
    await retry(h, 1);
    expect(failures).toBe(0);
    h.tracker.issues.get('REL-1')!.stateName = doneName;
    await retry(h);
    expect(h.forge.merges).toEqual([]);
    expect((await h.ticket()).logical).toBe('human_review');
    expect(comments(h).at(-1)).toContain('the ticket had left Done when the merge was tried');
  });
});
