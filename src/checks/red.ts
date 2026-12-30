// The `red` factory check (ORC-123): the tests the `tests` step added must fail, and for the right reason. The
// factory runs them itself and reads the runner's machine report (vitest, jest, pytest, ORC-342), its text output
// when the runner wrote none; it never takes the agent's word.
import { randomUUID } from 'node:crypto';
import { isRecord } from '../adapters/graphql-pages.js';
import { notGreenCriteria, notRedCriteria, passedOf, redOf as namedRedOf, unmappedCriteria, type CriterionTests } from './criteria-tests.js';
import { ANSI } from './log-excerpt.js';
import { readTests } from './flaky.js';
import { rerunProperties, setsTimeout, timeoutNote } from './property-runs.js';
import { missingProperties, propertyTestFiles, propertyTests } from './properties.js';
import { isTestFile, isTestSpec, normalizePath, samePath } from './test-files.js';
import { exportedNames, importedFrom, isPython, parse, pyModule, tsCandidates } from './ts-ast.js';

/**
 * Why the red is verified or not. Verified: an `assertion`; a `missing_module` the build will create (absent at
 * baseSha); a `missing_export` of a module that exists, the symbol absent at baseSha. Not verified: a module that
 * exists at baseSha (`module_at_base`), a package (`missing_package`: the build installs none), a compilation or
 * load error, a runtime error, no test, tests that pass, a step outside the tests (`scope`), an approved property left
 * without its test (`missing_property`, ORC-261), a criterion of the approved spec without a named test of the step, red
 * (`criteria`, ORC-502). Verified too: `non_regression`, every criterion a non-regression one and the tests passing (ORC-546).
 * `infra`: the check
 * could not run, no verdict on the tests.
 */
export type RedCause =
  | 'assertion' | 'missing_module' | 'missing_export'
  | 'non_regression' | 'module_at_base' | 'missing_package' | 'compile' | 'error' | 'no_tests' | 'passing' | 'scope' | 'missing_property' | 'criteria' | 'infra' | 'repo_config';

export const RED_VERIFIED: ReadonlySet<RedCause> = new Set<RedCause>(['assertion', 'missing_module', 'missing_export', 'non_regression']);

/** What a test needs and does not find: a module, or a `symbol` of one (whose module the output may not name). */
export interface Missing {
  module?: string;
  symbol?: string;
  /** The test file that imported it, as the runner printed it (TypeScript). */
  importer?: string;
  /** A dotted Python module name. */
  python?: true;
}

export type TestRunReading = { kind: 'assertion' | 'compile' | 'error' | 'no_tests' | 'passing' } | { kind: 'missing'; missing: Missing[] };

type Pattern = [RegExp, (m: RegExpMatchArray) => Missing];
// TS2305/TS2307 and Node's export SyntaxError are what a red test of new code prints: read before the generic errors.
const MISSING: Pattern[] = [
  [/(\S+?):\d+:\d+ - error TS2305: Module '"([^"]+)"' has no exported member '([^']+)'/g, (m) => ({ module: m[2]!, symbol: m[3]!, importer: m[1]! })],
  [/(\S+?):\d+:\d+ - error TS2307: Cannot find module '([^']+)'/g, (m) => ({ module: m[2]!, importer: m[1]! })],
  [/Cannot find module '([^']+)' from '([^']+)'/g, (m) => ({ module: m[1]!, importer: m[2]! })],
  [/Failed to resolve import "([^"]+)" from "([^"]+)"/g, (m) => ({ module: m[1]!, importer: m[2]! })],
  [/Failed to load url (\S+) \(resolved id: [^)]*\) in (\S+?)\.? Does/g, (m) => ({ module: m[1]!, importer: m[2]! })],
  // Node's ESM loader, and vitest 5.
  [/Cannot find module '([^']+)' imported from (\S+)/g, (m) => ({ module: m[1]!, importer: m[2]! })],
  [/The requested module '([^']+)' does not provide an export named '([^']+)'/g, (m) => ({ module: m[1]!, symbol: m[2]! })],
  // `(0 , __vi_import_0__.f)` (vitest before 5), `__vite_ssr_import_1__.f` (vitest 5), `f`; not any `obj.f` (a broken mock).
  [/TypeError: (?:\(0 , [\w$]+\.|__vite_ssr_import_\d+__\.)?([\w$]+)\)? is not a function/g, (m) => ({ symbol: m[1]! })],
  [/ModuleNotFoundError: No module named '([^']+)'/g, (m) => ({ module: m[1]!, python: true })],
  [/ImportError: cannot import name '([^']+)' from '([\w.]+)'/g, (m) => ({ module: m[2]!, symbol: m[1]!, python: true })],
];
// A syntax or type error anywhere wins: the export SyntaxError and the two TS codes above are not ones.
const SYNTAX = [/SyntaxError(?!: (?:\[vite\] )?The requested module)/, /Transform failed/, /error TS(?!2305:|2307:)\d+:/];
// Anything else that kept the tests from loading: after the missing modules, which pytest and jest report so too.
const COLLECTION = [/Test suite failed to run/, /ERROR collecting/, /errors? during collection/, /Failed to load/];
// Only once no error was read: pytest prints `collected 0 items / 1 error` before its import errors.
const NO_TESTS = [/No test files found/, /No tests found/, /collected 0 items/, /no tests ran/];
const ASSERTION = [/AssertionError/, /expect\(received\)/, /^E\s+assert /m];

