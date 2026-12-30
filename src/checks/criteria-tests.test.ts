import { describe, expect, it } from 'vitest';
import { criteriaRun, criteriaStatuses, mappedCriteria } from './criteria-tests.js';

const CRITERIA = ['exports 2 audits', 'exports none'];
const a = { file: 'src/a.test.ts', name: 'two' };
const b = { file: 'src/a.test.ts', name: 'none' };
const report = (tests: Record<string, string>) =>
  JSON.stringify({ testResults: [{ name: '/work/src/a.test.ts', assertionResults: Object.entries(tests).map(([name, status]) => ({ fullName: `audits ${name}`, title: name, status })) }] });
const mapped = mappedCriteria(CRITERIA, [{ criterion: 1, tests: [a] }, { criterion: 2, tests: [b] }], ['src/a.test.ts']);

describe('the state of each criterion (ORC-550)', () => {
  it('keeps each mapping under its criterion text, the tests of the step\'s files only', () => {
    expect(mappedCriteria(CRITERIA, [{ criterion: 1, tests: [a, { file: 'src/other.test.ts', name: 'x' }] }, { criterion: 3, tests: [b] }], ['src/a.test.ts'])).toEqual([{ criterion: CRITERIA[0], tests: [a] }]);
  });

  it('is verified only when every test named for it ran and passed', () => {
    expect(criteriaRun(mapped, [report({ two: 'passed', none: 'passed' })])).toEqual([{ criterion: CRITERIA[0], outcome: 'passed' }, { criterion: CRITERIA[1], outcome: 'passed' }]);
    expect(criteriaRun(mapped, [report({ two: 'failed', none: 'skipped' })])).toEqual([{ criterion: CRITERIA[0], outcome: 'failed', test: a }, { criterion: CRITERIA[1], outcome: 'not_run', test: b }]);
    expect(criteriaRun(mapped, [undefined, 'not a report']).map((r) => r.outcome)).toEqual(['no_report', 'no_report']);
    const both = [{ criterion: CRITERIA[0]!, tests: [a, b] }];
    expect(criteriaRun(both, [report({ two: 'passed' })])).toEqual([{ criterion: CRITERIA[0], outcome: 'not_run', test: b }]);
  });

  it('takes no homonym of another package for the named test', () => {
    const json = JSON.stringify({ testResults: [{ name: '/work/packages/x/src/a.test.ts', assertionResults: [{ title: 'two', status: 'passed' }] }] });
    expect(criteriaRun(mapped, [json])[0]!.outcome).toBe('not_run');
  });

  it('is not verified by a passed test whose namesake the same run skipped, but one command filtering it out changes nothing', () => {
    const twice = JSON.stringify({ testResults: [{ name: '/work/src/a.test.ts', assertionResults: [{ title: 'two', status: 'skipped' }, { title: 'two', status: 'passed' }] }] });
    expect(criteriaRun(mapped, [twice])[0]!.outcome).toBe('not_run');
    expect(criteriaRun(mapped, [report({ two: 'skipped' }), report({ two: 'passed' })])[0]!.outcome).toBe('passed');
    const xml = (name: string, skipped = false) => `<testcase file="tests/test_a.py" classname="tests.test_a" name="${name}">${skipped ? '<skipped message="s"/>' : ''}</testcase>`;
    const py = [{ criterion: 'p', tests: [{ file: 'tests/test_a.py', name: 'test_a' }] }];
    expect(criteriaRun(py, [`<testsuite>${xml('test_a[1]')}${xml('test_a[2]', true)}</testsuite>`])[0]!.outcome).toBe('not_run');
  });

  it('says why a criterion is not verified: no test, or no run of the test', () => {
    const statuses = criteriaStatuses([...CRITERIA, 'added since'], mapped, [{ criterion: CRITERIA[0]!, outcome: 'passed' }]);
    expect(statuses).toEqual([
      { criterion: CRITERIA[0], outcome: 'passed', tests: [a] },
      { criterion: CRITERIA[1], outcome: 'not_run', tests: [b], test: b },
      { criterion: 'added since', outcome: 'no_test', tests: [] },
    ]);
  });
});
