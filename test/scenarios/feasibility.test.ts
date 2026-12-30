import { describe, expect, it } from 'vitest';
import { parseRepoConfig } from '../../src/config/repo-config.js';
import { assessment, chainHarness, delegate, drafted, SPEC, toBuild } from '../helpers/chain.js';

/** `intake` and `spec_draft` say at reading whether the ticket can be built and checked (ORC-547). */
const CONFIG = 'commands:\n  test: npm test --\n  lint: npm run lint\nmax_diff: { files: 8, lines: 200 }\n';
const DONE = { events: [{ kind: 'text' as const, text: 'Done.' }] };
const VERIFY = '## What the factory can verify';
const SIZE = '## What one pull request holds';

type Harness = ReturnType<typeof chainHarness>;
const skills = (h: Harness) => h.runner.requests.map((r) => r.prompt.split('\n')[0]);
const asked = (h: Harness) => h.tracker.activities().filter((a) => a.type === 'elicitation');
const published = (h: Harness) => h.tracker.comments('REL-1').join('\n');

function harness() {
  const h = chainHarness({ repoConfig: async () => parseRepoConfig(CONFIG) });
  h.tracker.addIssue({ identifier: 'REL-1', title: 'Export CSV', description: 'Export the audits as CSV.\n\nAcceptance criteria:\n1. A CSV button downloads the list.' });
  return h;
}

describe('feasibility said at reading (ORC-547)', () => {
  it('a feasible ticket gains no question and no step', async () => {
    const h = harness();
    h.runner.enqueue(assessment(), drafted());
    await delegate(h);
    await toBuild(h, { build: [DONE] });

    expect(skills(h)).toEqual(['/factory:intake', '/factory:spec-draft', '/factory:tests', '/factory:build']);
    expect(asked(h)).toEqual([]);
    expect(published(h)).not.toContain('Cannot be verified');
  });

  it('spec_draft is given the commands and what the sandbox cannot do, intake the size of one PR, the later steps neither', async () => {
    const h = harness();
    h.runner.enqueue(assessment(), drafted());
    await delegate(h);
    await toBuild(h, { build: [DONE] });

    const [intake, spec, tests, build] = h.runner.requests.map((r) => r.prompt);
    expect(spec).toContain(VERIFY);
    expect(spec).toContain('- `test`: `npm test --`');
    expect(spec).toContain('- `lint`: `npm run lint`');
    expect(spec).toContain('No network');
    expect(intake).toContain(SIZE);
    expect(intake).toContain('at most 8 files and 200 changed lines');
    expect(intake).not.toContain(VERIFY);
    expect(spec).not.toContain(SIZE);
    for (const later of [tests, build]) expect(later).not.toMatch(/## What (the factory can verify|one pull request holds)/);
  });

  it('a criterion no command can verify is flagged with its reason when the spec is published, before the approval', async () => {
    const h = harness();
    h.runner.enqueue(assessment(), drafted({ ...SPEC, unverifiable: [{ criterion: 1, reason: 'it needs a browser' }] }));
    await delegate(h);

    expect((await h.ticket()).spec?.approval).toBeUndefined();
    expect(published(h)).toContain('- Criterion 1: it needs a browser');
  });

  it('a ticket too big for one PR, a feature here, gets a proposed split at the end of intake, and nothing is created or started', async () => {
    const h = harness();
    const split = [{ title: 'Export the audits', summary: 'The CSV of the list.' }, { title: 'Export the scores', summary: 'Same for scores.' }];
    h.runner.enqueue(assessment({ size: 'xl', scope: { refuse: 'This feature is past what one pull request holds.', split } }));
    await delegate(h);

    expect(asked(h)).toHaveLength(1);
    expect(asked(h)[0]!.body).toContain('Proposed split, not created: 1. Export the audits: The CSV of the list. 2. Export the scores');
    expect(skills(h)).toEqual(['/factory:intake']);
  });
});
