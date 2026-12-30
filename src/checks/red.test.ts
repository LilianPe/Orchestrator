import { describe, expect, it } from 'vitest';
import { checkRed, readTestRun, testCommand, type RedDeps } from './red.js';

// Trimmed outputs of each runner, as they print them.
const VITEST_ASSERTION = `
 FAIL  src/export.test.ts > exportCsv > writes a header
AssertionError: expected '' to be 'id,score'
 Test Files  1 failed (1)
      Tests  1 failed (1)`;
const VITEST_SYNTAX = `
 FAIL  src/export.test.ts [ src/export.test.ts ]
Error: Transform failed with 1 error:
/work/src/export.test.ts:3:10: ERROR: Expected ")" but found "{"
 Test Files  1 failed (1)`;
const VITEST_MISSING = `
 FAIL  src/export.test.ts [ src/export.test.ts ]
Error: Failed to resolve import "./export.js" from "src/export.test.ts". Does the file exist?
 Test Files  1 failed (1)`;
const VITEST_NO_TESTS = `No test files found, exiting with code 1`;
const VITEST_NOT_A_FUNCTION = `
 FAIL  src/export.test.ts > exportCsv
TypeError: (0 , __vi_import_0__.exportCsv) is not a function
 Test Files  1 failed (1)`;
const VITEST_RUNTIME_ERROR = `
 FAIL  src/export.test.ts > exportCsv
TypeError: Cannot read properties of undefined (reading 'rows')
 Test Files  1 failed (1)`;
const JEST_ASSERTION = `
 FAIL  src/export.test.ts
  ● exportCsv › writes a header
    expect(received).toBe(expected) // Object.is equality
    Expected: "id,score"
    Received: ""
Tests:       1 failed, 1 total`;
const JEST_MISSING = `
 FAIL  src/export.test.ts
  ● Test suite failed to run
    Cannot find module './export' from 'src/export.test.ts'
Tests:       0 total`;
const JEST_SYNTAX = `
 FAIL  src/export.test.ts
  ● Test suite failed to run
    SyntaxError: /work/src/export.test.ts: Unexpected token (3:10)`;
const JEST_NO_TESTS = `No tests found, exiting with code 1`;
const TS_JEST_NO_EXPORT = `
 FAIL  src/export.test.ts
  ● Test suite failed to run
    src/export.test.ts:1:10 - error TS2305: Module '"./export"' has no exported member 'exportCsv'.`;
const TS_JEST_NO_MODULE = `
 FAIL  src/export.test.ts
  ● Test suite failed to run
    src/export.test.ts:1:27 - error TS2307: Cannot find module './export' or its corresponding type declarations.`;
const TS_JEST_TYPE_ERROR = `
    src/export.test.ts:1:27 - error TS2307: Cannot find module './export' or its corresponding type declarations.
    src/export.test.ts:4:7 - error TS2322: Type 'string' is not assignable to type 'number'.`;
const NODE_ESM_NO_EXPORT = `SyntaxError: The requested module './export.js' does not provide an export named 'exportCsv'`;
const PYTEST_HEADER = `============================= test session starts ==============================
collected 0 items / 1 error

==================================== ERRORS ====================================
_______________ ERROR collecting tests/test_export.py _______________
ImportError while importing test module '/work/tests/test_export.py'.`;
const PYTEST_FOOTER = `=========================== short test summary info ============================
ERROR tests/test_export.py
!!!!!!!!!!!!!!!!!!!! Interrupted: 1 error during collection !!!!!!!!!!!!!!!!!!!!
=============================== 1 error in 0.05s ===============================`;
const PYTEST_ASSERTION = `
    def test_header():
>       assert export_csv([]) == "id,score"
E       AssertionError: assert '' == 'id,score'
FAILED tests/test_export.py::test_header - AssertionError
========================= 1 failed in 0.03s =========================`;
const PYTEST_MISSING = `${PYTEST_HEADER}\nE   ModuleNotFoundError: No module named 'app.export'\n${PYTEST_FOOTER}`;
const PYTEST_PACKAGE = `${PYTEST_HEADER}\nE   ModuleNotFoundError: No module named 'requests'\n${PYTEST_FOOTER}`;
const PYTEST_NO_NAME = `${PYTEST_HEADER}\nE   ImportError: cannot import name 'export_csv' from 'app.export' (/work/app/export.py)\n${PYTEST_FOOTER}`;
const PYTEST_SYNTAX = `
_______________ ERROR collecting tests/test_export.py _______________
E     File "/work/tests/test_export.py", line 3
E       def test_header(:
E   SyntaxError: invalid syntax
!!!!!!!!!!!!!!!!!!! Interrupted: 1 error during collection !!!!!!!!!!!!!!!!!!!`;
const PYTEST_NO_TESTS = `collected 0 items\n\n========================= no tests ran in 0.01s =========================`;

describe('readTestRun', () => {
  it('reads a failure on an assertion, for vitest, jest and pytest', () => {
    for (const out of [VITEST_ASSERTION, JEST_ASSERTION, PYTEST_ASSERTION]) expect(readTestRun(1, out)).toEqual({ kind: 'assertion' });
  });

  it('reads a syntax or compilation error, for each runner, and a TS error besides a missing module', () => {
    for (const out of [VITEST_SYNTAX, JEST_SYNTAX, PYTEST_SYNTAX, TS_JEST_TYPE_ERROR]) expect(readTestRun(1, out).kind, out).toBe('compile');
  });

  it('reads a missing module with what imported it, the pytest header with 0 items included', () => {
    expect(readTestRun(1, VITEST_MISSING)).toEqual({ kind: 'missing', missing: [{ module: './export.js', importer: 'src/export.test.ts' }] });
    expect(readTestRun(1, JEST_MISSING)).toEqual({ kind: 'missing', missing: [{ module: './export', importer: 'src/export.test.ts' }] });
    expect(readTestRun(1, TS_JEST_NO_MODULE)).toEqual({ kind: 'missing', missing: [{ module: './export', importer: 'src/export.test.ts' }] });
    expect(readTestRun(2, PYTEST_MISSING)).toEqual({ kind: 'missing', missing: [{ module: 'app.export', python: true }] });
  });

  it('reads a missing export of a module, for each runner', () => {
    expect(readTestRun(1, TS_JEST_NO_EXPORT)).toEqual({ kind: 'missing', missing: [{ module: './export', symbol: 'exportCsv', importer: 'src/export.test.ts' }] });
    expect(readTestRun(1, NODE_ESM_NO_EXPORT)).toEqual({ kind: 'missing', missing: [{ module: './export.js', symbol: 'exportCsv' }] });
    expect(readTestRun(1, VITEST_NOT_A_FUNCTION)).toEqual({ kind: 'missing', missing: [{ symbol: 'exportCsv' }] });
    expect(readTestRun(2, PYTEST_NO_NAME)).toEqual({ kind: 'missing', missing: [{ module: 'app.export', symbol: 'export_csv', python: true }] });
  });

  it('reads no test run, and tests that already pass', () => {
    for (const [code, out] of [[1, VITEST_NO_TESTS], [1, JEST_NO_TESTS], [5, PYTEST_NO_TESTS]] as const) expect(readTestRun(code, out).kind).toBe('no_tests');
    expect(readTestRun(0, ' Test Files  1 passed (1)')).toEqual({ kind: 'passing' });
  });

  it('reads a failure with no assertion (a runtime error, a timeout) as an error', () => {
    expect(readTestRun(1, VITEST_RUNTIME_ERROR).kind).toBe('error');
    expect(readTestRun(null, '').kind).toBe('error');
  });
});

interface Repo {
  /** Files at baseSha, with their content. */
  base?: Record<string, string>;
  /** Test files at the step's head, with their content. */
  head?: Record<string, string>;
  uncommitted?: string[];
}

/** Deps of a tests step that committed `files`, whose run prints `output` with `exitCode`. */
function deps(files: string[], exitCode: number | null, output: string, repo: Repo = {}): RedDeps & { commands: string[] } {
  const commands: string[] = [];
  const base = repo.base ?? {};
  return {
    commands,
    changed: files.map((path) => ({ path, deleted: false })),
    uncommitted: repo.uncommitted ?? [],
    run: async (command) => {
      commands.push(command);
      return { exitCode, output };
    },
    existsAtBase: async (paths) => new Set(paths.filter((p) => p in base || Object.keys(base).some((f) => f.startsWith(`${p}/`)))),
    showAtBase: async (path) => base[path],
    showAtHead: async (path) => repo.head?.[path],
  };
}

