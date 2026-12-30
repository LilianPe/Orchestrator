import { describe, expect, it } from 'vitest';
import { criteriaRun, criteriaStatuses, mappedCriteria, invertedTests } from './criteria-tests.js';

const CRITERIA = ['exports 2 audits', 'exports none'];
const a = { file: 'src/a.test.ts', name: 'two' };
const b = { file: 'src/a.test.ts', name: 'none' };
const report = (tests: Record<string, string>) =>
  JSON.stringify({ testResults: [{ name: '/work/src/a.test.ts', assertionResults: Object.entries(tests).map(([name, status]) => ({ fullName: `audits ${name}`, title: name, status })) }] });
// The repository's files on the commit verified.
const FILES = ['src/a.test.ts', 'tests/test_a.py', 'packages/x/src/a.test.ts', 'svc/tests/test_a.py'];
const mapped = mappedCriteria(CRITERIA, [{ criterion: 1, tests: [a] }, { criterion: 2, tests: [b] }], ['src/a.test.ts']);

describe('the state of each criterion (ORC-550)', () => {
  it('keeps each mapping under its criterion text, the tests of the step\'s files only', () => {
    expect(mappedCriteria(CRITERIA, [{ criterion: 1, tests: [a, { file: 'src/other.test.ts', name: 'x' }] }, { criterion: 3, tests: [b] }], ['src/a.test.ts'])).toEqual([{ criterion: CRITERIA[0], tests: [a] }]);
  });

  it('is verified only when every test named for it ran and passed', () => {
    expect(criteriaRun(mapped, [report({ two: 'passed', none: 'passed' })], FILES)).toEqual([{ criterion: CRITERIA[0], outcome: 'passed' }, { criterion: CRITERIA[1], outcome: 'passed' }]);
    expect(criteriaRun(mapped, [report({ two: 'failed', none: 'skipped' })], FILES)).toEqual([{ criterion: CRITERIA[0], outcome: 'failed', test: a }, { criterion: CRITERIA[1], outcome: 'not_run', test: b }]);
    expect(criteriaRun(mapped, [undefined, 'not a report'], FILES).map((r) => r.outcome)).toEqual(['no_report', 'no_report']);
    const both = [{ criterion: CRITERIA[0]!, tests: [a, b] }];
    expect(criteriaRun(both, [report({ two: 'passed' })], FILES)).toEqual([{ criterion: CRITERIA[0], outcome: 'not_run', test: b }]);
  });

  it('takes no homonym of another package for the named test', () => {
    const json = JSON.stringify({ testResults: [{ name: '/work/packages/x/src/a.test.ts', assertionResults: [{ title: 'two', status: 'passed' }] }] });
    expect(criteriaRun(mapped, [json], FILES)[0]!.outcome).toBe('not_run');
  });

  it('is not verified by a passed test whose namesake the same run skipped, but one command filtering it out changes nothing', () => {
    const twice = JSON.stringify({ testResults: [{ name: '/work/src/a.test.ts', assertionResults: [{ title: 'two', status: 'skipped' }, { title: 'two', status: 'passed' }] }] });
    expect(criteriaRun(mapped, [twice], FILES)[0]!.outcome).toBe('not_run');
    expect(criteriaRun(mapped, [report({ two: 'skipped' }), report({ two: 'passed' })], FILES)[0]!.outcome).toBe('passed');
    const xml = (name: string, skipped = false) => `<testcase file="tests/test_a.py" classname="tests.test_a" name="${name}">${skipped ? '<skipped message="s"/>' : ''}</testcase>`;
    const py = [{ criterion: 'p', tests: [{ file: 'tests/test_a.py', name: 'test_a' }] }];
    expect(criteriaRun(py, [`<testsuite>${xml('test_a[1]')}${xml('test_a[2]', true)}</testsuite>`], FILES)[0]!.outcome).toBe('not_run');
  });

  it('says why a criterion is not verified: no test, or no run of the test', () => {
    const statuses = criteriaStatuses([...CRITERIA, 'added since'], mapped, [{ criterion: CRITERIA[0]!, outcome: 'passed' }]);
    expect(statuses).toEqual([
      { criterion: CRITERIA[0], outcome: 'passed', tests: [a] },
      { criterion: CRITERIA[1], outcome: 'not_run', tests: [b], test: b },
      { criterion: 'added since', outcome: 'no_test', tests: [] },
    ]);
  });

  it("never takes a namesake of another folder for a criterion's test", () => {
    const deeper = [{ criterion: 'x', tests: [{ file: 'packages/x/src/a.test.ts', name: 'two' }] }];
    expect(criteriaRun(deeper, [report({ two: 'passed' })], FILES)[0]!.outcome).toBe('not_run');
    // A sub-root's runner names the one file it can be.
    const sub = [{ criterion: 'p', tests: [{ file: 'svc/tests/test_b.py', name: 'test_a' }] }];
    const xml = '<testsuite><testcase classname="tests.test_b" name="test_a" file="tests/test_b.py"/></testsuite>';
    expect(criteriaRun(sub, [xml], ['svc/tests/test_b.py'])[0]!.outcome).toBe('passed');
    expect(criteriaRun(sub, [xml], ['svc/tests/test_b.py', 'other/tests/test_b.py'])[0]!.outcome).toBe('not_run');
  });

  it("takes a path longer than the test's for another file, and a pytest one only when it can be no other", () => {
    expect(criteriaRun(mapped, [report({ two: 'passed' }).replace('/work/src/', '/work/vendor/lib/src/')], FILES)[0]!.outcome).toBe('not_run');
    const root = [{ criterion: 'p', tests: [{ file: 'tests/test_a.py', name: 'test_a' }] }];
    const xml = '<testsuite><testcase classname="tests.test_a" name="test_a" file="tests/test_a.py"/></testsuite>';
    expect(criteriaRun(root, [xml], ['tests/test_a.py', 'svc/tests/test_a.py'])[0]!.outcome).toBe('not_run');
  });

  it('never verifies a test declared to fail, however its report reads', async () => {
    const source = "it.fails('two', () => {});\ntest.concurrent.failing(`three`, () => {});\nit('four', { retry: 1, fails: true }, () => {});\nit('none', () => {});";
    const names = ['two', 'three', 'four', 'none'];
    const each = names.map((name) => ({ criterion: name, tests: [{ file: 'src/a.test.ts', name }] }));
    const passed = report(Object.fromEntries(names.map((n) => [n, 'passed'])));
    const inverted = await invertedTests(each, async () => source);
    expect(criteriaRun(each, [passed], FILES, inverted).map((c) => c.outcome)).toEqual(['failed', 'failed', 'failed', 'passed']);
  });
});
