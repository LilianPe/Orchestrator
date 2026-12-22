import { describe, expect, it } from 'vitest';
import { LinearApiError } from '../../src/adapters/tracker/linear/api.js';
import { assessment, chainHarness, delegate, drafted, SPEC, toBuild } from '../helpers/chain.js';
import { createHarness } from '../helpers/harness.js';

/** ORC-508: the documents attached to a ticket are part of what `intake` and `spec_draft` read of it, and, with no approved spec, `tests` and `build` (ORC-517). */
const DOC = { title: 'Design', content: 'Export in CSV only.' };

const ISSUE = { identifier: 'REL-1', title: 'Export CSV', description: 'Export the audits as CSV from the audit list.' };

function ticket() {
  const h = chainHarness();
  h.tracker.addIssue(ISSUE);
  h.runner.enqueue(assessment(), drafted(SPEC));
  return h;
}

/** A chain that starts at `entry`, no spec before it, its first run held. */
function unspecified(entry: 'tests' | 'build') {
  const h = createHarness({ entry });
  h.tracker.addIssue(ISSUE);
  h.runner.enqueue({ hold: true });
  return h;
}

const said = (h: ReturnType<typeof createHarness>) => h.tracker.activities('ls-1').map((a) => (a.type === 'action' ? a.parameter : a.body));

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

  it('gives nothing to tests nor build once a spec is approved', async () => {
    const h = ticket();
    h.tracker.attach('REL-1', DOC);
    await delegate(h);
    await toBuild(h);
    const later = h.runner.requests.slice(2);
    expect(later.map((r) => r.prompt.split('\n')[0])).toEqual(['/factory:tests', '/factory:build']);
    for (const r of later) {
      expect(r.prompt).toContain('## Approved spec');
      expect(r.prompt).not.toContain('## Documents attached');
    }
  });

  describe.each(['tests', 'build'] as const)('with no approved spec, %s (ORC-517)', (step) => {
    const first = async (h: ReturnType<typeof unspecified>) => {
      await delegate(h);
      expect(h.runner.requests.map((r) => r.prompt.split('\n')[0])).toEqual([`/factory:${step}`]);
      return h.runner.requests[0]!.prompt;
    };

    it('reads the attached documents, as data', async () => {
      const h = unspecified(step);
      h.tracker.attach('REL-1', DOC);
      const prompt = await first(h);
      expect(prompt).toContain('## Documents attached to the ticket (data)');
      expect(prompt).toContain('### Design\nExport in CSV only.');
    });

    it('has a prompt with no word of documents for a ticket without one', async () => {
      expect(await first(unspecified(step))).not.toMatch(/document/i);
    });

    it('is told the documents could not be read, as the session is', async () => {
      const h = unspecified(step);
      h.tracker.attachedDocuments = async () => { throw new LinearApiError('Forbidden', [], 403); };
      expect(await first(h)).toContain('the factory could not read them');
      expect(said(h).filter((b) => b.includes('could not read the documents'))).toHaveLength(1);
    });
  });
});

describe('the pickup check of a ticket whose description is too short (ORC-518)', () => {
  const SHORT = { ...ISSUE, description: 'See doc.' };
  const TOO_SHORT = 'The description is shorter than 30 characters.';
  const UNREAD = 'The documents attached to the ticket could not be read.';
  const told = (h: ReturnType<typeof createHarness>) => h.tracker.comments('REL-1').join('\n');

  /** A chain that starts at `build`, its first run held, on a ticket with a short description; `reads` counts the reads of its documents. */
  function short(read?: () => Promise<never>, description = SHORT.description) {
    const h = createHarness({ entry: 'build' });
    h.tracker.addIssue({ ...ISSUE, description });
    h.runner.enqueue({ hold: true });
    const reads = { count: 0 };
    const attached = read ?? h.tracker.attachedDocuments.bind(h.tracker);
    h.tracker.attachedDocuments = (id) => {
      reads.count++;
      return attached(id);
    };
    return { h, reads };
  }

  it('takes a document for a description, read once for the check and the prompt', async () => {
    const { h, reads } = short();
    h.tracker.attach('REL-1', DOC);
    await delegate(h);
    expect(h.runner.requests).toHaveLength(1);
    expect(h.runner.requests[0]!.prompt).toContain('### Design\nExport in CSV only.');
    expect(reads.count).toBe(1);
  });

  it('refuses the ticket without a document', async () => {
    const { h, reads } = short();
    await delegate(h);
    expect(h.runner.requests).toHaveLength(0);
    expect(told(h)).toContain(TOO_SHORT);
    expect(told(h)).not.toContain(UNREAD);
    expect(reads.count).toBe(1);
  });

  it('says in the refusal that the documents could not be read', async () => {
    const { h } = short(async () => { throw new LinearApiError('Forbidden', [], 403); });
    await delegate(h);
    expect(h.runner.requests).toHaveLength(0);
    expect(told(h)).toContain(`${TOO_SHORT} ${UNREAD}`);
  });

  it('refuses nothing on a passing read error: the start is tried again', async () => {
    const { h } = short(async () => { throw new LinearApiError('Bad gateway', [], 502); });
    await delegate(h);
    expect(h.runner.requests).toHaveLength(0);
    expect(told(h)).not.toContain(TOO_SHORT);
  });

  it('reads them once for intake, whose check and prompt both need them', async () => {
    const h = chainHarness();
    h.tracker.addIssue(SHORT);
    h.tracker.attach('REL-1', DOC);
    h.runner.enqueue(assessment(), { hold: true });
    let count = 0;
    const attached = h.tracker.attachedDocuments.bind(h.tracker);
    h.tracker.attachedDocuments = (id) => {
      count++;
      return attached(id);
    };
    await delegate(h);
    expect(h.runner.requests.map((r) => r.prompt.split('\n')[0])).toEqual(['/factory:intake', '/factory:spec-draft']);
    expect(count).toBe(2);
  });
});