describe('checkRed', () => {
  it('runs only the added test files, not their helpers, and verifies a red on an assertion', async () => {
    const d = deps(['src/export.test.ts', 'tests/test_b.py', 'tests/fixtures/data.json', 'tests/conftest.py'], 1, VITEST_ASSERTION);
    expect(await checkRed('npm test --', d)).toMatchObject({ verified: true, cause: 'assertion' });
    expect(d.commands).toEqual(["npm test -- 'src/export.test.ts' 'tests/test_b.py'"]);
  });

  it('refuses a compilation error', async () => {
    expect(await checkRed('npx vitest run', deps(['src/export.test.ts'], 1, VITEST_SYNTAX))).toMatchObject({ verified: false, cause: 'compile' });
  });

  it('accepts a missing module only when its path does not exist at baseSha (TypeScript)', async () => {
    expect(await checkRed('npx vitest run', deps(['src/export.test.ts'], 1, VITEST_MISSING))).toMatchObject({ verified: true, cause: 'missing_module' });
    const present = deps(['src/export.test.ts'], 1, JEST_MISSING, { base: { 'src/export.ts': '' } });
    expect(await checkRed('npx jest', present)).toMatchObject({ verified: false, cause: 'module_at_base' });
    expect(await checkRed('npx jest', deps(['src/export.test.ts'], 1, TS_JEST_NO_MODULE))).toMatchObject({ verified: true, cause: 'missing_module' });
  });

  it('resolves a relative module from the test file of the diff, under a sub-root', async () => {
    const d = deps(['packages/api/src/export.test.ts'], 1, JEST_MISSING, { base: { 'src/export.ts': '' } });
    expect(await checkRed('npx jest', d)).toMatchObject({ verified: true, cause: 'missing_module' });
    const present = deps(['packages/api/src/export.test.ts'], 1, JEST_MISSING, { base: { 'packages/api/src/export.ts': '' } });
    expect(await checkRed('npx jest', present)).toMatchObject({ verified: false, cause: 'module_at_base' });
  });

  it('accepts a missing Python module of a package of the repository, not when it exists at baseSha', async () => {
    const repo = { base: { 'app/__init__.py': '' } };
    expect(await checkRed('pytest', deps(['tests/test_export.py'], 2, PYTEST_MISSING, repo))).toMatchObject({ verified: true, cause: 'missing_module' });
    const present = deps(['tests/test_export.py'], 2, PYTEST_MISSING, { base: { 'app/__init__.py': '', 'app/export/__init__.py': '' } });
    expect(await checkRed('pytest', present)).toMatchObject({ verified: false, cause: 'module_at_base' });
  });

  it('refuses a missing package, Python or npm: the build does not install one', async () => {
    expect(await checkRed('pytest', deps(['tests/test_export.py'], 2, PYTEST_PACKAGE))).toMatchObject({ verified: false, cause: 'missing_package' });
    expect(await checkRed('pytest', deps(['tests/test_export.py'], 2, PYTEST_MISSING))).toMatchObject({ verified: false, cause: 'missing_package' });
    const npm = "Cannot find module 'left-pad' from 'src/export.test.ts'";
    expect(await checkRed('npx jest', deps(['src/export.test.ts'], 1, npm))).toMatchObject({ verified: false, cause: 'missing_package' });
  });

  it('accepts a missing export of a module that exists, only when the symbol is not there at baseSha', async () => {
    const without = { base: { 'src/export.ts': 'export const other = 1;\n' } };
    const withIt = { base: { 'src/export.ts': 'export function exportCsv() {}\n' } };
    for (const out of [TS_JEST_NO_EXPORT, NODE_ESM_NO_EXPORT]) {
      expect(await checkRed('npx jest', deps(['src/export.test.ts'], 1, out, without)), out).toMatchObject({ verified: true, cause: 'missing_export' });
      expect(await checkRed('npx jest', deps(['src/export.test.ts'], 1, out, withIt)), out).toMatchObject({ verified: false, cause: 'compile' });
    }
    const py = { base: { 'app/__init__.py': '', 'app/export.py': 'def other(): pass\n' } };
    expect(await checkRed('pytest', deps(['tests/test_export.py'], 2, PYTEST_NO_NAME, py))).toMatchObject({ verified: true, cause: 'missing_export' });
  });

  it('finds the module of an undefined function in the imports of the test file (vitest)', async () => {
    const head = { 'src/export.test.ts': "import { describe } from 'vitest';\nimport { exportCsv, other } from './export';\n" };
    const d = deps(['src/export.test.ts'], 1, VITEST_NOT_A_FUNCTION, { base: { 'src/export.ts': 'export const other = 1;\n' }, head });
    expect(await checkRed('npx vitest run', d)).toMatchObject({ verified: true, cause: 'missing_export' });
    // Not imported by a test: nothing says what is missing.
    expect(await checkRed('npx vitest run', deps(['src/export.test.ts'], 1, VITEST_NOT_A_FUNCTION))).toMatchObject({ verified: false, cause: 'error' });
  });

  it('refuses tests that already pass, and a step that added no test', async () => {
    expect(await checkRed('npm test --', deps(['src/export.test.ts'], 0, 'ok'))).toMatchObject({ verified: false, cause: 'passing' });
    const none = deps(['tests/fixtures/data.json'], 1, '');
    expect(await checkRed('npm test --', none)).toMatchObject({ verified: false, cause: 'no_tests' });
    expect(none.commands).toEqual([]);
  });

  it('refuses a step that left an approved property without its test, naming the file it is owed (ORC-261)', async () => {
    const properties = { ticketId: 'ORC-12', count: 2, atHead: [] };
    const d = { ...deps(['src/export.test.ts', 'src/orc-12.property-1.test.ts'], 1, VITEST_ASSERTION), properties };
    const red = await checkRed('npx vitest run', d);
    expect(red).toMatchObject({ verified: false, cause: 'missing_property' });
    expect(red.detail).toContain('orc-12.property-2.test.ts');
    expect(red.detail).toContain('test_orc_12_property_2.py');
    expect(d.commands).toEqual([]);
    const all = { ...deps(['src/orc-12.property-1.test.ts', 'tests/test_orc_12_property_2.py'], 1, VITEST_ASSERTION), properties };
    expect(await checkRed('npx vitest run', all)).toMatchObject({ verified: true, cause: 'assertion' });
  });

  it('takes a property test an earlier pass of the step committed: it is at the head, frozen already (ORC-261)', async () => {
    const properties = { ticketId: 'ORC-12', count: 2, atHead: ['src/orc-12.property-1.test.ts', 'src/export.ts'] };
    const d = { ...deps(['tests/test_orc_12_property_2.py'], 1, VITEST_ASSERTION), properties };
    expect(await checkRed('npx vitest run', d)).toMatchObject({ verified: true, cause: 'assertion' });
  });

  it('fails the step when it touched a file that is not a test, committed or not, without running anything', async () => {
    const d = deps(['src/export.test.ts', 'src/export.ts'], 1, VITEST_ASSERTION);
    expect(await checkRed('npm test --', d)).toMatchObject({ verified: false, cause: 'scope', detail: expect.stringContaining('src/export.ts') });
    const dirty = deps(['src/export.test.ts'], 1, VITEST_ASSERTION, { uncommitted: ['src/draft.ts', 'src/wip.test.ts'] });
    expect(await checkRed('npm test --', dirty)).toMatchObject({ verified: false, cause: 'scope', detail: expect.stringContaining('src/draft.ts') });
    expect([...d.commands, ...dirty.commands]).toEqual([]);
  });

  it('does not run a test file the step deleted', async () => {
    const d = { ...deps(['src/export.test.ts'], 1, VITEST_ASSERTION), changed: [{ path: 'src/export.test.ts', deleted: false }, { path: 'src/old.test.ts', deleted: true }] };
    await checkRed('npm test --', d);
    expect(d.commands).toEqual(["npm test -- 'src/export.test.ts'"]);
  });
});

// ORC-342: the runner's machine report, not its text output.
interface ReportTest {
  fullName: string;
  /** Its own title, past its describe blocks: its full name by default. */
  title?: string;
  status: 'passed' | 'failed' | 'pending';
  failureMessages?: string[];
}

