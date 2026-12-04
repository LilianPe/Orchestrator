// The criteria → tests mapping of the `tests` step (ORC-502): each acceptance criterion of the approved spec has at least one
// named test, committed by the step, and red. The factory reads the files and the runner's report itself.
import { isRecord } from '../adapters/graphql-pages.js';
import { attribute, escape, unescapeXml } from './red.js';
import { normalizePath } from './test-files.js';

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

const sameFile = (printed: string, file: string): boolean => {
  const p = normalizePath(printed);
  return p === file || p.endsWith(`/${file}`) || file.endsWith(`/${p}`);
};

const listed = (names: readonly string[]): string => names.map((n) => `\`${n}\``).join(', ');

/** Whether `source` declares a test named `name`: a string literal (an `it`/`test` title), or a Python function. */
const declares = (source: string, name: string): boolean => ['\'', '"', '`'].some((q) => source.includes(`${q}${name}${q}`)) || new RegExp(`\\bdef\\s+${escape(name)}\\s*\\(`).test(source);

/**
 * Before the run: the criteria of the spec's `count` with no test in the mapping, and the tests it names that are not in the step's
 * diff (`tests`, its test files) or not declared in their file at its head. The problems, one per criterion, none when it holds; and
 * the mapping on the diff's paths, which the report is read against.
 */
export async function unmappedCriteria(count: number, mapping: readonly CriterionTests[], tests: readonly string[], showAtHead: (path: string) => Promise<string | undefined>): Promise<{ problems: string[]; resolved: CriterionTests[] }> {
  const problems: string[] = [];
  const resolved: CriterionTests[] = [];
  for (let n = 1; n <= count; n++) {
    const named = mapping.filter((m) => m.criterion === n).flatMap((m) => m.tests);
    if (!named.length) {
      problems.push(`Criterion ${n} has no test in \`criteria_tests\`.`);
      continue;
    }
    const absent: string[] = [];
    const found: NamedTest[] = [];
    for (const t of named) {
      const file = tests.find((f) => sameFile(t.file, f));
      const source = file === undefined ? undefined : await showAtHead(file);
      if (file === undefined || source === undefined || !declares(source, t.name)) absent.push(`${t.name} (${t.file})`);
      else found.push({ file, name: t.name });
    }
    if (absent.length) problems.push(`Criterion ${n}: tests not in the test files the step committed: ${listed(absent)}.`);
    resolved.push({ criterion: n, tests: found });
  }
  return { problems, resolved };
}

/** Whether a report's test is the step's named test: its title or its full name, exactly; a pytest parameter set of it. */
const isNamed = (reported: string, name: string): boolean => reported === name || reported.startsWith(`${name}[`);

/** Of a runner's report, whether a named test is red: it failed, or its file did not load. Undefined when the report is unread. */
export function redOf(report: string | undefined): ((t: NamedTest) => boolean) | undefined {
  if (!report) return undefined;
  const failed: NamedTest[] = [];
  const unloaded: string[] = [];
  if (report.trimStart().startsWith('<')) {
    for (const tc of report.matchAll(/<testcase\b([^>]*?)(?:\/>|>([\s\S]*?)<\/testcase>)/g)) {
      const outcome = /<(failure|error)\b([^>]*?)(?:\/>|>([\s\S]*?)<\/\1>)/.exec(tc[2] ?? '');
      if (!outcome) continue;
      const file = attribute(tc[1]!, 'file');
      const message = `${attribute(outcome[2]!, 'message')}\n${unescapeXml(outcome[3] ?? '')}`;
      // A module that did not load names itself, dotted, in place of a test: none of its tests ran.
      const name = attribute(tc[1]!, 'name');
      if (outcome[1] === 'error' && /collection failure/.test(message)) unloaded.push(file || (name.endsWith('.py') ? name : `${name.replaceAll('.', '/')}.py`));
      else failed.push({ file, name });
    }
  } else {
    let json: unknown;
    try {
      json = JSON.parse(report);
    } catch {
      return undefined;
    }
    if (!isRecord(json) || !Array.isArray(json.testResults)) return undefined;
    for (const f of json.testResults as { name?: string; message?: string; assertionResults?: { fullName?: string; ancestorTitles?: string[]; title?: string; status?: string }[] }[]) {
      const results = f.assertionResults ?? [];
      if (!results.length && f.message) unloaded.push(f.name ?? '');
      for (const t of results) {
        if (t.status !== 'failed') continue;
        failed.push({ file: f.name ?? '', name: t.fullName ?? [...(t.ancestorTitles ?? []), t.title ?? ''].join(' ') });
        if (t.title) failed.push({ file: f.name ?? '', name: t.title });
      }
    }
  }
  return (t) => unloaded.some((u) => sameFile(u, t.file)) || failed.some((f) => (!f.file || sameFile(f.file, t.file)) && isNamed(f.name, t.name));
}

/** After a verified red: the criteria whose named tests (on the diff's paths) did not all fail in the run. The problems, one per criterion. */
export function notRedCriteria(count: number, mapping: readonly CriterionTests[], red: (t: NamedTest) => boolean): string[] {
  const problems: string[] = [];
  for (let n = 1; n <= count; n++) {
    const green = mapping.filter((m) => m.criterion === n).flatMap((m) => m.tests).filter((t) => !red(t));
    if (green.length) problems.push(`Criterion ${n}: tests that do not fail: ${listed(green.map((t) => `${t.name} (${t.file})`))}.`);
  }
  return problems;
}
