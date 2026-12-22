import { describe, expect, it } from 'vitest';
import { LinearApiError } from '../../src/adapters/tracker/linear/api.js';
import { assessment, chainHarness, delegate, drafted, SPEC } from '../helpers/chain.js';

/** ORC-508: the documents attached to a ticket are part of what `intake` and `spec_draft` read of it. */
const DOC = { title: 'Design', content: 'Export in CSV only.' };

function ticket() {
  const h = chainHarness();
  h.tracker.addIssue({ identifier: 'REL-1', title: 'Export CSV', description: 'Export the audits as CSV from the audit list.' });
  h.runner.enqueue(assessment(), drafted(SPEC));
  return h;
}

const said = (h: ReturnType<typeof ticket>) => h.tracker.activities('ls-1').map((a) => (a.type === 'action' ? a.parameter : a.body));

describe('the documents attached to a ticket (ORC-508)', () => {
  it('gives their title and content to intake, then to spec_draft', async () => {
    const h = ticket();
    h.tracker.attach('REL-1', DOC);
    await delegate(h);
    expect(h.runner.requests.map((r) => r.prompt.split('\n')[0])).toEqual(['/factory:intake', '/factory:spec-draft']);
    for (const r of h.runner.requests) expect(r.prompt).toContain('### Design\nExport in CSV only.');
  });

  it('adds nothing to the prompt of a ticket without document', async () => {
    const h = ticket();
    await delegate(h);
    expect(h.runner.requests).toHaveLength(2);
    for (const r of h.runner.requests) expect(r.prompt).not.toMatch(/document/i);
  });

  it('runs without documents it cannot read, and says so to the agent and in the session', async () => {
    const h = ticket();
    h.tracker.attachedDocuments = async () => { throw new LinearApiError('Forbidden', [], 403); };
    await delegate(h);
    expect(h.runner.requests).toHaveLength(2);
    for (const r of h.runner.requests) expect(r.prompt).toContain('the factory could not read them');
    expect(said(h).filter((b) => b.includes('could not read the documents'))).toHaveLength(2);
  });

  it('tells the session when a document is cut to fit the prompt', async () => {
    const h = ticket();
    h.tracker.attach('REL-1', { title: 'Long', content: 'x'.repeat(100_000) });
    await delegate(h);
    expect(h.runner.requests[0]!.prompt).toContain('[… truncated: ');
    expect(said(h).some((b) => b.includes('truncated'))).toBe(true);
  });

  it('starts no run on a passing read error: the start is tried again', async () => {
    const h = ticket();
    h.tracker.attachedDocuments = async () => { throw new LinearApiError('Bad gateway', [], 502); };
    await delegate(h);
    expect(h.runner.requests).toHaveLength(0);
  });
});