/** A JSON report as vitest and jest write it (`--reporter=json`, `--json`), trimmed to what the check reads. */
function jsonReport(files: { name: string; message?: string; tests: ReportTest[] }[]): string {
  const tests = files.flatMap((f) => f.tests);
  return JSON.stringify({
    numTotalTests: tests.length,
    numPassedTests: tests.filter((t) => t.status === 'passed').length,
    numFailedTests: tests.filter((t) => t.status === 'failed').length,
    success: false,
    testResults: files.map((f) => ({
      name: `/work/${f.name}`,
      status: f.message || f.tests.some((t) => t.status === 'failed') ? 'failed' : 'passed',
      message: f.message ?? '',
      assertionResults: f.tests.map((t) => ({ ancestorTitles: [], title: t.fullName, failureMessages: [], ...t })),
    })),
  });
}

const ASSERTION_FAILURE = 'AssertionError: expected 1 to be 2 // Object.is equality\n    at /work/src/export.test.ts:4:38';

/** Deps whose run prints `output`, then writes `report` where the command asked for it. */
function reporting(files: string[], exitCode: number | null, output: string, report: string | undefined, repo: Repo = {}, stderr = ''): RedDeps & { commands: string[] } {
  const d = deps(files, exitCode, output, repo);
  return {
    ...d,
    run: async (command) => {
      d.commands.push(command);
      const id = /'@@factory-report-([\w-]+)@@'/.exec(command)?.[1];
      // As a sandbox returns it: stdout, then stderr.
      const stdout = report === undefined || !id ? output : `${output}\n@@factory-report-${id}@@\n${report}\n@@factory-report-end-${id}@@\n`;
      return { exitCode, output: stdout + stderr };
    },
  };
}