/** The modules and symbols `text` says are missing: one entry per module and symbol, the first pattern, the most precise, wins. */
function readMissing(text: string): Missing[] {
  const found = new Map<string, Missing>();
  for (const [re, read] of MISSING) {
    for (const m of text.matchAll(re)) {
      const missing = read(m);
      const key = `${missing.module ?? ''}|${missing.symbol ?? ''}`;
      if (!found.has(key)) found.set(key, missing);
    }
  }
  return [...found.values()];
}

/**
 * What a test run says, from its exit code and text output alone: the reading when the runner wrote no report. A word of
 * a test's name can change it (ORC-342). Pure.
 */
export function readTestRun(exitCode: number | null, output: string): TestRunReading {
  if (exitCode === 0) return { kind: 'passing' };
  // A timeout (no exit code) is not a red: the tests never finished.
  if (exitCode === null) return { kind: 'error' };
  if (SYNTAX.some((re) => re.test(output))) return { kind: 'compile' };
  const missing = readMissing(output);
  if (missing.length > 0) return { kind: 'missing', missing };
  if (COLLECTION.some((re) => re.test(output))) return { kind: 'compile' };
  if (NO_TESTS.some((re) => re.test(output))) return { kind: 'no_tests' };
  return { kind: ASSERTION.some((re) => re.test(output)) ? 'assertion' : 'error' };
}

/** What a runner's report says: the files that did not load, the failure of each failing test, how many tests ran. */
interface Report {
  loadErrors: string[];
  failures: string[];
  ran: number;
}

export const stripAnsi = (s: string): string => s.replace(ANSI, '');

