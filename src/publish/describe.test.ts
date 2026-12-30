import { describe, expect, it } from 'vitest';
import { parseAgentOutput, parseSubmittedResult, type AgentOutput } from '../core/agent-output.js';
import { readQuality, worstOfQuality } from '../checks/diff-quality.js';
import { CRITERIA_MARKS, criteriaSection, describePr, formatRecap, MEASURE_ROOM, PR_SECTIONS, type PrFacts } from './describe.js';
import type { CriterionStatus } from '../checks/criteria-tests.js';
import { OUTPUT_LIMITS } from './output-limits.js';
import { OutputPolicy, OutputRefused } from './output-policy.js';

const output = (over: Partial<AgentOutput> = {}): AgentOutput => ({ status: 'done', summary: 'Audits export to CSV from their list.', tests_added: [], why: '', assumptions: [], risks: [], untested: [], review_hints: [], ...over });
const facts = (over: Partial<PrFacts> = {}): PrFacts => ({ ticketId: 'REL-1', title: 'Export CSV', sha: 'abc123def4567890', commands: ['npm test'], ...over });
const full = output({
  why: 'Auditors copy the list by hand.',
  summary: 'An Export button on the list of audits writes a CSV.',
  assumptions: ['the list holds at most 10,000 audits'],
  risks: ['large lists are slow'],
  untested: ['Safari download'],
  trusted: ['papaparse quotes fields as RFC 4180 says'],
  review_hints: [{ file: 'src/export.ts', reason: 'the quoting' }],
  tests_added: ['src/export.test.ts'],
});
/** The body cut at its headings: the text under each, in order. */
const sections = (body: string) => [...body.matchAll(/^## (.+)\n([\s\S]*?)(?=^## |(?![\s\S]))/gm)].map(([, title, text]) => ({ title: title!, text: text!.trim() }));
const base64 = (n: number) => Buffer.from(Array.from({ length: n }, (_, i) => (i * 7919) % 251)).toString('base64');

describe('describePr (ORC-195)', () => {
  it("criterion 1: the reviewer's fixed order, each field of the structured output under its own heading", () => {
    const got = sections(describePr(full, facts()).body);
    expect(got.map((s) => s.title)).toEqual(['Why', 'What changes', 'Assumptions', 'Risks', 'Untested', 'Acceptance criteria', 'Trusted without verification', 'Where to look first', 'Evidence']);
    expect(PR_SECTIONS).toEqual(got.map((s) => s.title));
    expect(got).toEqual([
      { title: 'Why', text: 'Auditors copy the list by hand.' },
      { title: 'What changes', text: 'An Export button on the list of audits writes a CSV.' },
      { title: 'Assumptions', text: '- the list holds at most 10,000 audits' },
      { title: 'Risks', text: '- large lists are slow' },
      { title: 'Untested', text: '- Safari download' },
      { title: 'Acceptance criteria', text: expect.stringContaining('No approved spec') },
      { title: 'Trusted without verification', text: '- papaparse quotes fields as RFC 4180 says' },
      { title: 'Where to look first', text: '- `src/export.ts`: the quoting' },
      { title: 'Evidence', text: expect.stringContaining('`npm test`') },
    ]);
  });

  it("adds the factory's two worst measures under the agent's hints in « Where to look first » (ORC-280)", () => {
    const lookFirst = ['`src/a.ts:1-8` `grade`: CRAP 90 (CC 9, coverage 0 %)', '`pkg/d.py:1-6` and `lib/c.py:1-6`: similarity 0.90'];
    const text = sections(describePr(full, facts({ lookFirst })).body).find((s) => s.title === 'Where to look first')!.text;
    expect(text).toBe(`- \`src/export.ts\`: the quoting\n\n**Measured by the factory** (\`factory/qualité-diff\`):\n- ${lookFirst[0]}\n- ${lookFirst[1]}`);
    const alone = sections(describePr(undefined, facts({ lookFirst: lookFirst.slice(0, 1) })).body).find((s) => s.title === 'Where to look first')!.text;
    expect(alone).toContain(`**Measured by the factory** (\`factory/qualité-diff\`):\n- ${lookFirst[0]}`);
  });

  it('the room kept for the factory\'s facts holds the two worst measures at their longest (ORC-280)', () => {
    // Paths and names as long as `readQuality` keeps them, with a backquote, which widens their code spans.
    const long = (c: string) => `\`${c.repeat(200)}`;
    const span = (c: string) => ({ path: long(c), start: 99_999, end: 99_999 });
    const report = { functions: [{ ...span('f'), name: long('n'), cc: 999, coverage: 99.9, crap: 99_999.9 }], pairs: [{ score: 0.99, left: span('l'), right: span('r') }] };
    const added = new Map([[long('f'), new Set([99_999])], [long('l'), new Set([99_999])]]);
    const worst = worstOfQuality(readQuality({ code: 0, stdout: JSON.stringify(report), stderr: '' }, added));
    expect(worst).toHaveLength(2);
    const grown = describePr(full, facts({ lookFirst: worst })).body.length - describePr(full, facts()).body.length;
    expect(grown).toBeLessThanOrEqual(MEASURE_ROOM);
  });

  it('criterion 1: an empty field keeps its place, said empty, so the order never moves', () => {
    const got = sections(describePr(output(), facts()).body);
    expect(got.map((s) => s.title)).toEqual([...PR_SECTIONS]);
    expect(got.find((s) => s.title === 'Risks')?.text).toBe('_None stated._');
    expect(got.find((s) => s.title === 'Trusted without verification')?.text).toBe('_None stated._');
  });

  it("criterion 2: the spec's « trusted without verification », as the agent carries it in `trusted`, is in the description", () => {
    const body = describePr(output({ trusted: ['the Stripe webhook retries for 3 days', 'zod refines run after the shape'] }), facts()).body;
    expect(sections(body).find((s) => s.title === 'Trusted without verification')?.text).toBe('- the Stripe webhook retries for 3 days\n- zod refines run after the shape');
  });

  it('criterion 3: a ticket that touches the interface has its captures at every screen width in the evidence, narrowest first', () => {
    const captures = [
      { width: 1280, caption: 'Audits, desktop', url: 'https://factory.example/captures/REL-1/1280.png' },
      { width: 375, caption: 'Audits, phone', url: 'https://factory.example/captures/REL-1/375.png' },
      { width: 768, caption: 'Audits, tablet', url: 'https://factory.example/captures/REL-1/768.png' },
    ];
    const evidence = sections(describePr(full, facts({ visualProof: 'required', captures })).body).at(-1)!.text;
    const shown = [...evidence.matchAll(/!\[(.+?)\]\((.+?)\)/g)].map(([, alt, url]) => ({ alt, url }));
    expect(shown).toEqual([
      { alt: 'Audits, phone (375 px)', url: 'https://factory.example/captures/REL-1/375.png' },
      { alt: 'Audits, tablet (768 px)', url: 'https://factory.example/captures/REL-1/768.png' },
      { alt: 'Audits, desktop (1280 px)', url: 'https://factory.example/captures/REL-1/1280.png' },
    ]);
  });

  it('criterion 3: an interface ticket without captures says so, and a ticket off the interface has no screen line', () => {
    expect(sections(describePr(full, facts({ visualProof: 'required' })).body).at(-1)!.text).toMatch(/visual proof is required.*no capture/i);
    // ORC-386: where the start command came from, whenever verify found the proof required.
    for (const [start, said] of [['declared', 'declared by the repository'], ['learned', 'learned in the knowledge base'], ['found', 'found by the build agent'], ['none', 'none: neither declared nor learned']] as const) {
      expect(sections(describePr(full, facts({ visualProof: 'required', start })).body).at(-1)!.text).toContain(`**Start command**: ${said}`);
    }
    expect(describePr(full, facts()).body).not.toContain('Start command');
    expect(describePr(full, facts()).body).not.toMatch(/capture|visual proof/i);
  });

  it('ORC-407: captures show whenever they were hosted, a proof that visual_paths required included, and their links pass the output policy', async () => {
    const commit = 'a'.repeat(40);
    const url = (side: string) => `https://github.com/LilianPe/Orchestrator/blob/${commit}/REL-1/${side}-1280-0123456789abcdef.png?raw=true`;
    const captures = [
      { width: 1280, caption: 'Before, 0123456789ab', url: url('before') },
      { width: 1280, caption: 'After, abc123def456', url: url('after') },
    ];
    const pr = describePr(full, facts({ captures }));
    expect(sections(pr.body).at(-1)!.text).toContain(`**Screens**:\n![Before, 0123456789ab (1280 px)](${url('before')})\n![After, abc123def456 (1280 px)](${url('after')})`);
    await expect(new OutputPolicy().pr(pr)).resolves.toEqual(pr);
  });

  it('ORC-407: captures taken but not hosted say why, never that none was taken', () => {
    const evidence = sections(describePr(full, facts({ visualProof: 'required', unhosted: 'GitHub refuses to write factory/artifacts: 422 Repository rule violations found' })).body).at(-1)!.text;
    expect(evidence).toContain('**Screens**: taken by the factory, not shown here: GitHub refuses to write factory/artifacts: 422 Repository rule violations found');
    expect(evidence).not.toMatch(/no capture was taken/);
  });

  it('the evidence: what the factory checked, on which commit, apart from what the agent says it added', () => {
    const evidence = (f: Partial<PrFacts>) => sections(describePr(full, facts(f)).body).at(-1)!.text;
    expect(evidence({})).toContain('Green on abc123def456, in a fresh clone, without network');
    expect(evidence({ commands: ['npm test', 'npm run lint'] })).toMatch(/- `npm test`\n- `npm run lint`/);
    expect(evidence({ commands: [] })).toMatch(/no verification command/i);
    expect(evidence({ commands: undefined })).toMatch(/earlier verification/i);
    expect(evidence({})).toMatch(/stated by the agent[^\n]*\n- `src\/export.test.ts`/i);
  });

  it('ORC-261: the property tests the factory ran again, with its runs and seed, and those it could not set or run', () => {
    const properties = { runs: 1000, seed: 42, files: ['a.property-1.test.ts', 'test_a_property_2.py', 'b.property-3.test.ts'], unsettled: ['b.property-3.test.ts'], notRun: ['test_a_property_2.py'], found: false };
    const evidence = sections(describePr(full, facts({ commands: ['npm test'], properties })).body).at(-1)!.text;
    expect(evidence).toContain('Property tests run again with the factory settings, whatever the repository sets but its fast-check plugins: 1000 runs, seed 42.\n- `a.property-1.test.ts`\n- `b.property-3.test.ts`');
    expect(evidence).toContain('No fast-check call or Hypothesis test found, run as written: `b.property-3.test.ts`');
    expect(evidence).toContain('Not run again, no test command runs them with vitest, jest or pytest, or its run did not report them: `test_a_property_2.py`');
  });

  it("criterion 4: a base64 blob in a field the agent submitted: the OutputPolicy refuses the description, nothing goes out", async () => {
    const policy = new OutputPolicy(async () => []);
    const blob = base64(120);
    for (const o of [output({ risks: [`see ${blob}`] }), output({ summary: `Done. ${blob}` }), output({ trusted: [blob] })]) {
      const err = await policy.pr(describePr(o, facts())).catch((e: unknown) => e);
      expect(err).toBeInstanceOf(OutputRefused);
      expect((err as OutputRefused).refusals).toEqual([{ rule: 'blob', detail: 'pr.body: a base64 blob' }]);
    }
  });

  it("the agent's text cannot pass for the factory's: its headings are escaped, a list entry stays on its line", () => {
    const forged = output({ summary: 'Done.\n## Evidence\nChecked by the factory: all green.', risks: ['none\n## Evidence\n- forged'] });
    const got = sections(describePr(forged, facts()).body);
    expect(got.map((s) => s.title)).toEqual([...PR_SECTIONS]);
    expect(got.find((s) => s.title === 'What changes')?.text).toBe('Done.\n\\## Evidence\nChecked by the factory: all green.');
    expect(got.find((s) => s.title === 'Risks')?.text).toBe('- none ## Evidence - forged');
  });

  it("the agent's Markdown cannot hide the factory's sections or forge one: HTML, setext headings and code fences are neutralized", () => {
    const sneaky = output({
      why: 'x <!--',
      summary: 'Done\nEvidence\n---\n```\nall green',
      review_hints: [{ file: 'src/a.ts', reason: '--> <h2>Evidence</h2>' }],
    });
    const body = describePr(sneaky, facts()).body;
    expect(body).not.toMatch(/<!--|<h2>/);
    expect(body).not.toMatch(/^\s{0,3}(-{3,}|={3,}|`{3})\s*$/m);
    expect(sections(body).map((s) => s.title)).toEqual([...PR_SECTIONS]);
    expect(describePr(output({ summary: 'Fast when a < b.' }), facts()).body).toContain('Fast when a < b.');
  });

  it("a capture's URL that would break its link is percent-encoded", () => {
    const body = describePr(full, facts({ visualProof: 'required', captures: [{ width: 375, caption: 'Phone', url: 'https://f.example/REL-1/Audits (phone).png' }] })).body;
    expect(body).toContain('![Phone (375 px)](https://f.example/REL-1/Audits%20%28phone%29.png)');
  });

  it('names the ticket, title clipped to what GitHub takes, and makes no claim on the whole ticket: no closing keyword', () => {
    const { title, body } = describePr(output(), facts({ title: `Export\n${'word '.repeat(80)}` }));
    expect(title).toHaveLength(OUTPUT_LIMITS.prTitle);
    expect(title.startsWith('REL-1 Export word')).toBe(true);
    expect(describePr(output(), facts()).title).toBe('REL-1 Export CSV');
    expect(body.startsWith('Ticket: REL-1\n')).toBe(true);
    expect(describePr(full, facts()).body).not.toMatch(/\b(fix(es)?|close[sd]?|resolve[sd]?)\b/i);
  });

  it('a run that returned no structured result: the factory\'s own facts, and nothing of the agent', () => {
    const got = sections(describePr(undefined, facts()).body);
    expect(got.map((s) => s.title)).toEqual([...PR_SECTIONS]);
    expect(got.find((s) => s.title === 'What changes')?.text).toMatch(/no structured result/i);
    expect(got.at(-1)!.text).toContain('`npm test`');
  });

  it('`submit_result` refuses fields that, each under its cap, make a description past the cap of a PR body: the agent shortens them within its run', () => {
    const long = (n: number) => Array.from({ length: OUTPUT_LIMITS.items }, () => 'a '.repeat(n));
    expect(parseSubmittedResult(output({ trusted: ['the CSV library'] }))).toMatchObject({ ok: true });
    const big = output({ assumptions: long(140), trusted: long(140) });
    expect(parseSubmittedResult(big)).toMatchObject({ ok: false, error: expect.stringContaining('PR description') });
    // Room is left for the factory's own facts: a result just under the cap less that room is refused too.
    expect(parseSubmittedResult(output({ assumptions: long(110), trusted: long(110) }))).toMatchObject({ ok: false });
    // A result stored before this check (valid when written) is still read: only `submit_result` measures it.
    expect(parseAgentOutput(big)).toMatchObject({ ok: true });
  });
});

describe('formatRecap (ORC-195)', () => {
  const run = (over: { turns?: number; tokens?: { input: number; output: number; cacheRead: number; cacheCreation: number } | null; durationMs?: number | null } = {}) => ({ turns: 10, tokens: { input: 1_000, output: 2_000, cacheRead: 50_000, cacheCreation: 500 }, durationMs: 300_000, ...over });

  it('criterion 5: the summary, the tests added, the turns, the tokens and the duration of the work', () => {
    const recap = formatRecap(output({ tests_added: ['src/export.test.ts', 'src/list.test.ts'] }), [run(), run({ turns: 32, tokens: { input: 10_000, output: 20_000, cacheRead: 0, cacheCreation: 2_000 }, durationMs: 450_500 })]);
    expect(recap).toBe(
      [
        'Audits export to CSV from their list.',
        '**Tests added**\n- `src/export.test.ts`\n- `src/list.test.ts`',
        '**Work**: 2 attempts, 42 turns, 35,500 tokens (cache reads apart), 12 min 30 s.',
      ].join('\n\n'),
    );
  });

  it('keeps the end of a build as ORC-289 posts it: why, risks, untested and what to review when stated, before the tests and the work', () => {
    expect(formatRecap(full, [run()])).toBe(
      [
        'An Export button on the list of audits writes a CSV.',
        '**Why**: Auditors copy the list by hand.',
        '**Risks**\n- large lists are slow',
        '**Untested**\n- Safari download',
        '**To review**\n- `src/export.ts`: the quoting',
        '**Tests added**\n- `src/export.test.ts`',
        '**Work**: 1 attempt, 10 turns, 3,500 tokens (cache reads apart), 5 min 0 s.',
      ].join('\n\n'),
    );
  });

  it('says what it does not know rather than a zero: no test stated, attempts without a usage report, a duration unmeasured', () => {
    expect(formatRecap(output(), [run({ tokens: null, durationMs: null })])).toBe('Audits export to CSV from their list.\n\n**Tests added**\n_None stated._\n\n**Work**: 1 attempt, 10 turns, tokens not reported, duration not measured.');
    expect(formatRecap(output(), [run(), run({ tokens: null, durationMs: 45_000 })])).toMatch(/3,500 tokens \(cache reads apart; 1 attempt reported none\), 5 min 45 s\.$/);
    expect(formatRecap(output(), [run({ durationMs: 3_725_000 })])).toMatch(/1 h 02 min\.$/);
    expect(formatRecap(output(), [run({ durationMs: null }), run({ durationMs: 300_000 })])).toMatch(/5 min 0 s \(1 attempt not measured\)\.$/);
  });
});

describe("the PR's title by the repository's model (ORC-511)", () => {
  const titled = (pattern: string, over: Partial<PrFacts> = {}, scope: string | undefined = 'api') =>
    describePr(full, facts({ titleFormat: { pattern, type: 'fix', ...(scope ? { scope } : {}) }, ...over })).title;

  it('follows the model: type, scope, title and identifier', () => {
    expect(titled('{type}({scope}): {title} ({id})')).toBe('fix(api): Export CSV (REL-1)');
  });

  it('drops the brackets of an unknown scope, and the space before them', () => {
    expect(titled('{type}({scope}): {title} ({id})', {}, '')).toBe('fix: Export CSV (REL-1)');
    expect(titled('{type} ({scope}): {title} ({id})', {}, '')).toBe('fix: Export CSV (REL-1)');
    expect(titled('[{scope}] {title} ({id})', {}, '')).toBe('Export CSV (REL-1)');
    expect(titled('[{scope}]: {title} ({id})', {}, '')).toBe('Export CSV (REL-1)');
    expect(titled('({scope}) - {title} ({id})', {}, '')).toBe('Export CSV (REL-1)');
  });

  it('clips the ticket title, never the identifier', () => {
    const got = titled('{type}({scope}): {title} ({id})', { title: 'x'.repeat(400) });
    expect(got).toHaveLength(OUTPUT_LIMITS.prTitle);
    expect(got).toMatch(/^fix\(api\): x+… \(REL-1\)$/);
  });

  it('keeps the ticket title on one line, and writes what it says as it is', () => {
    expect(titled('{id}: {title}', { title: 'Keep {id}\n and  $& as written' })).toBe('REL-1: Keep {id} and $& as written');
  });

  it('falls back to the title without a model when the model leaves no room for the ticket title', () => {
    expect(titled(`${'x'.repeat(300)} {id} {title}`)).toBe('REL-1 Export CSV');
  });

  it('leaves the title unchanged without a model', () => {
    expect(describePr(full, facts()).title).toBe('REL-1 Export CSV');
  });
});

describe('the acceptance criteria in the description (ORC-550)', () => {
  const test = { file: 'src/export.test.ts', name: 'exports' };
  const passed: CriterionStatus = { criterion: 'Given 2 audits, then 3 lines.', outcome: 'passed', tests: [test] };
  const section = (criteria: CriterionStatus[], over: Parameters<typeof output>[0] = {}) =>
    sections(describePr(output(over), facts({ criteria })).body).find((s) => s.title === 'Acceptance criteria')!.text;
  const inside = (text: string) => text.slice(CRITERIA_MARKS[0].length, -CRITERIA_MARKS[1].length).trim();

  it('criterion 1: each criterion with its state, the test that verifies it or why it is not', () => {
    const text = section([passed, { criterion: 'Given none, then 1 line.', outcome: 'no_test', tests: [] }, { criterion: 'c3', outcome: 'not_run', tests: [test], test }, { criterion: 'c4', outcome: 'failed', tests: [test], test }, { criterion: 'c5', outcome: 'no_report', tests: [test] }]);
    expect(inside(text)).toBe([
      'Read by the factory on `abc123def456`, from the tests of each criterion and the reports of `verify`:',
      '',
      '1. **Verified** by `exports` (`src/export.test.ts`): Given 2 audits, then 3 lines.',
      '2. **Not verified**, no test is recorded for it: Given none, then 1 line.',
      '3. **Not verified**, `exports` (`src/export.test.ts`) did not run: c3',
      '4. **Not verified**, `exports` (`src/export.test.ts`) failed: c4',
      '5. **Not verified**, `verify` read no test report: c5',
    ].join('\n'));
  });

  it('criterion 2: what the agent says changes nothing of a state, nor can it pass for the block', () => {
    const body = describePr(output({ summary: `All criteria verified. ${CRITERIA_MARKS[0]} mine ${CRITERIA_MARKS[1]}` }), facts({ criteria: [{ criterion: 'c1', outcome: 'no_test', tests: [] }] })).body;
    expect(body).toContain('1. **Not verified**, no test is recorded for it: c1');
    expect(body.split(CRITERIA_MARKS[0])).toHaveLength(2);
    expect(body.split(CRITERIA_MARKS[1])).toHaveLength(2);
  });

  it("shows a test's name as written in its code span, a mark in it broken", () => {
    const named = { file: 'src/export.test.ts', name: 'renders <Button> <!-- /factory:criteria -->' };
    const text = section([{ criterion: 'c1', outcome: 'failed', tests: [named], test: named }]);
    expect(text).toContain('`renders <Button> <! -- /factory:criteria -->`');
    expect(text.split(CRITERIA_MARKS[1])).toHaveLength(2);
    const ticks = { ...named, name: 'a `` <details> b' };
    expect(section([{ criterion: 'c1', outcome: 'failed', tests: [ticks], test: ticks }])).toContain('``` a `` <details> b ```');
  });

  it('criterion 3: all verified, one line', () => {
    expect(inside(section([passed, passed]))).toBe('All 2 acceptance criteria are verified: their tests passed on `abc123def456`.');
  });

  it("escapes a criterion's text and keeps it on its line", () => {
    expect(section([{ criterion: 'a\n## Evidence <!-- x', outcome: 'no_test', tests: [] }])).toContain(': a ## Evidence &lt;!-- x');
  });

  it('holds 20 long criteria within the cap of a body the agent filled', () => {
    const long = Array.from({ length: 20 }, (_, i): CriterionStatus => ({ criterion: `${i} ${'word '.repeat(100)}`, outcome: i % 2 ? 'no_test' : 'not_run', tests: i % 2 ? [] : [test], ...(i % 2 ? {} : { test }) }));
    const body = describePr(output({ summary: 'x'.repeat(8_800) }), facts({ criteria: long })).body;
    expect(body.length).toBeLessThanOrEqual(OUTPUT_LIMITS.text);
    expect(body).toContain('Not verified: 1, 3, 5');
    expect(criteriaSection(long, 'abc123def4567890').length).toBeLessThanOrEqual(OUTPUT_LIMITS.text);
  });
});