describe('checkRed reads the runner report (ORC-342)', () => {
  it('a passing test whose name says fail or AssertionError does not make the run red', async () => {
    const output = ' ✓ src/export.test.ts > fails with an AssertionError on bad input\n Tests  1 passed (1)\n ERROR: Coverage for lines (12%) does not meet threshold (80%)';
    // The text alone reads an assertion: the name says so.
    expect(readTestRun(1, output).kind).toBe('assertion');
    const report = jsonReport([{ name: 'src/export.test.ts', tests: [{ fullName: 'fails with an AssertionError on bad input', status: 'passed' }] }]);
    expect(await checkRed('npx vitest run', reporting(['src/export.test.ts'], 1, output, report))).toMatchObject({ verified: false, cause: 'passing' });
  });

  it('a failing assertion beside a passing test named after a SyntaxError is an assertion', async () => {
    const output = ' ✓ src/export.test.ts > rejects a SyntaxError in the header\n × src/export.test.ts > writes a header\nAssertionError: expected 1 to be 2';
    expect(readTestRun(1, output).kind).toBe('compile');
    const report = jsonReport([
      {
        name: 'src/export.test.ts',
        tests: [
          { fullName: 'rejects a SyntaxError in the header', status: 'passed' },
          { fullName: 'writes a header', status: 'failed', failureMessages: [ASSERTION_FAILURE] },
        ],
      },
    ]);
    expect(await checkRed('npx vitest run', reporting(['src/export.test.ts'], 1, output, report))).toMatchObject({ verified: true, cause: 'assertion' });
  });

  it('asks vitest and jest for their JSON report, pytest for its JUnit report, after the test files; the command it records is the plain one', async () => {
    const cases: [string, RegExp][] = [
      ['npx vitest run', /^npx vitest run 'src\/export\.test\.ts' --reporter=default --reporter=json --outputFile\.json="\$f"/m],
      ['npx jest', /^npx jest 'src\/export\.test\.ts' --json --outputFile="\$f"/m],
      ['python -m pytest', /^python -m pytest 'src\/export\.test\.ts' --junitxml="\$f"/m],
    ];
    for (const [command, flags] of cases) {
      const d = reporting(['src/export.test.ts'], 1, VITEST_ASSERTION, undefined);
      expect(await checkRed(command, d), command).toMatchObject({ command: `${command} 'src/export.test.ts'` });
      expect(d.commands[0], command).toMatch(flags);
    }
  });

  it('through npm test, reads the runner of the test script, only when the flags reach it', async () => {
    const pkg = (test: string) => ({ head: { 'package.json': JSON.stringify({ scripts: { test } }) } });
    const ran = async (command: string, test: string) => {
      const d = reporting(['src/export.test.ts'], 1, VITEST_ASSERTION, undefined, pkg(test));
      await checkRed(command, d);
      return d.commands[0]!;
    };
    expect(await ran('npm test --', 'tsc --noEmit && vitest run')).toContain("npm test -- 'src/export.test.ts' --reporter=default --reporter=json");
    // The flags would go to another command, or to npm itself: the text output is read.
    expect(await ran('npm test --', 'vitest run && echo done')).toBe("npm test -- 'src/export.test.ts'");
    expect(await ran('npm test --', 'mocha')).toBe("npm test -- 'src/export.test.ts'");
  });

  it('adds the `--` a command run by npm, pnpm or yarn lacks, so the test files reach the script (ORC-412)', async () => {
    const pkg = { head: { 'package.json': JSON.stringify({ scripts: { test: 'mocha' } }) } };
    const ran = async (command: string) => {
      const d = reporting(['src/export.test.ts'], 1, VITEST_ASSERTION, undefined, pkg);
      const result = await checkRed(command, d);
      // What it ran, the runner's report flags aside.
      expect(d.commands[0], command).toContain(result.command);
      return result.command;
    };
    expect(await ran('npm test')).toBe("npm test -- 'src/export.test.ts'");
    expect(await ran('pnpm run test --silent')).toBe("pnpm run test --silent -- 'src/export.test.ts'");
    expect(await ran('yarn test')).toBe("yarn test -- 'src/export.test.ts'");
    expect(await ran('npm ci && npm test ')).toBe("npm ci && npm test -- 'src/export.test.ts'");
    // One that has its `--`, or that npm, pnpm or yarn does not run, is left as it is.
    expect(await ran('npm test -- --run')).toBe("npm test -- --run 'src/export.test.ts'");
    expect(await ran('npx mocha')).toBe("npx mocha 'src/export.test.ts'");
    expect(await ran('make test')).toBe("make test 'src/export.test.ts'");
    expect(await ran('npmx test')).toBe("npmx test 'src/export.test.ts'");
    // The last command of the line is the one the files reach, past its variables.
    expect(await ran('cd web && CI=1 npm test')).toBe("cd web && CI=1 npm test -- 'src/export.test.ts'");
    expect(await ran('npm run build -- --prod && npm test')).toBe("npm run build -- --prod && npm test -- 'src/export.test.ts'");
    expect(await ran('npm ci && npx vitest run')).toBe("npm ci && npx vitest run 'src/export.test.ts'");
    // `exec` and `dlx` run a program, not a script.
    expect(await ran('pnpm exec vitest run')).toBe("pnpm exec vitest run 'src/export.test.ts'");
    expect(await ran('yarn dlx jest')).toBe("yarn dlx jest 'src/export.test.ts'");
  });

  it('through `npm test` without `--`, reads the runner of the test script and asks it for its report (ORC-412)', async () => {
    const d = reporting(['src/export.test.ts'], 1, VITEST_ASSERTION, undefined, { head: { 'package.json': JSON.stringify({ scripts: { test: 'vitest run' } }) } });
    expect(await checkRed('npm test', d)).toMatchObject({ command: "npm test -- 'src/export.test.ts'" });
    expect(d.commands[0]).toContain("npm test -- 'src/export.test.ts' --reporter=default --reporter=json");
  });

  it('adds no `--` for Yarn Berry, which passes it on to the script, and still reads the runner of its script (ORC-420)', async () => {
    const ran = async (head: Record<string, string>, command = 'yarn test') => {
      const d = reporting(['src/export.test.ts'], 1, VITEST_ASSERTION, undefined, { head: { 'package.json': JSON.stringify({ scripts: { test: 'vitest run' } }), ...head } });
      await checkRed(command, d);
      return d.commands[0]!;
    };
    const berry = "yarn test 'src/export.test.ts' --reporter=default --reporter=json";
    // Berry, by the `packageManager` field or by its `.yarnrc.yml`: the files reach vitest, filtered.
    expect(await ran({ 'package.json': JSON.stringify({ packageManager: 'yarn@4.5.0', scripts: { test: 'vitest run' } }) })).toContain(berry);
    expect(await ran({ '.yarnrc.yml': 'nodeLinker: node-modules\n' })).toContain(berry);
    expect(await ran({ '.yarnrc.yml': '' }, 'cd web && yarn run test')).toContain("cd web && yarn run test 'src/export.test.ts' --reporter=default");
    // Yarn 1 strips the `--`; npm and pnpm need it whatever Yarn's files say.
    expect(await ran({ 'package.json': JSON.stringify({ packageManager: 'yarn@1.22.22', scripts: { test: 'vitest run' } }), '.yarnrc.yml': '' })).toContain("yarn test -- 'src/export.test.ts' --reporter=default");
    expect(await ran({})).toContain("yarn test -- 'src/export.test.ts' --reporter=default");
    expect(await ran({ '.yarnrc.yml': '' }, 'npm test')).toContain("npm test -- 'src/export.test.ts' --reporter=default");
    // `yarn dlx` runs a program, as before.
    expect(await ran({ '.yarnrc.yml': '' }, 'yarn dlx vitest run')).toContain("yarn dlx vitest run 'src/export.test.ts' --reporter=default");
    // A `--` the command ends with would reach the script: dropped.
    expect(await ran({ '.yarnrc.yml': '' }, 'yarn test --')).toContain(berry);
  });

  it('adds no `--` to a program pnpm or yarn runs, which no script names; reads the one the command names past an unreadable package.json (ORC-420)', async () => {
    const ran = async (pkg: string, command: string) => {
      const d = reporting(['src/export.test.ts'], 1, VITEST_ASSERTION, undefined, { head: { 'package.json': pkg } });
      await checkRed(command, d);
      return d.commands[0]!;
    };
    const scripts = JSON.stringify({ scripts: { test: 'mocha' } });
    expect(await ran(scripts, 'pnpm vitest run')).toContain("pnpm vitest run 'src/export.test.ts' --reporter=default");
    expect(await ran(scripts, 'yarn jest')).toContain("yarn jest 'src/export.test.ts' --json");
    expect(await ran('{', 'yarn jest')).toContain("yarn jest -- 'src/export.test.ts' --json");
  });

  it('says when the npm script sets the per-test timeout, in either spelling: the property rerun cannot replace it (ORC-500)', async () => {
    const of = (test: string) => testCommand('npm test', { showAtHead: async (p) => (p === 'package.json' ? JSON.stringify({ scripts: { test } }) : undefined) });
    expect(await of('vitest run --testTimeout=10000')).toEqual({ line: 'npm test --', runner: 'vitest', ownTimeout: true });
    expect(await of('vitest run --test-timeout 10000')).toMatchObject({ ownTimeout: true });
    expect(await of('vitest run')).toEqual({ line: 'npm test --', runner: 'vitest' });
    // Only the last command's: the one the files reach.
    expect(await of('jest --testTimeout=60000 legacy && vitest run')).toEqual({ line: 'npm test --', runner: 'vitest' });
  });

  it('reads the script of the last command, through yarn too, past its variables (ORC-412)', async () => {
    const runner = async (command: string) => (await testCommand(command, { showAtHead: async (p) => (p === 'package.json' ? JSON.stringify({ scripts: { test: 'vitest run' } }) : undefined) })).runner;
    expect(await runner('cd web && CI=1 npm test --')).toBe('vitest');
    expect(await runner('npm ci && npm test --')).toBe('vitest');
    expect(await runner('yarn test --')).toBe('vitest');
    expect(await runner('yarn jest --')).toBe('jest');
    expect(await runner('npm test')).toBe('vitest');
    expect(await runner('npm run lint')).toBeUndefined();
  });

  it('reads a test file that did not load from the report: a missing module', async () => {
    const report = jsonReport([{ name: 'src/export.test.ts', message: "Cannot find module './export.js' imported from /work/src/export.test.ts", tests: [] }]);
    expect(await checkRed('npx vitest run', reporting(['src/export.test.ts'], 1, '', report))).toMatchObject({ verified: true, cause: 'missing_module' });
    const present = reporting(['src/export.test.ts'], 1, '', report, { base: { 'src/export.ts': '' } });
    expect(await checkRed('npx vitest run', present)).toMatchObject({ verified: false, cause: 'module_at_base' });
  });

  it('reads an undefined function of the vitest 5 form, and a runtime error, per failing test', async () => {
    const head = { 'src/export.test.ts': "import { exportCsv } from './export';\n" };
    const notAFunction = jsonReport([{ name: 'src/export.test.ts', tests: [{ fullName: 'exports', status: 'failed', failureMessages: ['TypeError: __vite_ssr_import_1__.exportCsv is not a function\n    at x'] }] }]);
    const d = reporting(['src/export.test.ts'], 1, '', notAFunction, { base: { 'src/export.ts': 'export const other = 1;\n' }, head });
    expect(await checkRed('npx vitest run', d)).toMatchObject({ verified: true, cause: 'missing_export' });
    const runtime = jsonReport([{ name: 'src/export.test.ts', tests: [{ fullName: 'exports', status: 'failed', failureMessages: ["TypeError: Cannot read properties of undefined (reading 'rows')"] }] }]);
    expect(await checkRed('npx vitest run', reporting(['src/export.test.ts'], 1, '', runtime))).toMatchObject({ verified: false, cause: 'error' });
  });

  it('reads no test from the report', async () => {
    const report = jsonReport([{ name: 'src/export.test.ts', tests: [] }]);
    expect(await checkRed('npx vitest run', reporting(['src/export.test.ts'], 1, 'AssertionError somewhere in a log', report))).toMatchObject({ verified: false, cause: 'no_tests' });
  });

  it('reads a jest assertion from its colored failure message', async () => {
    const failure = '\u001b[2mexpect(\u001b[22m\u001b[31mreceived\u001b[39m\u001b[2m).\u001b[22mtoBe\u001b[2m(\u001b[22m\u001b[32mexpected\u001b[39m\u001b[2m)\u001b[22m';
    const report = jsonReport([{ name: 'src/export.test.ts', tests: [{ fullName: 'exports', status: 'failed', failureMessages: [`Error: ${failure}`] }] }]);
    expect(await checkRed('npx jest', reporting(['src/export.test.ts'], 1, '', report))).toMatchObject({ verified: true, cause: 'assertion' });
  });

  it('reads the JUnit report of pytest: an assertion, a collection error, a test named after a failure that passes', async () => {
    const junit = (cases: string) => `<?xml version="1.0" encoding="utf-8"?><testsuites><testsuite name="pytest">${cases}</testsuite></testsuites>`;
    const assertion = junit(
      '<testcase classname="tests.test_export" name="test_fails_on_AssertionError" time="0.01"/>' +
        '<testcase classname="tests.test_export" name="test_header" time="0.01"><failure message="AssertionError: assert &apos;&apos; == &apos;id,score&apos;">def test_header():\n&gt;       assert export_csv([]) == "id,score"\nE       AssertionError</failure></testcase>',
    );
    expect(await checkRed('pytest', reporting(['tests/test_export.py'], 1, 'ERROR collecting', assertion))).toMatchObject({ verified: true, cause: 'assertion' });
    const collection = junit('<testcase classname="" name="tests.test_export" time="0.00"><error message="collection failure">ImportError while importing test module.\nE   ModuleNotFoundError: No module named &apos;app.export&apos;</error></testcase>');
    const repo = { base: { 'app/__init__.py': '' } };
    expect(await checkRed('pytest', reporting(['tests/test_export.py'], 2, '', collection, repo))).toMatchObject({ verified: true, cause: 'missing_module' });
    const passing = junit('<testcase classname="tests.test_export" name="test_fails_with_SyntaxError" time="0.01"/>');
    expect(await checkRed('pytest', reporting(['tests/test_export.py'], 1, 'SyntaxError', passing))).toMatchObject({ verified: false, cause: 'passing' });
  });

  it('reads the report between its markers when the runner writes to stderr after it (jest)', async () => {
    const report = jsonReport([{ name: 'src/export.test.ts', tests: [{ fullName: 'exports', status: 'failed', failureMessages: [ASSERTION_FAILURE] }] }]);
    const d = reporting(['src/export.test.ts'], 1, '', report, {}, ' FAIL  src/export.test.ts\n  ● exports\n    SyntaxError in a log line\n');
    expect(await checkRed('npx jest', d)).toMatchObject({ verified: true, cause: 'assertion', detail: expect.stringContaining('FAIL  src/export.test.ts') });
  });

  it('a method of an object that is not a function (a broken mock) is no missing symbol', async () => {
    const report = jsonReport([
      {
        name: 'src/export.test.ts',
        tests: [
          { fullName: 'exports', status: 'failed', failureMessages: [ASSERTION_FAILURE] },
          { fullName: 'replies', status: 'failed', failureMessages: ['TypeError: res.json is not a function'] },
        ],
      },
    ]);
    expect(await checkRed('npx vitest run', reporting(['src/export.test.ts'], 1, '', report))).toMatchObject({ verified: true, cause: 'assertion' });
  });

  it('falls back on the text output when the runner wrote no report', async () => {
    expect(await checkRed('npx vitest run', reporting(['src/export.test.ts'], 1, VITEST_SYNTAX, undefined))).toMatchObject({ verified: false, cause: 'compile' });
    expect(await checkRed('npx vitest run', reporting(['src/export.test.ts'], 1, VITEST_ASSERTION, 'not json'))).toMatchObject({ verified: true, cause: 'assertion' });
  });
});

