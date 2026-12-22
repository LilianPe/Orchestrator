import { describe, expect, it } from 'vitest';
import { FakeForge } from '../adapters/forge/fake.js';
import { FakeTracker } from '../adapters/tracker/fake.js';
import type { TrackerIssue } from '../adapters/tracker/types.js';
import { ownWork } from './intake-checks.js';
import type { PickupCheck } from './workflow.js';
import { missingLabel, pickupFailures, searchDuplicates } from './pickup.js';

const issue = (description: string): TrackerIssue => ({
  identifier: 'REL-3', title: 'Export CSV', description, url: 'u', stateName: 'Todo', stateType: 'unstarted', labels: [], teamKey: 'REL', priority: 0, createdAt: 0,
});

describe('pickupFailures', () => {
  it('returns no failure for a good ticket', () => {
    const d = 'Une description complète.\nCritères d’acceptation : export CSV.';
    expect(pickupFailures(['has_description', 'not_started', 'has_acceptance_criteria'], issue(d))).toEqual([]);
  });

  it('reports each failing check of the text; not_started is the duplicate search\'s (ORC-207)', () => {
    expect(pickupFailures(['has_description', 'not_started', 'has_acceptance_criteria'], issue('court'))).toEqual([
      'The description is shorter than 30 characters.',
      'The description has no acceptance criteria.',
    ]);
  });

  describe('the documents attached to the ticket count as its description (ORC-518)', () => {
    const checks: PickupCheck[] = ['has_description', 'has_acceptance_criteria'];
    const doc = (content: string) => ({ title: 'Design', content });
    const refused = ['The description is shorter than 30 characters.', 'The description has no acceptance criteria.'];

    it('a document with content passes has_description', () => {
      expect(pickupFailures(['has_description'], issue('court'), undefined, [doc('Export in CSV only.')])).toEqual([]);
    });

    it('criteria written in a document only pass has_acceptance_criteria', () => {
      expect(pickupFailures(checks, issue('court'), undefined, [doc('Context.'), doc('## Definition of done\n- the file opens')])).toEqual([]);
    });

    it('refuses as before without a document, or with empty ones', () => {
      expect(pickupFailures(checks, issue('court'), undefined, [])).toEqual(refused);
      expect(pickupFailures(checks, issue('court'), undefined, [doc(''), doc(' \n ')])).toEqual(refused);
    });

    it('judges the description alone when the documents could not be read, and says it once', () => {
      expect(pickupFailures(checks, issue('court'), undefined, 'unread')).toEqual([...refused, 'The documents attached to the ticket could not be read.']);
      expect(pickupFailures(checks, issue('Export the list as CSV. Acceptance criteria: it opens.'), undefined, 'unread')).toEqual([]);
      expect(pickupFailures(['not_started'], issue('court'), 'Work exists.', 'unread')).toEqual(['Work exists.']);
    });
  });

  describe('has_acceptance_criteria recognizes criteria written otherwise (ORC-353)', () => {
    const passes = (d: string) => expect(pickupFailures(['has_acceptance_criteria'], issue(d)), d).toEqual([]);
    const fails = (d: string) => expect(pickupFailures(['has_acceptance_criteria'], issue(d)), d).toEqual(['The description has no acceptance criteria.']);

    it('a section of its own, whatever it is called among the usual names', () => {
      passes('Export the list.\n\n## Definition of done\n- the file opens in a spreadsheet');
      passes('Export the list.\n\n**Expected behavior**\n- the file opens in a spreadsheet');
      passes('Exporter la liste.\n\n### Résultat attendu :\n- le fichier s’ouvre dans un tableur');
      passes('Export the list.\n\nAcceptance tests:\n1. the file opens');
    });

    it('numbered or bulleted « Given / Étant donné … then / alors » examples, on one line or several', () => {
      passes('Exporter la liste.\n\n1. Étant donné une liste de 3 lignes, quand j’exporte, alors le CSV a 3 lignes.\n2. Étant donné une liste vide, quand j’exporte, alors le CSV n’a que l’en-tête.');
      passes('Export the list.\n\n- Given a list of 3 rows\n  When I export it\n  Then the CSV has 3 rows');
      passes('Export the list.\n\n- Given a list of 3 rows\n- When I export it\n- Then the CSV has 3 rows');
      passes('Exporter la liste.\n\n1. Étant donné une liste vide\n2. Quand j’exporte\n3. Alors le CSV n’a que l’en-tête');
      passes('Export the list.\n\nScenario: empty list\n  Given an empty list\n  When I export it\n  Then the CSV holds the header only');
    });

    it('a checklist', () => {
      passes('Export the list.\n\n- [ ] the CSV has a header row\n- [x] the dates are ISO 8601');
    });

    it('still refuses a description with none of them', () => {
      fails('Export the list of tickets as a CSV file for the finance team.');
      fails('Export the list.\n\n- one column per field\n- dates as ISO 8601');
      // A « given » in passing, with no « then » of its own: no example.
      fails('Given the deadline, export the list as a CSV file for the finance team.');
      // A section named but empty is no criteria.
      fails('Export the list.\n\n## Definition of done\n');
    });
  });
});

