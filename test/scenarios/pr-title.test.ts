import { describe, expect, it } from 'vitest';
import { parseRepoConfig } from '../../src/config/repo-config.js';
import { createHarness } from '../helpers/harness.js';

/** ORC-511: the title of the PR the factory publishes, by the repository's model. */
describe("the title of the factory's PR", () => {
  const DONE = { status: 'done' as const, summary: 'Audits export to CSV.', tests_added: ['src/export.test.ts'], why: '', assumptions: [], risks: [], untested: [], review_hints: [] };

  async function published(config: string, labels: string[], onceVerified = config) {
    let verified = false;
    const h = createHarness({
      sandboxed: true,
      cleanVerify: async () => ((verified = true), { ok: true, failures: [], sha: 'head', tree: 'tree-head', commands: [] }),
      repoConfig: async () => parseRepoConfig(verified ? onceVerified : config),
    });
    h.tracker.addIssue({ identifier: 'REL-1', title: 'Export CSV', description: 'Exporter les audits en CSV depuis la liste des audits.', labels });
    h.runner.enqueue({ output: DONE });
    await h.send('ticket.delegated', { linearSessionId: 'ls-1' });
    return h.publisher.published.map((p) => p.title);
  }

  const MODEL = 'pr_title: { pattern: "{type}({scope}): {title} ({id})", scopes: { API: api } }\n';

  it("follows the repository's model: the type its branches give the ticket's labels, the scope its scopes give", async () => {
    expect(await published(MODEL, ['bug', 'api'])).toEqual(['fix(api): Export CSV (REL-1)']);
  });

  it('has no empty parentheses for a ticket with no label of the scopes', async () => {
    expect(await published(MODEL, [])).toEqual(['feat: Export CSV (REL-1)']);
  });

  it('gives a ticket with no label of the scopes their `default`', async () => {
    expect(await published(MODEL.replace('API: api', 'API: api, default: core'), [])).toEqual(['feat(core): Export CSV (REL-1)']);
  });

  it("takes the model the run's launch read: a merge on the default branch meanwhile changes nothing", async () => {
    expect(await published(MODEL, ['API'], '')).toEqual(['feat(api): Export CSV (REL-1)']);
  });

  it('is unchanged for a repository without a model', async () => {
    expect(await published('', ['Bug'])).toEqual(['REL-1 Export CSV']);
  });
});