describe('checkRed reads symbols on the AST (ORC-342)', () => {
  it('a symbol only named in a comment or a string at baseSha is missing', async () => {
    const base = { 'src/export.ts': "// exportCsv comes with the ticket\nexport const other = 'exportCsv';\n" };
    expect(await checkRed('npx jest', deps(['src/export.test.ts'], 1, TS_JEST_NO_EXPORT, { base }))).toMatchObject({ verified: true, cause: 'missing_export' });
  });

  it('a symbol exported under another form exists: a renamed export, an export list, a re-export', async () => {
    for (const source of ['const csv = () => "";\nexport { csv as exportCsv };\n', 'function exportCsv() {}\nexport { exportCsv };\n', 'export default class {}\nexport type { Row as exportCsv } from "./row";\n']) {
      const base = { 'src/export.ts': source };
      expect(await checkRed('npx jest', deps(['src/export.test.ts'], 1, TS_JEST_NO_EXPORT, { base })), source).toMatchObject({ verified: false, cause: 'compile' });
    }
  });

  it('a CommonJS module exports by assignment; one whose exports cannot be read counts any mention', async () => {
    for (const source of ['module.exports = { exportCsv: () => "" };\n', 'exports.exportCsv = () => "";\n', 'module.exports = build({ exportCsv });\n']) {
      const base = { 'src/export.js': source };
      expect(await checkRed('npx jest', deps(['src/export.test.ts'], 1, TS_JEST_NO_EXPORT, { base })), source).toMatchObject({ verified: false, cause: 'compile' });
    }
    const without = { base: { 'src/export.js': 'module.exports = { other: 1 };\n' } };
    expect(await checkRed('npx jest', deps(['src/export.test.ts'], 1, TS_JEST_NO_EXPORT, without))).toMatchObject({ verified: true, cause: 'missing_export' });
  });

  it('a symbol declared but not exported at baseSha is a missing export', async () => {
    const base = { 'src/export.ts': 'function exportCsv() {}\nexport const other = exportCsv;\n' };
    expect(await checkRed('npx jest', deps(['src/export.test.ts'], 1, TS_JEST_NO_EXPORT, { base }))).toMatchObject({ verified: true, cause: 'missing_export' });
  });

  it('finds the import of an undefined function on the AST: a commented import is not one, a multi-line one is', async () => {
    const head = { 'src/export.test.ts': "// import { exportCsv } from './old';\nimport {\n  type Row,\n  exportCsv,\n} from './export';\n" };
    const d = deps(['src/export.test.ts'], 1, VITEST_NOT_A_FUNCTION, { base: { 'src/export.ts': 'export const other = 1;\n' }, head });
    expect(await checkRed('npx vitest run', d)).toMatchObject({ verified: true, cause: 'missing_export' });
    const withIt = deps(['src/export.test.ts'], 1, VITEST_NOT_A_FUNCTION, { base: { 'src/export.ts': 'export function exportCsv() {}\n' }, head });
    expect(await checkRed('npx vitest run', withIt)).toMatchObject({ verified: false, cause: 'compile' });
  });
});

describe('checkRed reruns the property tests of the step under the factory settings (ORC-500)', () => {
  const PROPERTY = 'src/orc-12.property-1.test.ts';
  const ORIGINAL = "import fc from 'fast-check';\nimport { test } from 'vitest';\ntest('p', () => fc.assert(fc.property(fc.integer(), (n) => f(n) > 0)));";
  const properties = { ticketId: 'ORC-12', count: 1, atHead: [] };
  /** A step that committed a red property test; the factory's rerun of it writes `rerun` as its report. */
  function stepWithProperty(rerun: string) {
    const files: Record<string, string> = { [PROPERTY]: ORIGINAL };
    const writes: { path: string; content: string }[] = [];
    const d = reporting([PROPERTY], 1, VITEST_ASSERTION, jsonReport([{ name: PROPERTY, tests: [{ fullName: 'p', status: 'failed', failureMessages: [ASSERTION_FAILURE] }] }]));
    const run = d.run;
    const dep: RedDeps & { commands: string[]; files: NonNullable<RedDeps['files']> } = {
      ...d,
      properties,
      files: {
        read: async (p) => files[p] ?? '',
        write: async (p, content) => {
          writes.push({ path: p, content });
          files[p] = content;
        },
      },
      run: async (command) => {
        if (!command.includes('--testTimeout=')) return run(command);
        d.commands.push(command);
        const id = /'@@factory-report-([\w-]+)@@'/.exec(command)![1];
        return { exitCode: 1, output: `out\n@@factory-report-${id}@@\n${rerun}\n@@factory-report-end-${id}@@\n` };
      },
    };
    return { d: dep, files, writes };
  }

  it('a property test that runs past the bound at the factory runs is no red: the detail says it is a timeout, caught before the freeze', async () => {
    const { d, files, writes } = stepWithProperty(jsonReport([{ name: PROPERTY, tests: [{ fullName: 'p', status: 'failed', failureMessages: ['Error: Test timed out in 120000ms.'] }] }]));
    const red = await checkRed('npx vitest run', d);
    expect(red).toMatchObject({ verified: false, cause: 'error' });
    expect(red.detail).toMatch(/ran out of time[^\n]*timeout[^\n]*p \(120 s\)/);
    expect(red.detail).toContain('1000 runs');
    expect(d.commands[1]).toContain("--passWithNoTests --testTimeout=120000 'src/orc-12.property-1.test.ts'");
    // Rewritten for the rerun, then put back as the step left it: the freeze reads the step's own file.
    expect(writes[0]!.content).toContain('numRuns: 1000');
    expect(files[PROPERTY]).toBe(ORIGINAL);
  });

  it('a rerun with no report of its tests is no red: a property stuck in a loop, a run past the cap, a command its flags break (ORC-500)', async () => {
    const { d, files } = stepWithProperty('');
    const run = d.run;
    const stuck = { ...d, run: async (command: string) => (command.includes('--testTimeout=') ? (d.commands.push(command), { exitCode: null, output: 'killed at the cap' }) : run(command)) };
    const red = await checkRed('npx vitest run', stuck);
    expect(red).toMatchObject({ verified: false, cause: 'error' });
    expect(red.detail).toMatch(/no report of their tests[^\n]*\(exit none: stopped\)\n[\s\S]*killed at the cap/);
    expect(files[PROPERTY]).toBe(ORIGINAL);
  });

  it('a property test that fails fast at the factory runs keeps its red: failing is what a red test does', async () => {
    const { d, files } = stepWithProperty(jsonReport([{ name: PROPERTY, tests: [{ fullName: 'p', status: 'failed', failureMessages: [ASSERTION_FAILURE] }] }]));
    expect(await checkRed('npx vitest run', d)).toMatchObject({ verified: true, cause: 'assertion' });
    expect(d.commands).toHaveLength(2);
    expect(files[PROPERTY]).toBe(ORIGINAL);
  });

  it('puts back every file it rewrote even when one write fails, and says which (ORC-500)', async () => {
    const OTHER = 'src/orc-12.property-2.test.ts';
    const { d, files } = stepWithProperty(jsonReport([{ name: PROPERTY, tests: [{ fullName: 'p', status: 'failed', failureMessages: [ASSERTION_FAILURE] }] }]));
    files[OTHER] = ORIGINAL;
    const two = { ...d, changed: [PROPERTY, OTHER].map((path) => ({ path, deleted: false })), properties: { ...properties, count: 2 } };
    let refused = false;
    two.files = {
      read: d.files.read,
      write: async (p, content) => {
        // The first restore of PROPERTY fails: OTHER is put back all the same.
        if (p === PROPERTY && content === ORIGINAL && !refused) {
          refused = true;
          throw new Error('disk full');
        }
        files[p] = content;
      },
    };
    await expect(checkRed('npx vitest run', two)).rejects.toThrow(/src\/orc-12\.property-1\.test\.ts.*disk full/);
    expect(files[OTHER]).toBe(ORIGINAL);
  });

  it('keeps a Python red whose run never wrote the list of settled files: only the timeouts count (ORC-500)', async () => {
    const PY = 'tests/test_orc_12_property_1.py';
    const junit = `<testsuite><testcase classname="tests.test_orc_12_property_1" name="test_p" file="${PY}"><failure message="AssertionError: assert 1 == 2"/></testcase></testsuite>`;
    const d = reporting([PY], 1, 'E   AssertionError', junit);
    const red = await checkRed('pytest', { ...d, properties, files: { read: async () => { throw new Error('no such file'); }, write: async () => {} } });
    expect(red).toMatchObject({ verified: true, cause: 'assertion' });
    expect(d.commands).toHaveLength(2);
  });

  it('reruns nothing for a red on a missing module: a test that does not load cannot run out of time (ORC-500)', async () => {
    const { d } = stepWithProperty('');
    const output = VITEST_MISSING.replaceAll('src/export.test.ts', PROPERTY);
    const missing = { ...d, run: async (command: string) => (d.commands.push(command), { exitCode: 1, output }) };
    expect(await checkRed('npx vitest run', missing)).toMatchObject({ verified: true, cause: 'missing_module' });
    expect(d.commands).toHaveLength(1);
  });

  it('reruns nothing when the red is refused already, or when the step committed no property test', async () => {
    const refused = stepWithProperty('');
    const compile = { ...refused.d, run: async (command: string) => (refused.d.commands.push(command), { exitCode: 1, output: VITEST_SYNTAX }) };
    expect(await checkRed('npx vitest run', compile)).toMatchObject({ verified: false, cause: 'compile' });
    expect(refused.d.commands).toHaveLength(1);
    const plain = { ...reporting(['src/export.test.ts'], 1, VITEST_ASSERTION, undefined), properties: { ...properties, atHead: [PROPERTY] }, files: refused.d.files };
    expect(await checkRed('npx vitest run', plain)).toMatchObject({ verified: true });
    expect(plain.commands).toHaveLength(1);
  });
});

