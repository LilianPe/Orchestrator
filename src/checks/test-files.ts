// The one rule for "is this a test file", shared by the deterministic checks: the anti-cheat scan (ORC-158),
// the diff size outside tests (ORC-145), the `tests` step touching only tests (ORC-123) and the freeze (ORC-131).
// Paths are repository-relative; backslashes are read as slashes.

// TS/JS: `*.test.ts`, `*.spec.tsx`, `*.test-d.ts` (vitest type tests)... Python: `test_*.py`, `*_test.py`, `conftest.py`.
const TEST_NAME = [/\.(?:test|spec)(?:-d)?\.[cm]?[jt]sx?$/, /^test_[^/]*\.py$/, /_test\.py$/, /^conftest\.py$/];

// Anything under one of these directories is test code (helpers, fixtures, contracts included).
const TEST_DIR = new Set(['test', 'tests', '__tests__']);

// The test runner's own configuration and global setup: not a test, but read only by the test run. Variants
// (`vitest.config.e2e.ts`) included. `vite.config.*` is not: it also builds the app, where a `define` reading the test
// environment would change what ships.
const HARNESS_NAME = [/^(?:vitest|jest)\.(?:config|setup|workspace)(?:\.[\w-]+)?\.(?:[cm]?[jt]s|json)$/, /^setupTests\.[cm]?[jt]sx?$/, /^\.?pytest\.(?:ini|toml)$/];

/** Repository-relative path with slashes and no leading `./`, as git prints it. */
export function normalizePath(path: string): string {
  return path.replace(/\\/g, '/').replace(/^\.\//, '');
}

/** Whether a path a tool printed (absolute, or under a sub-root) names the repository file `file`, or the reverse. */
export function samePath(printed: string, file: string): boolean {
  const p = normalizePath(printed);
  return p === file || p.endsWith(`/${file}`) || file.endsWith(`/${p}`);
}

/**
 * The file of `files` a printed path names: the same path; else the longest file it ends with (a runner's absolute path, the
 * sandbox's `/work/…`); else the one file that ends with it, none when several do.
 */
export function fileIn(printed: string, files: readonly string[]): string | undefined {
  const p = normalizePath(printed);
  if (files.includes(p)) return p;
  const under = files.filter((f) => p.endsWith(`/${f}`)).sort((a, b) => b.length - a.length);
  if (under.length) return under[0];
  const within = files.filter((f) => f.endsWith(`/${p}`));
  return within.length === 1 ? within[0] : undefined;
}

/** The last segment of a repository path. */
export const fileName = (path: string): string => normalizePath(path).split('/').at(-1) ?? '';

function parts(path: string): string[] {
  return normalizePath(path).split('/').filter(Boolean);
}

export function isTestFile(path: string): boolean {
  const segments = parts(path);
  const name = segments.at(-1) ?? '';
  return TEST_NAME.some((re) => re.test(name)) || segments.slice(0, -1).some((s) => TEST_DIR.has(s));
}

/** A file the test runner runs, by its name: not a helper, a fixture or `conftest.py` under a test directory (ORC-123). */
export function isTestSpec(path: string): boolean {
  const name = parts(path).at(-1) ?? '';
  return name !== 'conftest.py' && TEST_NAME.some((re) => re.test(name));
}

export function isTestHarnessFile(path: string): boolean {
  const name = parts(path).at(-1) ?? '';
  return HARNESS_NAME.some((re) => re.test(name));
}
