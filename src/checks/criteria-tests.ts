// The criteria → tests mapping of the `tests` step (ORC-502): each acceptance criterion of the approved spec has at least one
// named test, committed by the step, and red. The factory reads the files and the runner's report itself.
import { readReportTests } from './flaky.js';
import { escape } from './red.js';
import { fileIn } from './test-files.js';

/** A test as the step names it: its file, and its name as written in it (an `it`/`test` title, a Python function). */
export interface NamedTest {
  file: string;
  name: string;
}

/** One entry of the step's mapping: a criterion, by its number in the approved spec, and the tests that check it. */
export interface CriterionTests {
  criterion: number;
  tests: readonly NamedTest[];
}

const listed = (tests: readonly NamedTest[]): string => tests.map((t) => `\`${t.name} (${t.file})\``).join(', ');

/**
 * Whether `source` declares a test named `name`: the literal title of an `it`/`test` call (`.only`, `.skip` and the like
 * included), or a Python `test…` function. Any other string of the file (an import, a describe title) names no test, which
 * matters when the file does not load: the report then names none of its tests.
 */
const declares = (source: string, name: string): boolean =>
  ["'", '"', '`'].some((q) => new RegExp(`\\b(?:it|test)(?:\\.\\w+)*\\s*\\(\\s*${q}${escape(name)}${q}`).test(source)) ||
  (name.startsWith('test') && new RegExp(`\\bdef\\s+${escape(name)}\\s*\\(`).test(source));

/**
 * Before the run: the criteria of the spec's `count` with no test in the mapping, and the tests it names that are not in the step's
 * diff (`tests`, its test files) or not declared in their file at its head. The problems, one per criterion, none when it holds; and
 * the mapping on the diff's paths, one entry per criterion, which the report is read against.
 */
export async function unmappedCriteria(count: number, mapping: readonly CriterionTests[], tests: readonly string[], showAtHead: (path: string) => Promise<string | undefined>): Promise<{ problems: string[]; resolved: CriterionTests[] }> {
  const sources = new Map<string, Promise<string | undefined>>();
  const read = (file: string) => sources.get(file) ?? sources.set(file, showAtHead(file)).get(file)!;
  const problems: string[] = [];
  const resolved: CriterionTests[] = [];
  for (let n = 1; n <= count; n++) {
    const named = mapping.filter((m) => m.criterion === n).flatMap((m) => m.tests);
    if (!named.length) {
      problems.push(`Criterion ${n} has no test in \`criteria_tests\`.`);
      continue;
    }
    const absent: NamedTest[] = [];
    const found: NamedTest[] = [];
    for (const t of named) {
      const file = fileIn(t.file, tests);
      const source = file === undefined ? undefined : await read(file);
      if (file === undefined || source === undefined || !declares(source, t.name)) absent.push(t);
      else found.push({ file, name: t.name });
    }
    if (absent.length) problems.push(`Criterion ${n}: tests not in the test files the step committed: ${listed(absent)}.`);
    resolved.push({ criterion: n, tests: found });
  }
  return { problems, resolved };
}

/**
 * `mapped` without a criterion one of whose tests is declared to fail (`it.fails`, jest's `test.failing`): the report reads it
 * passed when its assertion fails, so nothing says the criterion holds.
 */
export async function withoutInverted(mapped: readonly FrozenCriterionTests[], showAtHead: (path: string) => Promise<string | undefined>): Promise<FrozenCriterionTests[]> {
  const inverted = async (t: NamedTest) => {
    const source = (await showAtHead(t.file)) ?? '';
    return ["'", '"', '`'].some((q) => new RegExp(`\\b(?:it|test)(?:\\.\\w+)*\\.(?:fails|failing)(?:\\.\\w+)*\\s*\\(\\s*${q}${escape(t.name)}${q}`).test(source));
  };
  const kept: FrozenCriterionTests[] = [];
  for (const m of mapped) if (!(await Promise.all(m.tests.map(inverted))).includes(true)) kept.push(m);
  return kept;
}

/** Whether a report's test name is the step's named test: exactly, or a pytest parameter set of it. */
const isNamed = (reported: string, name: string): boolean => reported === name || reported.startsWith(`${name}[`);

const hasName = (r: { name: string; title?: string }, name: string): boolean => [r.name, r.title].some((n) => n !== undefined && isNamed(n, name));

/**
 * Of a runner's report, whether a named test of the step's test files (`tests`) is red: its file did not load, or every test
 * the report names so in its file failed, by its title or its full name (two describe blocks can share a title; a pytest test
 * has a test per parameter set). Each file of the report read as the file of the diff it names. Undefined when the report is unread.
 */