// ORC-502: each criterion of the approved spec has its named test, in the step's diff, and red.
describe('checkRed checks the criteria → tests mapping of the step (ORC-502)', () => {
  const SOURCE = "it('writes a header', () => {});\nit('writes one line per audit', () => {});\n";
  const head = { 'src/export.test.ts': SOURCE };
  const test = (name: string, file = 'src/export.test.ts') => ({ file, name });
  const failing = (names: string[], passing: string[] = []) =>
    jsonReport([
      {
        name: 'src/export.test.ts',
        tests: [...names.map((n) => ({ fullName: n, status: 'failed' as const, failureMessages: [ASSERTION_FAILURE] })), ...passing.map((n) => ({ fullName: n, status: 'passed' as const }))],
      },
    ]);
  const withCriteria = (d: RedDeps & { commands: string[] }, count: number, tests: { criterion: number; tests: { file: string; name: string }[] }[]) => ({ ...d, criteria: { count, tests } });

  it('a criterion with no test in the mapping fails the step, naming it, without running anything', async () => {
    const d = withCriteria(reporting(['src/export.test.ts'], 1, '', failing(['writes a header']), { head }), 2, [{ criterion: 1, tests: [test('writes a header')] }]);
    const red = await checkRed('npx vitest run', d);
    expect(red).toMatchObject({ verified: false, cause: 'criteria' });
    expect(red.detail).toContain('Criterion 2');
    expect(red.detail).not.toContain('Criterion 1');
    expect(d.commands).toEqual([]);
  });

  it('a mapping that names a test absent from the diff fails the same: a file the step did not commit, a name its file does not hold', async () => {
    const other = withCriteria(reporting(['src/export.test.ts'], 1, '', failing(['writes a header']), { head }), 1, [{ criterion: 1, tests: [test('writes a header', 'src/other.test.ts')] }]);
    const byFile = await checkRed('npx vitest run', other);
    expect(byFile).toMatchObject({ verified: false, cause: 'criteria' });
    expect(byFile.detail).toContain('Criterion 1');
    expect(byFile.detail).toContain('src/other.test.ts');
    const unnamed = withCriteria(reporting(['src/export.test.ts'], 1, '', failing(['writes a header']), { head }), 1, [{ criterion: 1, tests: [test('rejects an empty list')] }]);
    const byName = await checkRed('npx vitest run', unnamed);
    expect(byName).toMatchObject({ verified: false, cause: 'criteria' });
    expect(byName.detail).toContain('rejects an empty list');
    expect([...other.commands, ...unnamed.commands]).toEqual([]);
  });

  it('a mapped test that does not fail fails the step, naming its criterion, though another test is red', async () => {
    const d = withCriteria(reporting(['src/export.test.ts'], 1, '', failing(['writes a header'], ['writes one line per audit']), { head }), 2, [
      { criterion: 1, tests: [test('writes a header')] },
      { criterion: 2, tests: [test('writes one line per audit')] },
    ]);
    const red = await checkRed('npx vitest run', d);
    expect(red).toMatchObject({ verified: false, cause: 'criteria' });
    expect(red.detail).toContain('Criterion 2');
    expect(red.detail).toContain('writes one line per audit');
  });

  it('every criterion mapped to a red test of the diff: the red passes as before', async () => {
    const mapping = [
      { criterion: 1, tests: [test('writes a header')] },
      { criterion: 2, tests: [test('writes one line per audit')] },
    ];
    // vitest names a test by its describe blocks and its title.
    const report = jsonReport([
      {
        name: 'src/export.test.ts',
        tests: [
          { fullName: 'exportCsv writes a header', title: 'writes a header', status: 'failed', failureMessages: [ASSERTION_FAILURE] },
          { fullName: 'exportCsv writes one line per audit', title: 'writes one line per audit', status: 'failed', failureMessages: [ASSERTION_FAILURE] },
        ],
      },
    ]);
    expect(await checkRed('npx vitest run', withCriteria(reporting(['src/export.test.ts'], 1, '', report, { head }), 2, mapping))).toMatchObject({ verified: true, cause: 'assertion' });
  });

  it('a test whose file did not load is red: a module the ticket creates', async () => {
    const report = jsonReport([{ name: 'src/export.test.ts', message: "Cannot find module './export.js' imported from /work/src/export.test.ts", tests: [] }]);
    const d = withCriteria(reporting(['src/export.test.ts'], 1, '', report, { head }), 1, [{ criterion: 1, tests: [test('writes a header')] }]);
    expect(await checkRed('npx vitest run', d)).toMatchObject({ verified: true, cause: 'missing_module' });
  });

  it('reads a pytest test by its name in the JUnit report, parameters included', async () => {
    const py = { 'tests/test_export.py': 'def test_header():\n    assert 0\n\ndef test_lines(n):\n    assert 0\n' };
    const junit = `<testsuites><testsuite name="pytest"><testcase classname="tests.test_export" file="tests/test_export.py" name="test_header"><failure message="AssertionError">E       AssertionError</failure></testcase><testcase classname="tests.test_export" file="tests/test_export.py" name="test_lines[2]"/></testsuite></testsuites>`;
    const mapping = [
      { criterion: 1, tests: [test('test_header', 'tests/test_export.py')] },
      { criterion: 2, tests: [test('test_lines', 'tests/test_export.py')] },
    ];
    const red = await checkRed('pytest', withCriteria(reporting(['tests/test_export.py'], 1, '', junit, { head: py }), 2, mapping));
    expect(red).toMatchObject({ verified: false, cause: 'criteria' });
    expect(red.detail).toContain('test_lines');
  });

  it('an unverified red keeps its own cause: the mapping is judged on a red that holds', async () => {
    const report = jsonReport([{ name: 'src/export.test.ts', tests: [{ fullName: 'writes a header', status: 'passed' }] }]);
    const d = withCriteria(reporting(['src/export.test.ts'], 0, '', report, { head }), 1, [{ criterion: 1, tests: [test('writes a header')] }]);
    expect(await checkRed('npx vitest run', d)).toMatchObject({ verified: false, cause: 'passing' });
  });
});