// An assertion library's error: chai's and node's `AssertionError`, jest's `expect(received)`, pytest's rewritten `assert`.
const ASSERTION_FAILURE = [/^(?:\w+\.)*AssertionError\b/, /^(?:Error: )?expect[.(]/, /^assert /, /^E\s+(?:AssertionError\b|assert )/m];

/**
 * A report read on its structure: the failure messages of the tests that failed and the errors of the files that did not
 * load, never a test's name. Only those messages are read with the patterns, so a passing test named after a failure
 * changes nothing. Pure.
 */
function readReport(report: Report): TestRunReading {
  const loading = report.loadErrors.join('\n');
  if (SYNTAX.some((re) => re.test(loading))) return { kind: 'compile' };
  const missing = readMissing([loading, ...report.failures].join('\n'));
  if (missing.length > 0) return { kind: 'missing', missing };
  if (report.loadErrors.length > 0) return { kind: 'compile' };
  if (report.ran === 0) return { kind: 'no_tests' };
  if (report.failures.length === 0) return { kind: 'passing' };
  return { kind: report.failures.some((f) => ASSERTION_FAILURE.some((re) => re.test(f))) ? 'assertion' : 'error' };
}

interface JsonReport {
  testResults: { message?: string; assertionResults?: { status?: string; failureMessages?: string[] }[] }[];
}

/** The JSON report of vitest or jest (the same shape): a file with no test and a message did not load. */
function fromJson(json: JsonReport): Report {
  const report: Report = { loadErrors: [], failures: [], ran: 0 };
  for (const file of json.testResults) {
    const tests = file.assertionResults ?? [];
    if (tests.length === 0 && file.message) report.loadErrors.push(stripAnsi(file.message));
    for (const t of tests) {
      if (t.status !== 'passed' && t.status !== 'failed') continue;
      report.ran++;
      if (t.status === 'failed') report.failures.push(stripAnsi((t.failureMessages ?? []).join('\n')));
    }
  }
  return report;
}

const ENTITIES: Record<string, string> = { lt: '<', gt: '>', amp: '&', quot: '"', apos: "'" };
/** An XML entity's character: `&#60;`, `&#x3c;`, `&lt;`. */
function entity(all: string, e: string): string {
  if (e[0] !== '#') return ENTITIES[e] ?? all;
  const hex = e[1] === 'x' || e[1] === 'X';
  return String.fromCodePoint(parseInt(e.slice(hex ? 2 : 1), hex ? 16 : 10));
}
// In one pass: `&amp;lt;` reads `&lt;`, not `<`.
export const unescapeXml = (s: string): string => s.replace(/<!\[CDATA\[([\s\S]*?)\]\]>/g, '$1').replace(/&(#x[0-9a-f]+|#\d+|\w+);/gi, entity);
export const attribute = (attrs: string, name: string): string => unescapeXml(new RegExp(`\\b${name}="([^"]*)"`).exec(attrs)?.[1] ?? '');

/**
 * The JUnit report of pytest: a `testcase` per test, its `failure`, `error` or `skipped`. A collection failure is an
 * `error` of its own `testcase`: the module did not load.
 */
function fromJUnit(xml: string): Report {
  const report: Report = { loadErrors: [], failures: [], ran: 0 };
  for (const tc of xml.matchAll(/<testcase\b[^>]*?(?:\/>|>([\s\S]*?)<\/testcase>)/g)) {
    const outcome = /<(failure|error|skipped)\b([^>]*?)(?:\/>|>([\s\S]*?)<\/\1>)/.exec(tc[1] ?? '');
    if (outcome?.[1] === 'skipped') continue;
    const message = outcome ? `${attribute(outcome[2]!, 'message')}\n${unescapeXml(outcome[3] ?? '')}` : '';
    if (outcome?.[1] === 'error' && /collection failure/.test(message)) {
      report.loadErrors.push(message);
      continue;
    }
    report.ran++;
    if (outcome) report.failures.push(message);
  }
  return report;
}

/** A report as a runner wrote it, JSON or JUnit XML; undefined when it is neither. */
function parseReport(text: string): Report | undefined {
  if (text.startsWith('<')) return /<testsuites?\b/.test(text) ? fromJUnit(text) : undefined;
  try {
    const json = JSON.parse(text) as Partial<JsonReport> | null;
    return Array.isArray(json?.testResults) ? fromJson(json as JsonReport) : undefined;
  } catch {
    return undefined;
  }
}

export type Runner = 'vitest' | 'jest' | 'pytest';

// The report of each runner, written to `$f` (set by the command that runs it): the default output stays as it was.
// pytest's `xunit1` gives each test its file, which names it to rerun it (ORC-164).
export const REPORT_FLAGS: Record<Runner, string> = {
  vitest: '--reporter=default --reporter=json --outputFile.json="$f"',
  jest: '--json --outputFile="$f"',
  pytest: '--junitxml="$f" -o junit_family=xunit1',
};

/** The last command of a shell line, which the arguments appended to the line reach. */
const lastCommand = (line: string): string => line.split(/&&|\|\||[;|]/).at(-1)!.trim();

/** The runner the last command of a shell line runs, which the arguments appended to the line reach. */
function runnerOf(line: string): Runner | undefined {
  for (const word of lastCommand(line).split(/\s+/)) {
    const name = word.split('/').at(-1);
    if (name === 'vitest' || name === 'jest' || name === 'pytest') return name;
  }
  return undefined;
}

/**
 * The package manager and the arguments of the last command of a line when it runs a script through npm, pnpm or yarn,
 * past its variables: undefined for another program, and for `exec` or `dlx`, which run one.
 */
function packageCall(line: string): { tool: string; args: string } | undefined {
  const call = /^(?:\w+=\S*\s+)*(npm|pnpm|yarn)(?:\s+|$)(.*)$/.exec(lastCommand(line));
  return !call || /^(?:exec|dlx)(?:\s|$)/.test(call[2]!) ? undefined : { tool: call[1]!, args: call[2]! };
}

const hasSeparator = (args: string): boolean => /(?:^|\s)--(?:\s|$)/.test(args);

type PackageJson = { scripts?: Record<string, unknown>; packageManager?: unknown };

/** The repository's `package.json`: empty without one, undefined when it does not parse as an object. */
async function readPackageJson(deps: Pick<RedDeps, 'showAtHead'>): Promise<PackageJson | undefined> {
  try {
    const pkg: unknown = JSON.parse((await deps.showAtHead('package.json')) ?? '{}');
    return isRecord(pkg) ? pkg : undefined;
  } catch {
    return undefined;
  }
}

/**
 * Whether the repository runs Yarn 2 or later (Berry), which passes a `--` on to the script where Yarn 1 strips it: by the
 * major of its `packageManager` field, or by a `.yarnrc.yml` when that names no Yarn.
 */
async function isYarnBerry(pkg: PackageJson | undefined, deps: Pick<RedDeps, 'showAtHead'>): Promise<boolean> {
  const major = typeof pkg?.packageManager === 'string' ? /^yarn@(\d+)/.exec(pkg.packageManager)?.[1] : undefined;
  return major ? Number(major) >= 2 : (await deps.showAtHead('.yarnrc.yml')) !== undefined;
}

/**
 * The repository's test command as files are appended to it, and the runner it runs (ORC-412, ORC-420). When its last command
 * runs a script through npm, pnpm or yarn, a `--` is added if it has none, so the files reach the script; under Yarn Berry,
 * which would pass the `--` on (`isYarnBerry`), none is added and one the line ends with is dropped. Its runner is the one that
 * script names in `package.json`. Otherwise the line is left as it is, and its runner is the one it names. No runner when the
 * flags would reach another program: the text output is read. `ownTimeout`: that script sets the per-test timeout (ORC-500).
 */
export async function testCommand(command: string, deps: Pick<RedDeps, 'showAtHead'>): Promise<{ line: string; runner?: Runner; ownTimeout?: true }> {
  const ran = (line: string, runner: Runner | undefined, script?: string) => ({ line, ...(runner ? { runner } : {}), ...(script && setsTimeout(script) ? { ownTimeout: true as const } : {}) });
  const call = packageCall(command);
  if (!call) return ran(command, runnerOf(command));
  const pkg = await readPackageJson(deps);
  const script = /^(?:run(?:-script)?\s+)?(\w[\w:.-]*)(?:\s|$)/.exec(call.args)?.[1];
  const body = script ? pkg?.scripts?.[script === 't' ? 'test' : script] : undefined;
  const named = typeof body === 'string' ? body : undefined;
  // No such script in the `package.json` read: a program pnpm or yarn runs (`pnpm vitest run`), named in the command, which
  // takes the files as they are. One that cannot be read: a script, presumably.
  if (pkg && named === undefined) return ran(command, runnerOf(command));
  const runner = runnerOf(named ?? command);
  if (call.tool === 'yarn' && (await isYarnBerry(pkg, deps))) return ran(command.replace(/\s+--\s*$/, ''), runner, named);
  return ran(hasSeparator(call.args) ? command : `${command.trimEnd()} --`, runner, named);
}

// ponytail: Python reads modules from the root or `src/`; other layouts read as packages, and are refused.
const PY_ROOTS = ['', 'src/'];

/** The test file of the step a runner's printed importer names: printed relative to a sub-root, or absolute. */
function testOf(importer: string | undefined, tests: readonly string[]): string | undefined {
  if (!importer) return tests.length === 1 ? tests[0] : undefined;
  return tests.find((t) => samePath(importer, t));
}

const pyCandidates = (module: string): string[] => PY_ROOTS.flatMap((r) => pyModule(module).map((p) => r + p));

export const escape = (s: string): string => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

/**
 * The module the test file `path` imports `symbol` from: on the syntax tree for TS and JS (ORC-342), on the source for
 * Python, which has no parser here: a `from <module> import ...` line naming it.
 */
function importOf(path: string, source: string, symbol: string): { module: string; python?: true } | undefined {
  if (!isPython(path)) {
    const module = importedFrom(parse(path, source), symbol);
    return module === undefined ? undefined : { module };
  }
  const py = new RegExp(`^\\s*from\\s+([\\w.]+)\\s+import\\s+[^\\n]*\\b${escape(symbol)}\\b`, 'm').exec(source);
  return py ? { module: py[1]!, python: true } : undefined;
}

/**
 * Whether the module at `path` (at baseSha) has `symbol`: a TS or JS module exports it (on the syntax tree, ORC-342); a
 * Python one defines, assigns or imports it at its top level (a line starting with it: no Python parser here).
 */
function hasSymbol(path: string, source: string, symbol: string): boolean {
  const s = escape(symbol);
  if (!isPython(path)) {
    // `module.exports = build()`: its names cannot be read, a mention of the symbol counts.
    const names = exportedNames(parse(path, source));
    return names ? names.has(symbol) : new RegExp(`\\b${s}\\b`).test(source);
  }
  return new RegExp(`^(?:(?:async\\s+)?def\\s+${s}\\b|class\\s+${s}\\b|${s}\\s*(?::[^=\\n]*)?=|(?:from\\s+\\S+\\s+)?import\\s+[^\\n#]*\\b${s}\\b)`, 'm').test(source);
}

export interface RedDeps {
  /** Files the step's commits changed, from the head the step started on (baseSha) to its head. */
  changed: readonly { path: string; deleted: boolean }[];
  /** Files changed in the worktree and not committed, untracked ones included. */
  uncommitted: readonly string[];
  run(command: string): Promise<{ exitCode: number | null; output: string }>;
  /** Of `paths`, those that exist at baseSha (a file, or a directory). */
  existsAtBase(paths: readonly string[]): Promise<Set<string>>;
  showAtBase(path: string): Promise<string | undefined>;
  /** A test file of the step, at its head. */
  showAtHead(path: string): Promise<string | undefined>;
  /**
   * The approved spec's « for any input » properties (ORC-261): each needs its test, in the file the factory names, committed by
   * this pass of the step or already at its head (`atHead`, an earlier pass's, frozen).
   */
  properties?: { ticketId: string; count: number; atHead: readonly string[] };
  /**
   * A file of the worktree, or of the run's `/tmp`, read and written: the step's property tests rerun under the factory's settings
   * once the red is verified (ORC-500), rewritten for that run and put back. Without it, no rerun.
   */
  files?: { read(path: string): Promise<string>; write(path: string, content: string): Promise<void> };
  /**
   * The approved spec's acceptance criteria (`count`) and the step's mapping of each to its tests (ORC-502): every criterion needs a
   * named test, in a test file the step committed, red in the run. A `nonRegression` one, by its number, says nothing changes:
   * its tests pass instead (ORC-546).
   */
  criteria?: { count: number; tests: readonly CriterionTests[]; nonRegression?: readonly number[] | undefined };
}

export interface RedResult {
  verified: boolean;
  cause: RedCause;
  /** The command run, empty when nothing ran. */
  command: string;
  exitCode: number | null;
  /** In French: why, for the journal and the agent's next attempt. */
  detail: string;
}

export const quote = (s: string): string => `'${s.replace(/'/g, `'\\''`)}'`;

/** Runs the tests the step added with the repository's test command, and says whether they are red for the right reason. */
export async function checkRed(repoCommand: string, deps: RedDeps): Promise<RedResult> {
  const verdict = (cause: RedCause, detail: string, ran = '', exitCode: number | null = null): RedResult => ({
    verified: RED_VERIFIED.has(cause),
    cause,
    command: ran,
    exitCode,
    detail,
  });
  const outside = [...deps.changed.map((f) => f.path), ...deps.uncommitted].filter((p) => !isTestFile(p));
  if (outside.length > 0) return verdict('scope', `The tests step changed files that are not tests: ${[...new Set(outside)].join(', ')}.`);
  const tests = deps.changed.filter((f) => !f.deleted && isTestSpec(f.path)).map((f) => normalizePath(f.path));
  if (tests.length === 0) return verdict('no_tests', 'The tests step committed no test.');
  const p = deps.properties;
  const owed = p ? missingProperties(p.ticketId, p.count, [...tests, ...p.atHead]) : [];
  if (p && owed.length) {
    const named = owed.map((n) => {
      const { ts, py } = propertyTestFiles(p.ticketId, n);
      return `property ${n}: \`${ts}\` or \`${py}\``;
    });
    return verdict('missing_property', `The tests step committed no test for an approved property, in the file the factory names: ${named.join('; ')}.`);
  }
  const c = deps.criteria;
  const mapped = c ? await unmappedCriteria(c.count, c.tests, tests, deps.showAtHead) : undefined;
  if (mapped?.problems.length) return verdict('criteria', `${CRITERIA}\n${mapped.problems.join('\n')}`);

  const { line, runner, ownTimeout } = await testCommand(repoCommand, deps);
  const ran = `${line} ${tests.map(quote).join(' ')}`;
  const { exitCode, output, report } = await runWithReport(ran, runner, deps);
  const read = exitCode === null || exitCode === 0 || report === undefined ? undefined : parseReport(report);
  const reading = read ? readReport(read) : readTestRun(exitCode, output);
  const tail = output.slice(-4000);
  const kept = new Set(c?.nonRegression);
  const lasting = mapped?.resolved.filter((m) => kept.has(m.criterion)) ?? [];
  // Nothing has to fail: every criterion says nothing changes, and no property waits for its code.
  const nothingToFail = !!c && lasting.length === c.count && !p?.count;
  let red = await redOf(reading, tests, deps, { ran, exitCode, tail });
  if (nothingToFail && red.cause === 'passing') red = verdict('non_regression', DETAIL.non_regression, ran, exitCode);
  if (mapped && red.verified) {
    const problems = await unmetCriteria(mapped.resolved, lasting, { report, tests, exitCode, line, deps });
    if (problems.length) return verdict('criteria', `${kept.size ? `${CRITERIA} ${NON_REGRESSION}` : CRITERIA}\n${problems.join('\n')}\n${tail}`, ran, exitCode);
  }
  const own = p ? propertyTests(p.ticketId, p.count, tests) : [];
  // Only a test that ran can run out of time: one that does not load (a missing module or export) cannot.
  if (red.cause !== 'assertion' || !own.length || !runner || !deps.files) return red;
  const rerun = await rerunAtRed(own, { line, runner, ...(ownTimeout ? { ownTimeout } : {}) }, deps, deps.files);
  // A rerun with no report of its tests is what verify's would be once they are frozen: a test that never yields to its timeout
  // (a synchronous property stuck in a loop), a run past the cap, a command its flags break.
  if (rerun.unread) return verdict('error', `${UNREAD} (exit ${rerun.unread.exitCode ?? 'none: stopped'})\n${rerun.unread.output.slice(-4000)}`, ran, exitCode);
  if (!rerun.timedOut.length) return red;
  return verdict('error', `${timeoutNote(rerun.timedOut)} verify reruns the property tests so once they are frozen: make the property faster now.\n${tail}`, ran, exitCode);
}