describe('the labels a repository requires to start a ticket (ORC-509)', () => {
  it('passes without the option, whatever the ticket carries', () => {
    expect(missingLabel(undefined, [])).toBeUndefined();
  });

  it('one of the listed labels is enough, whatever its case', () => {
    expect(missingLabel(['Ready', 'No design'], ['bug', 'no design'])).toBeUndefined();
    expect(missingLabel(['Ready'], ['READY '])).toBeUndefined();
  });

  it('names the expected labels when the ticket carries none', () => {
    expect(missingLabel(['Ready', 'No design'], ['bug', 'Readyish'])).toBe(
      'The ticket has none of the labels this repository requires to start one (`repos[].required_labels` in factory.yml): "Ready", "No design".',
    );
  });
});

describe('the duplicate search (ORC-207)', () => {
  it("not_started fails with the ticket's own work when it is listed, and only then", () => {
    const own = 'This ticket already has work on the forge: u (branch factory/rel-3-old).';
    const d = 'Une description complète.\nCritères d’acceptation : export CSV.';
    expect(pickupFailures(['has_description', 'not_started'], issue(d), own)).toEqual([own]);
    expect(pickupFailures(['has_description'], issue(d), own)).toEqual([]);
    expect(pickupFailures(['not_started'], issue(d))).toEqual([]);
  });

  it('reads the open PRs, the recent branches and the close tickets; its own work is named by its PR from them', async () => {
    const forge = new FakeForge();
    forge.openPullRequests = [
      { number: 5, url: 'https://github.test/pr/5', title: 'Mine', branch: 'factory/rel-3-export-csv', fork: false, files: ['a.ts'], filesTotal: 1 },
      { number: 6, url: 'https://github.test/pr/6', title: 'Theirs', branch: 'feat/x', fork: false, files: ['b.ts'], filesTotal: 1 },
    ];
    forge.branchNames = ['main', 'factory/rel-3-export-csv', 'feat/x'];
    const tracker = new FakeTracker();
    tracker.addIssue({ identifier: 'REL-3', title: 'Export CSV' });
    tracker.addIssue({ identifier: 'REL-8', title: 'Export CSV for invoices' });
    const found = await searchDuplicates(issue('x'), '/r', { forge, tracker });
    expect(ownWork('REL-3', await forge.branches('/r', 'factory/rel-3-'), found.prs)).toContain('https://github.test/pr/5');
    expect(found.activeWork).toContain('https://github.test/pr/6');
    expect(found.activeWork).toContain('`b.ts`');
    expect(found.activeWork).toContain('REL-8');
    expect(found.activeWork).not.toContain('pr/5');
  });

  it('a forge that does not answer throws: never an empty list', async () => {
    const forge = new FakeForge();
    forge.offline = true;
    await expect(searchDuplicates(issue('x'), '/r', { forge, tracker: new FakeTracker() })).rejects.toThrow(/unreachable/);
  });
});