// ORC-546: a non-regression criterion says nothing changes: its test passes before the code, the others still fail.
describe('checkRed on the non-regression criteria of the spec (ORC-546)', () => {
  const head = { 'src/export.test.ts': "it('writes a header', () => {});\nit('keeps the old columns', () => {});\n", 'src/kept.test.ts': "it('keeps the old columns', () => {});\n" };
  const test = (name: string, file = 'src/export.test.ts') => ({ file, name });
  const run = (tests: Record<string, 'passed' | 'failed' | 'pending'>) =>
    jsonReport([{ name: 'src/export.test.ts', tests: Object.entries(tests).map(([fullName, status]) => ({ fullName, status: status as 'passed', failureMessages: status === 'failed' ? [ASSERTION_FAILURE] : [] })) }]);
  const mapping = [
    { criterion: 1, tests: [test('writes a header')] },
    { criterion: 2, tests: [test('keeps the old columns')] },
  ];
  const red = (report: string, exit: number, nonRegression: number[], count = 2) =>
    checkRed('npx vitest run', { ...reporting(['src/export.test.ts'], exit, '', report, { head }), criteria: { count, tests: mapping.slice(0, count), nonRegression } });

  it('a marked criterion whose test passes, the others red: the red is verified', async () => {
    expect(await red(run({ 'writes a header': 'failed', 'keeps the old columns': 'passed' }), 1, [2])).toMatchObject({ verified: true, cause: 'assertion' });
  });

  it('a marked criterion whose test fails, or did not run, fails the step, naming it and why', async () => {
    const failed = await red(run({ 'writes a header': 'failed', 'keeps the old columns': 'failed' }), 1, [2]);
    expect(failed).toMatchObject({ verified: false, cause: 'criteria' });
    expect(failed.detail).toContain('Criterion 2 (non-regression): tests that do not pass: `keeps the old columns (src/export.test.ts)`.');
    const skipped = await red(run({ 'writes a header': 'failed', 'keeps the old columns': 'pending' }), 1, [2]);
    expect(skipped).toMatchObject({ verified: false, cause: 'criteria' });
    expect(skipped.detail).toContain('Criterion 2 (non-regression)');
  });

  it('a criterion not marked still needs a red test', async () => {
    const green = await red(run({ 'writes a header': 'passed', 'keeps the old columns': 'failed' }), 1, [2]);
    expect(green).toMatchObject({ verified: false, cause: 'criteria' });
    expect(green.detail).toContain('Criterion 1: tests that do not fail');
  });

  it('every criterion marked: the tests all pass, and the red is verified', async () => {
    expect(await red(run({ 'writes a header': 'passed' }), 0, [1], 1)).toMatchObject({ verified: true, cause: 'non_regression' });
    expect(await red(run({ 'writes a header': 'failed' }), 1, [1], 1)).toMatchObject({ verified: false, cause: 'criteria' });
  });

  it('a runner with no report per test cannot show a marked test ran: refused, though the run is green', async () => {
    const d = { ...reporting(['src/export.test.ts'], 0, '1 skipped', undefined, { head }), criteria: { count: 1, tests: mapping.slice(1).map((m) => ({ ...m, criterion: 1 })), nonRegression: [1] } };
    const result = await checkRed('make test', d);
    expect(result).toMatchObject({ verified: false, cause: 'criteria' });
    expect(result.detail).toContain('Criterion 1 (non-regression): the runner gave no report per test');
    expect(d.commands).toHaveLength(1);
  });

  it('every criterion marked: a test that fails without an assertion still names its criterion', async () => {
    const threw = jsonReport([{ name: 'src/export.test.ts', tests: [{ fullName: 'writes a header', status: 'failed', failureMessages: ['TypeError: rows is undefined'] }] }]);
    const result = await red(threw, 1, [1], 1);
    expect(result).toMatchObject({ verified: false, cause: 'criteria' });
    expect(result.detail).toContain('Criterion 1 (non-regression)');
  });

  it('every criterion marked: a run that fails though its tests pass is not verified, and says so', async () => {
    const result = await red(run({ 'writes a header': 'passed' }), 1, [1], 1);
    expect(result).toMatchObject({ verified: false, cause: 'passing' });
    expect(result.detail).toContain('Every named test passed, but the command exited 1');
  });

  it('every criterion marked: a test outside the mapping that fails refuses the red', async () => {
    const result = await red(run({ 'writes a header': 'passed', 'writes a footer': 'failed' }), 1, [1], 1);
    expect(result).toMatchObject({ verified: false, cause: 'passing' });
  });

  it('every criterion marked: a run the runner was stopped on is an error, not the runner lacking a report', async () => {
    const d = { ...reporting(['src/export.test.ts'], null, 'timed out', undefined, { head }), criteria: { count: 1, tests: mapping.slice(0, 1), nonRegression: [1] } };
    expect(await checkRed('npx vitest run', d)).toMatchObject({ verified: false, cause: 'error' });
  });

  it('a marked test with a skipped namesake was not seen passing', async () => {
    const report = jsonReport([{ name: 'src/export.test.ts', tests: [
      { fullName: 'writes a header', status: 'failed', failureMessages: [ASSERTION_FAILURE] },
      { fullName: 'keeps the old columns', status: 'passed' },
      { fullName: 'keeps the old columns', status: 'pending' },
    ] }]);
    const result = await red(report, 1, [2]);
    expect(result).toMatchObject({ verified: false, cause: 'criteria' });
    expect(result.detail).toContain('Criterion 2 (non-regression)');
  });

  it('a marked pytest test with a skipped parameter set was not seen passing', async () => {
    const xml = '<testsuite><testcase classname="test_export" name="test_kept[a]" file="test_export.py"/><testcase classname="test_export" name="test_kept[b]" file="test_export.py"><skipped message="no db"/></testcase></testsuite>';
    const d = { ...reporting(['test_export.py'], 0, '', xml, { head: { 'test_export.py': 'def test_kept(x):\n    pass\n' } }), criteria: { count: 1, tests: [{ criterion: 1, tests: [test('test_kept', 'test_export.py')] }], nonRegression: [1] } };
    expect(await checkRed('pytest', d)).toMatchObject({ verified: false, cause: 'criteria' });
  });

  it.each(["it.fails('keeps the old columns', () => {});", "it('keeps the old columns', { fails: true }, () => {});", "test.failing('keeps the old columns', () => {});", "it.skipIf(false).fails('another', () => {});\nit('keeps the old columns', () => {});", "myTest.fails('keeps the old columns', () => {});\nit('keeps the old columns', () => {});", "describe('d', { fails: true }, () => { it('keeps the old columns', () => {}); });", "it('keeps the old columns', { retry: { count: 2 }, fails: true }, () => {});", "it('keeps the old columns', () => {}, { fails: true });", "@pytest.mark.xfail\ndef test_x(): pass\nit('keeps the old columns', () => {});"])('a marked test in a file that expects a failure checks no criterion: %s', async (declaration) => {
    const inverted = { 'src/export.test.ts': `it('writes a header', () => {});\n${declaration}\n` };
    const d = { ...reporting(['src/export.test.ts'], 1, '', run({ 'writes a header': 'failed', 'keeps the old columns': 'passed' }), { head: inverted }), criteria: { count: 2, tests: mapping, nonRegression: [2] } };
    const result = await checkRed('npx vitest run', d);
    expect(result).toMatchObject({ verified: false, cause: 'criteria' });
    expect(result.detail).toContain('expected to fail');
  });
});

