// The criteria → tests mapping of the `tests` step (ORC-502): each acceptance criterion of the approved spec has at least one
// named test, committed by the step, and red. The factory reads the files and the runner's report itself.
import { readReportTests } from './flaky.js';
import { escape } from './red.js';
import { samePath } from './test-files.js';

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

/** Whether `source` declares a test named `name`: a string literal (an `it`/`test` title), or a Python function. */
const declares = (source: string, name: string): boolean => ["'", '"', '`'].some((q) => source.includes(`${q}${name}${q}`)) || new RegExp(`\\bdef\\s+${escape(name)}\\s*\\(`).test(source);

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
      const file = tests.find((f) => samePath(t.file, f));
      const source = file === undefined ? undefined : await read(file);
      if (file === undefined || source === undefined || !declares(source, t.name)) absent.push(t);
      else found.push({ file, name: t.name });
    }
    if (absent.length) problems.push(`Criterion ${n}: tests not in the test files the step committed: ${listed(absent)}.`);
    resolved.push({ criterion: n, tests: found });
  }
  return { problems, resolved };
}

/** Whether a report's test name is the step's named test: exactly, or a pytest parameter set of it. */
const isNamed = (reported: string, name: string): boolean => reported === name || reported.startsWith(`${name}[`);

/**
 * Of a runner's report, whether a named test is red: it failed, by its title or its full name, or its file did not load. Undefined
 * when the report is unread.
 */
export function redOf(report: string | undefined): ((t: NamedTest) => boolean) | undefined {
  const read = readReportTests(report);
  if (!read) return undefined;
  const failed = read.tests.filter((r) => r.status === 'failed');
  return (t) =>
    read.unloaded.some((u) => samePath(u, t.file)) ||
    failed.some((f) => samePath(f.file, t.file) && [f.name, f.title].some((n) => n !== undefined && isNamed(n, t.name)));
}

/** After a verified red: the criteria of the resolved mapping whose tests did not all fail in the run. The problems, one per criterion. */
export function notRedCriteria(resolved: readonly CriterionTests[], red: (t: NamedTest) => boolean): string[] {
  return resolved.flatMap(({ criterion, tests }) => {
    const green = tests.filter((t) => !red(t));
    return green.length ? [`Criterion ${criterion}: tests that do not fail: ${listed(green)}.`] : [];
  });
}
