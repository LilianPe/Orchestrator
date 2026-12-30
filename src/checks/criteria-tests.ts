// The criteria → tests mapping of the `tests` step (ORC-502): each acceptance criterion of the approved spec has at least one
// named test, committed by the step, and red; green for a non-regression one (ORC-546). The factory reads the files and the runner's report itself.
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
 * Whether `source` declares `name` as a test reported passed when its assertion fails (vitest's `.fails` or `{ fails: true }`,
 * jest's `.failing`): the report cannot tell it from one that holds (ORC-546).
 */
const inverted = (source: string, name: string): boolean =>
  ["'", '"', '`'].some((q) => {
    const title = `${q}${escape(name)}${q}`;
    return new RegExp(`\\b(?:it|test)(?:\\.\\w+)*\\.(?:fails|failing)(?:\\.\\w+)*\\s*\\(\\s*${title}`).test(source) ||
      new RegExp(`\\b(?:it|test)(?:\\.\\w+)*\\s*\\(\\s*${title}\\s*,\\s*\\{[^}]*\\bfails\\s*:\\s*true`).test(source);
  });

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
    const reversed: NamedTest[] = [];
    for (const t of named) {
      const file = fileIn(t.file, tests);
      const source = file === undefined ? undefined : await read(file);
      if (file === undefined || source === undefined || !declares(source, t.name)) absent.push(t);
      else if (inverted(source, t.name)) reversed.push(t);
      else found.push({ file, name: t.name });
    }
    if (absent.length) problems.push(`Criterion ${n}: tests not in the test files the step committed: ${listed(absent)}.`);
    if (reversed.length) problems.push(`Criterion ${n}: tests declared to pass when their assertion fails (\`.fails\`, \`.failing\`): ${listed(reversed)}.`);
    resolved.push({ criterion: n, tests: found });
  }
  return { problems, resolved };
}

/** Whether a report's test name is the step's named test: exactly, or a pytest parameter set of it. */
const isNamed = (reported: string, name: string): boolean => reported === name || reported.startsWith(`${name}[`);

/**
 * Of a runner's report, whether a named test of the step's test files (`tests`) is red: its file did not load, or every test
 * the report names so in its file failed, by its title or its full name (two describe blocks can share a title; a pytest test
 * has a test per parameter set). Each file of the report read as the file of the diff it names. Undefined when the report is unread.
 */
export function redOf(report: string | undefined, tests: readonly string[]): ((t: NamedTest) => boolean) | undefined {
  const read = runsOf(report, tests);
  return read && ((t) => {
    if (read.unloaded.has(t.file)) return true;
    const named = read.named(t);
    return named.length > 0 && named.every((r) => r.status === 'failed');
  });
}

/** Of the same report, whether a named test ran and passed: every test it names so in its file, none of them skipped (ORC-546). */
export function passedOf(report: string | undefined, tests: readonly string[]): ((t: NamedTest) => boolean) | undefined {
  const read = runsOf(report, tests);
  return read && ((t) => {
    const named = read.named(t);
    return named.length > 0 && named.every((r) => r.status === 'passed') && !read.skipped(t);
  });
}

/** A runner's report read on the step's test files: those that did not load, and the runs of a named test. */
function runsOf(report: string | undefined, tests: readonly string[]) {
  const read = readReportTests(report);
  if (!read) return undefined;
  // A file with a message and no failed test is unloaded in the report, a hook that threw after its tests passed included:
  // only one whose tests the report names none of did not load.
  const ran = new Set(read.tests.map((r) => fileIn(r.file, tests)));
  const unloaded = new Set(read.unloaded.map((u) => fileIn(u, tests)).filter((f) => !ran.has(f)));
  const is = (t: NamedTest) => (r: { file: string; name: string; title?: string }) => fileIn(r.file, tests) === t.file && [r.name, r.title].some((n) => n !== undefined && isNamed(n, t.name));
  return { unloaded, named: (t: NamedTest) => read.tests.filter(is(t)), skipped: (t: NamedTest) => read.skipped.some(is(t)) };
}

/** After a verified red: the criteria of the resolved mapping whose tests did not all fail in the run. The problems, one per criterion. */
export function notRedCriteria(resolved: readonly CriterionTests[], red: (t: NamedTest) => boolean): string[] {
  return resolved.flatMap(({ criterion, tests }) => {
    const green = tests.filter((t) => !red(t));
    return green.length ? [`Criterion ${criterion}: tests that do not fail: ${listed(green)}.`] : [];
  });
}

/** The non-regression criteria (ORC-546) with a test that does not pass before the code. The problems, one per criterion. */
export function notGreenCriteria(resolved: readonly CriterionTests[], passed: (t: NamedTest) => boolean): string[] {
  return resolved.flatMap(({ criterion, tests }) => {
    const failing = tests.filter((t) => !passed(t));
    return failing.length ? [`Criterion ${criterion} (non-regression): tests that do not pass: ${listed(failing)}.`] : [];
  });
}