describe('the criteria mapping read against the report as runners write it (ORC-502)', () => {
  const head = { 'src/export.test.ts': "describe('exportCsv', () => {\n  it('writes a header', () => {});\n});\n" };
  const criteria = (tests: { file: string; name: string }[]) => ({ count: 1, tests: [{ criterion: 1, tests }] });
  const report = (name: string, fullName: string, title: string) =>
    JSON.stringify({ testResults: [{ name, message: '', assertionResults: [{ fullName, title, ancestorTitles: ['exportCsv'], status: 'failed', failureMessages: [ASSERTION_FAILURE] }] }] });

  it('a test the agent names by an absolute path is matched to the report on the file of the diff', async () => {
    const d = { ...reporting(['src/export.test.ts'], 1, '', report('/work/src/export.test.ts', 'exportCsv writes a header', 'writes a header'), { head }), criteria: criteria([{ file: '/home/me/wt/src/export.test.ts', name: 'writes a header' }]) };
    expect(await checkRed('npx vitest run', d)).toMatchObject({ verified: true, cause: 'assertion' });
  });

  it('a fragment of a name is no test: neither in the file nor in the report', async () => {
    const d = { ...reporting(['src/export.test.ts'], 1, '', report('/work/src/export.test.ts', 'exportCsv writes a header', 'writes a header'), { head }), criteria: criteria([{ file: 'src/export.test.ts', name: 'header' }]) };
    expect(await checkRed('npx vitest run', d)).toMatchObject({ verified: false, cause: 'criteria' });
    // Its full name, describe blocks included, is one.
    const full = { ...reporting(['src/export.test.ts'], 1, '', report('/work/src/export.test.ts', 'exportCsv writes a header', 'writes a header'), { head: { 'src/export.test.ts': "it('exportCsv writes a header', () => {});\n" } }), criteria: criteria([{ file: 'src/export.test.ts', name: 'exportCsv writes a header' }]) };
    expect(await checkRed('npx vitest run', full)).toMatchObject({ verified: true, cause: 'assertion' });
  });

  it('a pytest module that did not load makes its tests red, its file read from the JUnit report', async () => {
    const py = { 'tests/test_export.py': 'from app.export import export_csv\n\ndef test_header():\n    assert export_csv([]) == "id"\n' };
    const junit = '<testsuites><testsuite name="pytest"><testcase classname="" name="tests.test_export" time="0.00"><error message="collection failure">E   ModuleNotFoundError: No module named &apos;app.export&apos;</error></testcase></testsuite></testsuites>';
    const d = { ...reporting(['tests/test_export.py'], 2, '', junit, { base: { 'app/__init__.py': '' }, head: py }), criteria: criteria([{ file: 'tests/test_export.py', name: 'test_header' }]) };
    expect(await checkRed('pytest', d)).toMatchObject({ verified: true, cause: 'missing_module' });
  });

  it('a string of a file that did not load is no test: an import, a describe title, a helper function', async () => {
    const source = "import { exportCsv } from './export.js';\ndescribe('exportCsv', () => {\n  it('writes a header', () => {});\n});\n";
    const unloaded = jsonReport([{ name: 'src/export.test.ts', message: "Cannot find module './export.js' imported from /work/src/export.test.ts", tests: [] }]);
    for (const name of ['./export.js', 'exportCsv']) {
      const d = { ...reporting(['src/export.test.ts'], 1, '', unloaded, { head: { 'src/export.test.ts': source } }), criteria: criteria([{ file: 'src/export.test.ts', name }]) };
      expect(await checkRed('npx vitest run', d)).toMatchObject({ verified: false, cause: 'criteria' });
    }
    const named = { ...reporting(['src/export.test.ts'], 1, '', unloaded, { head: { 'src/export.test.ts': source } }), criteria: criteria([{ file: 'src/export.test.ts', name: 'writes a header' }]) };
    expect(await checkRed('npx vitest run', named)).toMatchObject({ verified: true, cause: 'missing_module' });
    const py = { 'tests/test_export.py': 'from app.export import export_csv\n\ndef make_rows():\n    return []\n\ndef test_header():\n    assert export_csv(make_rows()) == "id"\n' };
    const junit = '<testsuites><testsuite name="pytest"><testcase classname="" name="tests.test_export" time="0.00"><error message="collection failure">E   ModuleNotFoundError: No module named &apos;app.export&apos;</error></testcase></testsuite></testsuites>';
    const helper = { ...reporting(['tests/test_export.py'], 2, '', junit, { base: { 'app/__init__.py': '' }, head: py }), criteria: criteria([{ file: 'tests/test_export.py', name: 'make_rows' }]) };
    expect(await checkRed('pytest', helper)).toMatchObject({ verified: false, cause: 'criteria' });
  });

  it('runs pytest past a module it cannot collect, so the tests of the other files run', async () => {
    const py = { 'tests/test_export.py': 'def test_header():\n    assert 0\n' };
    const junit = '<testsuites><testsuite name="pytest"><testcase classname="tests.test_export" file="tests/test_export.py" name="test_header"><failure message="AssertionError">E       AssertionError</failure></testcase></testsuite></testsuites>';
    const d = { ...reporting(['tests/test_export.py'], 1, '', junit, { head: py }), criteria: criteria([{ file: 'tests/test_export.py', name: 'test_header' }]) };
    await checkRed('pytest', d);
    expect(d.commands[0]).toContain('--continue-on-collection-errors');
  });

  it('a title two describe blocks share is red only if every test of that title fails', async () => {
    const source = "describe('csv', () => {\n  it('writes a header', () => {});\n});\ndescribe('json', () => {\n  it('writes a header', () => {});\n});\n";
    const both = JSON.stringify({ testResults: [{ name: '/work/src/export.test.ts', message: '', assertionResults: [
      { fullName: 'csv writes a header', title: 'writes a header', ancestorTitles: ['csv'], status: 'failed', failureMessages: [ASSERTION_FAILURE] },
      { fullName: 'json writes a header', title: 'writes a header', ancestorTitles: ['json'], status: 'passed' },
    ] }] });
    const shared = { ...reporting(['src/export.test.ts'], 1, '', both, { head: { 'src/export.test.ts': source } }), criteria: criteria([{ file: 'src/export.test.ts', name: 'writes a header' }]) };
    expect(await checkRed('npx vitest run', shared)).toMatchObject({ verified: false, cause: 'criteria' });
  });

  it('a passing test is not red because a hook of its file threw after it ran', async () => {
    const source = "afterAll(() => { throw new Error('teardown'); });\nit('writes a header', () => {});\nit('writes a footer', () => {});\n";
    const report = JSON.stringify({ testResults: [{ name: '/work/src/export.test.ts', message: 'Error: teardown', assertionResults: [
      { fullName: 'writes a header', title: 'writes a header', ancestorTitles: [], status: 'passed' },
      { fullName: 'writes a footer', title: 'writes a footer', ancestorTitles: [], status: 'passed' },
    ] }, { name: '/work/src/other.test.ts', message: '', assertionResults: [
      { fullName: 'reads a row', title: 'reads a row', ancestorTitles: [], status: 'failed', failureMessages: [ASSERTION_FAILURE] },
    ] }] });
    const head = { 'src/export.test.ts': source, 'src/other.test.ts': "it('reads a row', () => {});\n" };
    const d = { ...reporting(['src/export.test.ts', 'src/other.test.ts'], 1, '', report, { head }), criteria: criteria([{ file: 'src/export.test.ts', name: 'writes a header' }]) };
    const red = await checkRed('npx vitest run', d);
    expect(red).toMatchObject({ verified: false, cause: 'criteria' });
    expect(red.detail).toContain('writes a header');
  });

  it('a mapped file is the diff file of that path, not another one that ends like it', async () => {
    const files = ['packages/api/test/export.test.ts', 'test/export.test.ts'];
    const head = { 'packages/api/test/export.test.ts': "it('writes csv', () => {});\n", 'test/export.test.ts': "it('writes json', () => {});\n" };
    const report = jsonReport([
      { name: 'packages/api/test/export.test.ts', tests: [{ fullName: 'writes csv', status: 'failed', failureMessages: [ASSERTION_FAILURE] }] },
      { name: 'test/export.test.ts', tests: [{ fullName: 'writes json', status: 'failed', failureMessages: [ASSERTION_FAILURE] }] },
    ]);
    const d = { ...reporting(files, 1, '', report, { head }), criteria: criteria([{ file: 'test/export.test.ts', name: 'writes json' }]) };
    expect(await checkRed('npx vitest run', d)).toMatchObject({ verified: true, cause: 'assertion' });
  });
});