export function redOf(report: string | undefined, tests: readonly string[]): ((t: NamedTest) => boolean) | undefined {
  const read = readReportTests(report);
  if (!read) return undefined;
  // A file with a message and no failed test is unloaded in the report, a hook that threw after its tests passed included:
  // only one whose tests the report names none of did not load.
  const ran = new Set(read.tests.map((r) => fileIn(r.file, tests)));
  const unloaded = new Set(read.unloaded.map((u) => fileIn(u, tests)).filter((f) => !ran.has(f)));
  return (t) => {
    if (unloaded.has(t.file)) return true;
    const named = read.tests.filter((r) => fileIn(r.file, tests) === t.file && hasName(r, t.name));
    return named.length > 0 && named.every((r) => r.status === 'failed');
  };
}

/** A criterion's tests as the freeze keeps them (ORC-550): under its text, since a changed spec renumbers its criteria. */
export interface FrozenCriterionTests {
  criterion: string;
  tests: readonly NamedTest[];
}

/** What `verify`'s reports say of a criterion's tests. `no_report`: it read no report at all. */
export type CriterionOutcome = 'passed' | 'failed' | 'not_run' | 'no_report';

/** A criterion as one `verify` ran its tests; `test`: the one that keeps it from being verified. */
export interface CriterionRun {
  criterion: string;
  outcome: CriterionOutcome;
  test?: NamedTest;
}

/** A criterion of the approved spec as a PR shows it (ORC-550). */
export interface CriterionStatus {
  criterion: string;
  outcome: CriterionOutcome | 'no_test';
  tests: readonly NamedTest[];
  test?: NamedTest;
}

/** The step's mapping under each criterion's text, the tests of `files` only (the step's and the ones frozen before). */
export function mappedCriteria(criteria: readonly string[], mapping: readonly CriterionTests[], files: readonly string[]): FrozenCriterionTests[] {
  return criteria.flatMap((criterion, i) => {
    const tests = mapping
      .filter((m) => m.criterion === i + 1)
      .flatMap((m) => m.tests)
      .flatMap((t) => {
        const file = fileIn(t.file, files);
        return file === undefined ? [] : [{ file, name: t.name }];
      });
    return tests.length ? [{ criterion, tests }] : [];
  });
}

/**
 * Each mapped criterion against the reports of one `verify`: passed only when each of its tests is reported, and every report
 * of it passed. `files`: the repository's, on the commit verified.
 */
export function criteriaRun(mapped: readonly FrozenCriterionTests[], reports: readonly (string | undefined)[], files: readonly string[]): CriterionRun[] {
  const read = reports.flatMap((r) => readReportTests(r) ?? []);
  return mapped.map(({ criterion, tests }) => {
    if (!read.length) return { criterion, outcome: 'no_report' };
    const of = tests.map((test) => {
      // Its own file, or a sub-root runner's path that can name no other file of the repository: never a namesake's.
      const own = (r: { file: string; name: string; title?: string }) => hasName(r, test.name) && fileIn(r.file, files) === test.file;
      const per = read.map((report) => ({ runs: report.tests.filter(own), skipped: !!report.skipped?.some(own) }));
      // A report with a namesake it skipped beside one it ran does not say which is the named test: its run does not count.
      return { test, runs: per.flatMap((p) => p.runs), unsure: per.some((p) => p.runs.length && p.skipped) };
    });
    const failed = of.find((o) => o.runs.some((r) => r.status === 'failed'));
    if (failed) return { criterion, outcome: 'failed', test: failed.test };
    const missing = of.find((o) => !o.runs.length || o.unsure);
    return missing ? { criterion, outcome: 'not_run', test: missing.test } : { criterion, outcome: 'passed' };
  });
}

/** The state of each approved criterion, from the factory's data alone: its frozen tests, and what `run` read of them. */
export function criteriaStatuses(approved: readonly string[], mapped: readonly FrozenCriterionTests[], run: readonly CriterionRun[] = []): CriterionStatus[] {
  return approved.map((criterion) => {
    const tests = mapped.find((m) => m.criterion === criterion)?.tests ?? [];
    if (!tests.length) return { criterion, outcome: 'no_test', tests };
    const ran = run.find((r) => r.criterion === criterion) ?? { outcome: 'not_run' as const, test: tests[0]! };
    return { criterion, outcome: ran.outcome, tests, ...(ran.test ? { test: ran.test } : {}) };
  });
}

/** After a verified red: the criteria of the resolved mapping whose tests did not all fail in the run. The problems, one per criterion. */
export function notRedCriteria(resolved: readonly CriterionTests[], red: (t: NamedTest) => boolean): string[] {
  return resolved.flatMap(({ criterion, tests }) => {
    const green = tests.filter((t) => !red(t));
    return green.length ? [`Criterion ${criterion}: tests that do not fail: ${listed(green)}.`] : [];
  });
}
