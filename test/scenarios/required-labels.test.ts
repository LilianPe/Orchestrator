import { describe, expect, it } from 'vitest';
import { approveSpec, assessment, chainHarness, delegate, drafted, RED_ASSERTION, SPEC, tested, toBuild } from '../helpers/chain.js';
import { createHarness } from '../helpers/harness.js';

const DESCRIPTION = 'Export the audits as CSV from the audit list.\n\nAcceptance criteria:\n1. A CSV button downloads the list.';
const issue = { identifier: 'REL-1', title: 'Export CSV', description: DESCRIPTION };
const skills = (h: ReturnType<typeof createHarness>) => h.runner.requests.map((r) => r.prompt.split('\n')[0]);
const reply = (h: ReturnType<typeof createHarness>) =>
  h.send('session.prompted', { linearSessionId: 'ls-1', body: 'Label added.', author: 'Lilian', ack: true, kind: 'instruction' }, 'REL-1', { actor: 'user-lilian' });
const setLabels = (h: ReturnType<typeof createHarness>, ...labels: string[]) => {
  h.tracker.issues.get('REL-1')!.labels = labels;
};

describe('the labels a repository requires to start a ticket (ORC-509)', () => {
  it('blocks a ticket with none of them before any run, intake included, and names them; a reply once one is set starts it', async () => {
    const h = chainHarness({ requiredLabels: ['Ready', 'No design'] });
    h.tracker.addIssue(issue);
    await delegate(h);
    expect(h.runner.requests).toEqual([]);
    expect(h.workspaces.prepared).toEqual([]);
    expect(await h.ticket()).toMatchObject({ blocked: true, blockKind: 'pickup', blockedJob: 'intake' });
    expect(h.tracker.comments('REL-1').at(-1)).toContain('"Ready", "No design"');
    expect(h.tracker.comments('REL-1').at(-1)).toContain('Read the labels of the ticket: none.');

    // Replied to without the label: blocked again, still nothing run.
    await reply(h);
    expect(h.runner.requests).toEqual([]);
    expect((await h.ticket()).blocked).toBe(true);

    setLabels(h, 'No design');
    h.runner.enqueue(assessment(), drafted());
    await reply(h);
    expect(skills(h)).toEqual(['/factory:intake', '/factory:spec-draft']);
    expect((await h.ticket()).blocked).toBe(false);
  });

  it('writes one « Got it. » and one block comment for delegations repeated while nothing ran, each session answered (ORC-536)', async () => {
    const h = chainHarness({ requiredLabels: ['Ready'] });
    h.tracker.addIssue(issue);
    for (const linearSessionId of ['ls-1', 'ls-2', 'ls-3']) await h.send('ticket.delegated', { linearSessionId, ack: true }, 'REL-1', { actor: 'user-lilian' });
    await h.orch.drained();
    const comments = h.tracker.comments('REL-1');
    expect(comments.filter((c) => c === 'Got it.')).toHaveLength(1);
    expect(comments.filter((c) => c.startsWith('🔴 Blocked'))).toHaveLength(1);
    // Each new session is answered, and told why nothing starts.
    for (const session of ['ls-2', 'ls-3']) expect(h.tracker.activities(session)).toEqual([{ type: 'thought', body: expect.stringMatching(/^Got it\. Still blocked: .*"Ready"/) }]);
  });

  it('writes the block comment once for relaunches that block for the same reason, and says so in the session (ORC-536)', async () => {
    const h = chainHarness({ requiredLabels: ['Ready'] });
    h.tracker.addIssue(issue);
    await h.send('ticket.delegated', { linearSessionId: 'ls-1', ack: true }, 'REL-1', { actor: 'user-lilian' });
    const blocked = () => h.tracker.comments('REL-1').filter((c) => c.startsWith('🔴 Blocked'));
    await reply(h);
    await reply(h);
    expect(blocked()).toHaveLength(1);
    expect(h.tracker.activities('ls-1').filter((a) => a.body.startsWith('Still blocked at step intake: ') && a.body.includes('"Ready"'))).toHaveLength(2);

    // Another reason (the labels the repository requires changed): told in full.
    h.project.requiredLabels = ['Approved'];
    await reply(h);
    expect(blocked()).toHaveLength(2);
    expect(blocked().at(-1)).toContain('"Approved"');
  });

  it('starts a ticket that carries one of them', async () => {
    const h = chainHarness({ requiredLabels: ['Ready'] });
    h.tracker.addIssue({ ...issue, labels: ['Ready'] });
    h.runner.enqueue(assessment(), drafted());
    await delegate(h);
    await toBuild(h, { build: [{ events: [{ kind: 'text', text: 'Done.' }] }] });
    expect(skills(h)).toEqual(['/factory:intake', '/factory:spec-draft', '/factory:tests', '/factory:build']);
  });

  it('asks for one again before `tests`, while no session is open yet', async () => {
    const h = chainHarness({ requiredLabels: ['Ready'] });
    h.tracker.addIssue({ ...issue, labels: ['Ready'] });
    h.runner.enqueue(assessment(), drafted());
    await delegate(h);
    setLabels(h);
    await approveSpec(h);
    expect(skills(h)).toEqual(['/factory:intake', '/factory:spec-draft']);
    expect(await h.ticket()).toMatchObject({ blocked: true, blockKind: 'pickup', blockedJob: 'tests' });

    setLabels(h, 'Ready');
    h.checks.failNext(RED_ASSERTION);
    h.runner.enqueue(tested(), { events: [{ kind: 'text', text: 'Done.' }] });
    await reply(h);
    expect(skills(h).slice(2)).toEqual(['/factory:tests', '/factory:build']);
  });

  it('does not ask again when spec_check sends the draft back, which keeps what was refused', async () => {
    const h = chainHarness({ requiredLabels: ['Ready'] });
    h.tracker.addIssue({ ...issue, labels: ['Ready'] });
    h.runner.enqueue(assessment(), { ...drafted({ ...SPEC, criteria: [] }), hold: true }, drafted());
    await delegate(h);
    setLabels(h);
    h.runner.release(h.runner.requests.at(-1)!.runId);
    await h.orch.drained();
    expect(skills(h)).toEqual(['/factory:intake', '/factory:spec-draft', '/factory:spec-draft']);
    expect(h.runner.requests.at(-1)!.prompt).toContain('No acceptance criterion');
    expect((await h.ticket()).blocked).toBe(false);
  });

  it('does not ask again when a cut run is started again', async () => {
    const h = chainHarness({ requiredLabels: ['Ready'] });
    h.tracker.addIssue({ ...issue, labels: ['Ready'] });
    h.runner.enqueue(assessment(), { hold: true }, drafted());
    await delegate(h);
    setLabels(h);
    const runId = h.runner.requests.at(-1)!.runId;
    h.runner.forget(runId);
    await h.restart();
    await h.orch.drained();
    expect(skills(h)).toEqual(['/factory:intake', '/factory:spec-draft', '/factory:spec-draft']);
    expect((await h.ticket()).blocked).toBe(false);
  });

  it('changes nothing for a repository without the option', async () => {
    const h = chainHarness();
    h.tracker.addIssue(issue);
    h.runner.enqueue(assessment(), drafted());
    await delegate(h);
    expect(skills(h)).toEqual(['/factory:intake', '/factory:spec-draft']);
  });

  it('on a chain started at build, a label removed once the session is open holds nothing back', async () => {
    const h = createHarness({ requiredLabels: ['Ready'] });
    h.tracker.addIssue({ ...issue, labels: ['Ready'] });
    h.runner.enqueue({ events: [{ kind: 'text', text: 'Done.' }] }, { events: [{ kind: 'text', text: 'Fixed.' }] });
    await h.send('ticket.delegated', { linearSessionId: 'ls-1' });
    setLabels(h);
    await h.send('session.prompted', { linearSessionId: 'ls-1', body: 'Also the header row.', author: 'Lilian', ack: true, kind: 'instruction' });
    await h.advance(180_000);
    expect(h.runner.requests).toHaveLength(2);
    expect((await h.ticket()).blocked).toBe(false);
  });
});
