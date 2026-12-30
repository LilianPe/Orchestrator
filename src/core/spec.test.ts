import { describe, expect, it } from 'vitest';
import { parseAgentOutput, parseSubmittedResult } from './agent-output.js';
import { formatSpec, publishedSpec, specCheck, specSummary, type Spec } from './spec.js';

const SPEC: Spec = {
  goal: 'Export the audits as CSV.',
  out_of_scope: [],
  criteria: ['Given 2 audits, when I click CSV, then a file of 3 lines downloads.'],
  files: ['src/export.ts'],
  architecture: 'None.',
  risks: [],
  assumed: [],
};
const result = (spec: unknown) => ({ status: 'done', summary: 'Drafted.', tests_added: [], why: '', assumptions: [], risks: [], untested: [], review_hints: [], spec });

describe('spec_check (ORC-212)', () => {
  it('passes a spec with every section and a criterion, empty lists included', () => {
    expect(specCheck(SPEC)).toEqual([]);
  });

  it('names each missing section, an empty criteria list, and a property without its statement, domain or target', () => {
    expect(specCheck({ ...SPEC, goal: ' ', files: undefined, criteria: [], properties: [{ statement: 'sorted', domain: 'any list' }, { statement: 'a', domain: 'b', target: 'c' }] })).toEqual([
      'Section `goal` is missing.',
      'Section `files` is missing.',
      'No acceptance criterion: at least one is required.',
      'Property 1 has no target.',
    ]);
  });

  it('requires each decision of the ticket in the spec, with the answer the human gave', () => {
    const decisions = [{ question: 'CSV or XLSX?', answer: 'CSV' }];
    expect(specCheck(SPEC, decisions)).toEqual(['The decision « CSV or XLSX? » is not in `decisions`.']);
    expect(specCheck({ ...SPEC, decisions: [{ question: 'CSV or XLSX?', answer: 'XLSX' }] }, decisions)).toEqual(['The decision « CSV or XLSX? » was answered « CSV », not « XLSX ».']);
    expect(specCheck({ ...SPEC, decisions: [{ question: 'CSV or XLSX?', answer: 'CSV' }] }, decisions)).toEqual([]);
  });

  it('an empty criterion among others is refused: each one becomes a test', () => {
    expect(specCheck({ ...SPEC, criteria: ['Given a, then b.', ' '] })).toEqual(['Criterion 2 is empty.']);
  });

  it('a result without spec fails it', () => {
    expect(specCheck(undefined)).toEqual(['No `spec` in the result.']);
  });
});

// What the factory reads back in a text of the agent are JSON keys and copies, never a word of English (ORC-512).
describe('a result written in another language (ORC-512)', () => {
  const decision = { question: 'Faut-il exporter les archivés ?', answer: 'Non, jamais.' };
  const french: Spec = {
    goal: 'Exporter les scores en CSV.',
    out_of_scope: [],
    criteria: ['Étant donné trois scores, quand on exporte, alors le fichier a trois lignes et un en-tête.'],
    files: ['src/export.ts'],
    architecture: 'Aucun',
    risks: ['L’encodage des accents à l’ouverture dans un tableur.'],
    assumed: [],
    decisions: [decision],
  };

  it('passes spec_check, its decisions copied word for word', () => {
    expect(specCheck(french, [decision])).toEqual([]);
  });

  it('is accepted by submit_result, its accented prose no blob to the output policy', () => {
    const submitted = { ...result(french), summary: 'Spécification prête : vérifiez particulièrement l’en-tête. Überprüfungsergebnisse zusammengefasst.', why: 'Demandé par l’équipe.', risks: french.risks };
    expect(parseSubmittedResult(submitted)).toMatchObject({ ok: true });
  });
});

describe('the spec as published (ORC-212)', () => {
  it('shows every section in a fixed order, « assumed without verification » even empty', () => {
    const text = formatSpec({ ...SPEC, decisions: [{ question: 'CSV or XLSX?', answer: 'CSV' }] });
    expect(text.split('\n\n').map((s) => s.split('\n')[0])).toEqual([
      '**Goal**', '**Out of scope**', '**Acceptance criteria**', '**Decisions**', '**Files**', '**Architecture impact**', '**Risks**', '**Assumed without verification**',
    ]);
    expect(text).toContain('**Assumed without verification**\n- (none)');
    expect(text).toContain('1. Given 2 audits');
  });

  it('the result schema takes a spec with sections missing (spec_check judges it), but not an unknown key; submit_result refuses one too long to publish', () => {
    expect(parseAgentOutput(result({ criteria: [] })).ok).toBe(true);
    expect(parseAgentOutput(result({ ...SPEC, extra: 1 })).ok).toBe(false);
    const long = parseSubmittedResult(result({ ...SPEC, criteria: Array.from({ length: 20 }, () => 'x'.repeat(500)) }));
    expect(long).toMatchObject({ ok: false, error: expect.stringContaining('spec: the spec makes a message of') });
  });
});

describe('a criterion no command can verify (ORC-547)', () => {
  const flagged: Spec = { ...SPEC, criteria: [...SPEC.criteria!, 'Given Safari, when I click CSV, then the file downloads.'], unverifiable: [{ criterion: 2, reason: 'no browser in the sandbox' }] };

  it('is listed with its reason under the criteria, and changes nothing of a spec without one', () => {
    expect(formatSpec(flagged)).toContain('**Cannot be verified by any command**\n- Criterion 2: no browser in the sandbox');
    expect(formatSpec({ ...SPEC, unverifiable: [] })).toBe(formatSpec(SPEC));
    expect(formatSpec(SPEC)).not.toContain('Cannot be verified');
  });

  it('is said in the messages that do not show the whole spec', () => {
    const at = { version: 1, risk: 'low' };
    const doc = { title: 'REL-1: spec, version 1', url: 'https://example.test/doc' };
    for (const text of [publishedSpec(flagged, at), specSummary(flagged, at, doc)]) expect(text).toContain('Cannot be verified by any command: criterion 2.');
    for (const text of [publishedSpec(SPEC, at), specSummary(SPEC, at, doc)]) expect(text).not.toContain('Cannot be verified');
  });

  it('names a criterion flagged twice once', () => {
    const twice: Spec = { ...flagged, unverifiable: [...flagged.unverifiable!, { criterion: 2, reason: 'no network either' }] };
    expect(publishedSpec(twice, { version: 1, risk: 'low' })).toContain('Cannot be verified by any command: criterion 2.');
  });

  it('spec_check refuses a flag on a criterion the spec has not, or without a reason', () => {
    expect(specCheck(flagged)).toEqual([]);
    expect(specCheck({ ...SPEC, unverifiable: [{ criterion: 3, reason: 'x' }, { criterion: 1, reason: ' ' }] })).toEqual([
      '`unverifiable` names criterion 3, which the spec does not have.',
      '`unverifiable` gives no reason for criterion 1.',
    ]);
  });
});
