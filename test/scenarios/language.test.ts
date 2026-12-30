import { describe, expect, it } from 'vitest';
import { parseRepoConfig } from '../../src/config/repo-config.js';
import { createHarness } from '../helpers/harness.js';
import { linearIngest, signedDelegation } from '../helpers/linear-webhook.js';

const CLEAR = { identifier: 'REL-1', title: 'Export CSV', description: 'Exporter les audits en CSV depuis la liste des audits.' };
const STATUS = { linearSessionId: 'as-1', body: '/status', author: 'Lilian', ack: true as const, kind: 'command' as const };

/** A delegation the webhook brought, then `/status`, in a repository whose configuration is `yaml`. */
async function delegated(yaml: string, ticketId = 'REL-1') {
  const h = createHarness({ repoConfig: async () => parseRepoConfig(yaml) });
  h.tracker.addIssue({ ...CLEAR, identifier: ticketId });
  h.runner.enqueue({ events: [{ kind: 'tool', name: 'Read', input: '' }], hold: true });
  const { raw, headers } = signedDelegation(h.clock.now(), ticketId);
  await linearIngest((e) => h.orch.accept(e), { now: () => h.clock.now() })(raw, headers);
  await h.orch.drained();
  return h;
}

describe('the language of the factory’s messages (ORC-537)', () => {
  it('writes the ack, the plan, the live feed and /status in French', async () => {
    const h = await delegated('agent_language: fr\n');
    await h.send('session.prompted', STATUS);

    expect(h.tracker.comments('REL-1')).toEqual(['Bien reçu.']);
    expect(h.tracker.activities('as-1')[0]).toEqual({ type: 'thought', body: 'Bien reçu.' });
    expect(h.tracker.plans('as-1')[0]![0]).toEqual({ content: 'Comprendre', status: 'inProgress' });
    expect(h.tracker.activities('as-1')).toContainEqual(expect.objectContaining({ type: 'action', action: 'Lecture du code' }));
    expect(h.tracker.activities('as-1')).toContainEqual(expect.objectContaining({ body: expect.stringMatching(/^État : [\s\S]*Messages en attente pour l’agent : 0$/) }));
  });

  it.each(['', 'agent_language: en\n', 'agent_language: de\n'])('writes them in English with %o', async (yaml) => {
    const h = await delegated(yaml);
    expect(h.tracker.comments('REL-1')).toEqual(['Got it.']);
    expect(h.tracker.plans('as-1')[0]![0]).toEqual({ content: 'Understand', status: 'inProgress' });
    expect(h.tracker.activities('as-1')).toContainEqual(expect.objectContaining({ type: 'action', action: 'Reading the code' }));
  });

  it('answers in English a ticket whose repository is not known', async () => {
    const h = await delegated('agent_language: fr\n', 'ZZZ-1');
    expect(h.tracker.comments('ZZZ-1')[0]).toBe('Got it.');
  });
});
