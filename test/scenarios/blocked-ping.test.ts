import { describe, expect, it } from 'vitest';
import { assessment, chainHarness, delegate, drafted } from '../helpers/chain.js';
import type { createHarness } from '../helpers/harness.js';

type Harness = ReturnType<typeof createHarness>;

const DESCRIPTION = 'Export the audits as CSV from the audit list.\n\nAcceptance criteria:\n1. A CSV button downloads the list.';
const issue = { identifier: 'REL-1', title: 'Export CSV', description: DESCRIPTION };

const ping = (h: Harness, kind: 'question' | 'instruction', linearSessionId = 'ls-ping') =>
  h.send('session.mentioned', { linearSessionId, body: kind === 'question' ? 'How is it going?' : 'Start again.', author: 'Lilian', ack: true, kind }, 'REL-1', { actor: 'user-lilian' });
const reply = (h: Harness) =>
  h.send('session.prompted', { linearSessionId: 'ls-1', body: 'Label added.', author: 'Lilian', ack: true, kind: 'question' }, 'REL-1', { actor: 'user-lilian' });
const comment = (h: Harness) => h.send('ticket.commented', { body: 'Label added.', author: 'Lilian', kind: 'question' }, 'REL-1', { actor: 'user-lilian' });
const answers = (h: Harness, session: string) => h.tracker.activities(session).flatMap((a) => (a.type === 'response' ? [a.body] : []));

/** REL-1 delegated without a required label: blocked at its pickup, nothing run. */
async function blocked(opts: { concurrency?: number } = {}): Promise<Harness> {
  const h = chainHarness({ requiredLabels: ['Ready'], ...opts });
  h.tracker.addIssue(issue);
  await delegate(h);
  return h;
}

const REFUSAL = expect.stringContaining('"Ready"');

describe('a ping on a delegated, blocked ticket (ORC-540)', () => {
  it('a delegation refused at its pickup says why in its session, which ends it', async () => {
    const h = await blocked();
    expect(answers(h, 'ls-1')).toEqual([REFUSAL]);
  });

  it('a question is answered in the ping\'s session: the block stays and no step starts again', async () => {
    const h = await blocked();
    const comments = h.tracker.comments('REL-1').length;
    h.runner.enqueue({ events: [{ kind: 'text', text: 'Waiting for a label.' }] });
    await ping(h, 'question');

    expect(h.runner.requests.map((r) => r.prompt.split('\n')[0])).toEqual(['/factory:ask']);
    expect(h.workspaces.prepared.map((w) => w.kind)).not.toContain('worktree');
    expect(await h.ticket()).toMatchObject({ blocked: true, blockedJob: 'intake' });
    expect(h.tracker.comments('REL-1')).toHaveLength(comments);
    expect(answers(h, 'ls-ping')).toHaveLength(1);
  });

  it('an instruction refused again says why in the ping\'s session', async () => {
    const h = await blocked();
    await ping(h, 'instruction');

    expect(h.runner.requests).toEqual([]);
    expect(answers(h, 'ls-ping')).toEqual([REFUSAL]);
    expect(answers(h, 'ls-1')).toHaveLength(1);
  });

  it('a reply in the ticket\'s session, classed a question, still relaunches, and hears the refusal', async () => {
    const h = await blocked();
    await reply(h);
    expect(answers(h, 'ls-1')).toEqual([REFUSAL, REFUSAL]);

    h.tracker.issues.get('REL-1')!.labels = ['Ready'];
    h.runner.enqueue(assessment(), drafted());
    await reply(h);
    expect((await h.ticket()).blocked).toBe(false);
  });

  it('a comment refused again is answered by the block\'s comment alone', async () => {
    const h = await blocked();
    const comments = h.tracker.comments('REL-1').length;
    await comment(h);

    expect(h.tracker.comments('REL-1')).toHaveLength(comments + 1);
    expect(answers(h, 'ls-1')).toHaveLength(1);
  });

  it('a relaunch that waited in the queue says why in the session that asked for it', async () => {
    const h = await blocked({ concurrency: 1 });
    h.tracker.addIssue({ ...issue, identifier: 'REL-2', labels: ['Ready'] });
    h.runner.enqueue({ ...assessment(), hold: true }, drafted());
    await h.send('ticket.delegated', { linearSessionId: 'ls-2' }, 'REL-2', { actor: 'user-lilian' });
    await ping(h, 'instruction');
    expect(answers(h, 'ls-ping')).toEqual([]);

    h.runner.release(h.runner.requests[0]!.runId);
    await h.orch.drained();
    expect(answers(h, 'ls-ping')).toEqual([REFUSAL]);
  });

  it('a relaunch that fails to launch says why in the session that asked for it', async () => {
    const h = await blocked();
    h.tracker.issues.get('REL-1')!.labels = ['Ready'];
    h.workspaces.prepare = () => Promise.reject(new Error('disk full'));
    await ping(h, 'instruction');

    expect(await h.ticket()).toMatchObject({ blocked: true, blockKind: 'infra' });
    expect(answers(h, 'ls-ping')).toEqual(['Launch error: disk full']);
  });

  it('a question whose answer fails to launch says why in the ping\'s session, and leaves the block as it was', async () => {
    const h = await blocked();
    const before = await h.ticket();
    const comments = h.tracker.comments('REL-1').length;
    h.workspaces.prepare = () => Promise.reject(new Error('disk full'));
    await ping(h, 'question');

    expect(answers(h, 'ls-ping')).toEqual(['Launch error: disk full']);
    expect(await h.ticket()).toMatchObject({ blocked: true, blockedJob: 'intake', blockKind: before.blockKind, blockReason: before.blockReason });
    expect(h.tracker.comments('REL-1')).toHaveLength(comments);
  });

  it('a refusal said outside the ticket\'s session asks for a reply on the ticket', async () => {
    const h = await blocked();
    h.tracker.issues.get('REL-1')!.labels = ['Ready'];
    h.workspaces.prepare = () => Promise.reject(new Error('fix the setup, then reply here.'));
    await ping(h, 'instruction');

    expect(answers(h, 'ls-ping')).toEqual(['Launch error: fix the setup, then reply on the ticket.']);
  });

  it('a queued relaunch refused because the ticket is no longer delegated tells who asked', async () => {
    const h = await blocked({ concurrency: 1 });
    h.tracker.addIssue({ ...issue, identifier: 'REL-2', labels: ['Ready'] });
    h.runner.enqueue({ ...assessment(), hold: true }, drafted());
    await h.send('ticket.delegated', { linearSessionId: 'ls-2' }, 'REL-2', { actor: 'user-lilian' });
    await ping(h, 'instruction');
    // Undelegated behind the engine's back: only the launch sees it.
    await h.store.putTicket({ ...(await h.ticket()), delegated: false });

    h.runner.release(h.runner.requests[0]!.runId);
    await h.orch.drained();
    expect(answers(h, 'ls-ping')).toEqual([expect.stringContaining('no longer delegated')]);
  });
});