/**
 * After a verified red, the criteria whose tests are not where they should be: failing, or passing for a non-regression one
 * (`lasting`). Per test from the runner's report. A run read on its text output names no test: only the non-regression tests
 * are checked then, their files run on their own.
 */
async function unmetCriteria(
  resolved: readonly CriterionTests[],
  lasting: readonly CriterionTests[],
  run: { report: string | undefined; tests: readonly string[]; exitCode: number | null; line: string; deps: RedDeps },
): Promise<string[]> {
  const isRed = namedRedOf(run.report, run.tests);
  const passed = passedOf(run.report, run.tests);
  if (isRed && passed) return [...notRedCriteria(resolved.filter((m) => !lasting.includes(m)), isRed), ...notGreenCriteria(lasting, passed)];
  if (!lasting.length || run.exitCode === 0) return [];
  const files = [...new Set(lasting.flatMap((m) => m.tests.map((t) => t.file)))];
  const own = await run.deps.run(`${run.line} ${files.map(quote).join(' ')}`);
  if (own.exitCode === 0) return [];
  const which = lasting.map((m) => `Criterion ${m.criterion} (non-regression)`).join(', ');
  return [`${which}: the runner gave no report per test, and ${files.map((f) => `\`${f}\``).join(', ')} do not pass on their own (exit ${own.exitCode ?? 'none: stopped'}): put the non-regression tests in a file of their own, that passes.\n${own.output.slice(-4000)}`];
}

/** The verdict a reading of the run gives: a missing module or symbol is judged against the base. */
async function redOf(reading: TestRunReading, tests: readonly string[], deps: RedDeps, run: { ran: string; exitCode: number | null; tail: string }): Promise<RedResult> {
  const { ran, exitCode, tail } = run;
  const verdict = (cause: RedCause, detail: string): RedResult => ({ verified: RED_VERIFIED.has(cause), cause, command: ran, exitCode, detail });
  if (reading.kind !== 'missing') return verdict(reading.kind, `${DETAIL[reading.kind]}\n${tail}`);
  let cause: keyof typeof DETAIL = 'missing_module';
  for (const m of reading.missing) {
    const judged = await judge(m, tests, deps);
    if (judged !== 'missing_module' && judged !== 'missing_export') return verdict(judged, `${DETAIL[judged]}\n${tail}`);
    if (judged === 'missing_export') cause = judged;
  }
  return verdict(cause, `${DETAIL[cause]} (${reading.missing.map((m) => m.symbol ?? m.module).join(', ')})`);
}

const CRITERIA = 'Each acceptance criterion of the approved spec needs at least one test in `criteria_tests`, committed by the step, that fails before the code exists. Hand back the whole mapping, every criterion, the ones already right included.';

const NON_REGRESSION = 'A criterion marked non-regression is the exception: its tests pass before the code exists.';

const UNREAD = 'The property tests of the step, run as verify reruns them once they are frozen, gave no report of their tests: verify would fail on them so.';

/**
 * The step's property tests run as `verify` reruns them (ORC-500): the factory's runs and timeout, over the repository's, each
 * rewritten file put back as the step left it. Failing is what a red test does: returned are the tests that ran out of time, and
 * the first run that exited red with no readable report (`unread`). A file the run did not write (the pytest plugin's list of the
 * files it settled) reads empty.
 */
async function rerunAtRed(files: readonly string[], test: { line: string; runner: Runner; ownTimeout?: true }, deps: RedDeps, io: NonNullable<RedDeps['files']>): Promise<{ timedOut: string[]; unread?: { exitCode: number | null; output: string } }> {
  const sources = new Map(await Promise.all(files.map(async (f) => [f, isPython(f) ? undefined : await io.read(f)] as const)));
  const env = (vars: Record<string, string>) => Object.entries(vars).map(([k, v]) => `export ${k}=${quote(v)}; `).join('');
  let unread: { exitCode: number | null; output: string } | undefined;
  const { timedOut } = await rerunProperties(sources, test.runner === 'pytest' ? { py: test.line } : { js: test }, {
    write: io.write,
    read: (p) => io.read(p).catch(() => ''),
    run: async (l, runner, vars) => {
      const r = await runWithReport(`${env(vars)}${l}`, runner, deps);
      if (r.exitCode !== 0 && !readTests(r.report)) unread ??= r;
      return r;
    },
    counts: () => true,
    restore: true,
  });
  return { timedOut, ...(unread ? { unread } : {}) };
}

/**
 * Runs `ran`, with the flags that make `runner` write its report to a file of its own, printed after the output behind a
 * marker no test can know. Without a runner, `ran` as it is.
 */
async function runWithReport(ran: string, runner: Runner | undefined, deps: RedDeps): Promise<{ exitCode: number | null; output: string; report?: string }> {
  if (!runner) return deps.run(ran);
  const id = randomUUID();
  const marker = `@@factory-report-${id}@@`;
  const end = `@@factory-report-end-${id}@@`;
  const script = [
    `f="\${TMPDIR:-/tmp}/factory-report-${id}"`,
    // pytest stops at a module it cannot collect: the other files' tests would not run, and the criteria check could not see them red.
    `${ran} ${REPORT_FLAGS[runner]}${runner === 'pytest' ? ' --continue-on-collection-errors' : ''}`,
    's=$?',
    `printf '\\n%s\\n' '${marker}'`,
    'cat "$f" 2>/dev/null',
    `printf '\\n%s\\n' '${end}'`,
    'rm -f "$f"',
    'exit $s',
  ].join('\n');
  const { exitCode, output } = await deps.run(script);
  // Between its two markers: the runner's stdout comes before, and its stderr, which a sandbox appends, after (jest
  // writes its whole run there).
  const at = output.indexOf(`\n${marker}\n`);
  const to = output.indexOf(`\n${end}\n`, at);
  if (at === -1 || to === -1) return { exitCode, output };
  return { exitCode, output: output.slice(0, at) + output.slice(to + end.length + 2), report: output.slice(at + marker.length + 2, to).trim() };
}

/** What one missing module or symbol is: something the build will create, or a broken test. */
async function judge(m: Missing, tests: readonly string[], deps: RedDeps): Promise<keyof typeof DETAIL> {
  let { module, python } = m;
  let test = testOf(m.importer, tests);
  if (module === undefined) {
    // An undefined function (vitest): its module is the one a test file imports it from.
    for (const t of tests) {
      const found = importOf(t, (await deps.showAtHead(t)) ?? '', m.symbol!);
      if (!found) continue;
      [module, python, test] = [found.module, found.python, t];
      break;
    }
    if (module === undefined) return 'error';
  }
  let candidates: string[];
  if (python) {
    // A module of a package the repository has: not an installed package.
    const top = module.split('.')[0]!;
    const roots = await deps.existsAtBase(PY_ROOTS.flatMap((r) => [`${r}${top}`, `${r}${top}.py`]));
    if (module.startsWith('.') || roots.size === 0) return 'missing_package';
    candidates = pyCandidates(module);
  } else {
    if (!module.startsWith('.')) return 'missing_package';
    if (!test) return 'compile';
    candidates = tsCandidates(module, test);
  }
  const atBase = await deps.existsAtBase(candidates);
  if (m.symbol === undefined) return atBase.size === 0 ? 'missing_module' : 'module_at_base';
  // A missing export of a module the build creates is a missing module; of one that exists, the symbol must be new.
  const existing = candidates.find((c) => atBase.has(c));
  if (!existing) return 'missing_module';
  return hasSymbol(existing, (await deps.showAtBase(existing)) ?? '', m.symbol) ? 'compile' : 'missing_export';
}

const DETAIL: Record<Exclude<RedCause, 'scope' | 'missing_property' | 'criteria' | 'infra' | 'repo_config'>, string> = {
  assertion: 'The tests fail on an assertion: red verified.',
  non_regression: 'Every criterion is a non-regression one and their tests pass: red verified.',
  missing_module: 'The tests fail on a module the ticket has to create: red verified',
  missing_export: 'The tests fail on what an existing module does not export yet: red verified',
  module_at_base: 'A module the tests cannot find exists before the ticket: the import is broken.',
  missing_package: 'The tests import a package that is not installed: the ticket does not create packages.',
  compile: 'The tests do not compile (syntax, compilation or loading error, or a symbol that already exists).',
  error: 'The tests fail without an assertion (runtime error, timeout).',
  no_tests: 'No test ran.',
  passing: 'The tests already pass: they do not test what the ticket asks for.',
};
