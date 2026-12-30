import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { parse } from 'yaml';
import { z } from 'zod';
import { SECRET_NAME } from '../adapters/runner/transcript.js';
import type { NetworkLevel } from '../adapters/sandbox/types.js';
import { isPackageName, type AllowList } from '../checks/deps.js';
import { MaxDiffConfigError, repoMaxDiff, type MaxDiff } from '../checks/diff-size.js';
import { FORBIDDEN_PATHS, repoPatternError } from '../checks/forbidden-paths.js';
import { factoryDefault } from '../presets/factory-default.js';
import { perStepToolViolations } from '../presets/tools.js';
import { branchNamingErrors, DEFAULT_BRANCH_NAMING, prTitleErrors, type BranchNaming, type PrTitleNaming } from '../core/naming.js';

/**
 * `.factory/config.yml` (ORC-209): what a repository declares to the factory, optional. It can add controls or
 * forbidden paths, never take one from the socle: `max_diff` only tightens, `network.level: full` is refused, a
 * negated path is refused, and an unknown key (a `checks.disable`, say) is refused rather than ignored.
 */
export interface RepoConfig {
  extends: typeof PRESET;
  setup?: string;
  commands: Record<string, string>;
  /** What starts the application on `PORT` for the visual proof (ORC-397): absent, a required proof is unavailable. */
  preview?: string;
  /** Names of the variables the runner gets, setup and agent (ORC-211): the values are the server's (`factory.yml`), never here. */
  env: string[];
  /** Names of the secrets the `setup` alone gets, sealed before the agent starts (ORC-211). */
  setupSecrets: string[];
  services: string[];
  sensitivePaths: string[];
  /**
   * The `sensitive_paths` entries that name no path of the repository (ORC-338), left out of `sensitivePaths`: reported by
   * `factory validate` and the daemon's log, and an untrusted branch is refused on them. Absent when there is none.
   */
  sensitivePathWarnings?: string[];
  /** Paths the agent never writes: the socle's, which no configuration removes. */
  forbiddenPaths: string[];
  /** The bounds the repository's `max_diff` sets, and only those: `verify` resolves them on the base, or on none under factory.yml's `max_diff: off` (ORC-381). */
  maxDiff: Partial<MaxDiff>;
  network: { level: RepoNetworkLevel; allow: string[] };
  budgets?: { perTicketTokens?: number };
  featureFlags?: { provider: string };
  visualPaths: string[];
  /** The packages a branch may add (`factory/dependances`, ORC-371): exact names per ecosystem, none allowed where there is no list. */
  dependencies: { allow: AllowList };
  /**
   * The built-in tools of each agent step (ORC-383): they only restrict what `factory.yml` or the preset gives the step (`narrowTools`
   * at the launch); a tool the step may never have is refused here. Absent: the step keeps its tools.
   */
  tools?: { perStep: Record<string, readonly string[]> };
  /** How the factory names the ticket's branch (ORC-283): the team's convention, `{type}/{id}-{slug}`, unless the repository sets its own. */
  branches: BranchNaming;
  /** How the factory titles its PRs (ORC-511). Absent: the ticket's identifier and title. */
  prTitle?: PrTitleNaming;
  /** The language the agent writes its texts in (ORC-512), by its English name, as the run is told it. Absent: English. */
  agentLanguage?: string;
}

/** The repository picks its level; `full` is reserved to `setup`, never for the agent. */
export type RepoNetworkLevel = 'none' | 'limited' | 'custom';

/**
 * The repository's level as the preset's steps are checked against (`compilePreset({ repoNetwork })`): `custom`
 * is `limited` with the repository's own hosts, so its ceiling is `limited`.
 */
export function repoNetworkCeiling(config: RepoConfig): NetworkLevel {
  return config.network.level === 'none' ? 'none' : 'limited';
}

/** The ticket's token cap (ORC-340, ORC-216): factory.yml's, lowered by the repository's, never raised. Undefined without either. */
export function ticketTokenCap(factoryCap: number | undefined, config: RepoConfig): number | undefined {
  const caps = [factoryCap, config.budgets?.perTicketTokens].filter((c) => c !== undefined);
  return caps.length ? Math.min(...caps) : undefined;
}

/** A host name: no wildcard, no range, no path (a `*` or a `0.0.0.0/0` would be `full` in disguise). */
const HOST = /^(?=.{1,253}$)[a-z0-9](?:[a-z0-9-]*[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]*[a-z0-9])?)+$/i;

/** The one name the factory reads, at the repository's root: a file in a directory, neither a link. */
export const REPO_CONFIG_DIR = '.factory';
export const REPO_CONFIG_PATH = `${REPO_CONFIG_DIR}/config.yml`;

/** The workflow files an older factory read in a repository (ORC-388): ignored now, named by their presence and never read. */
export const IGNORED_WORKFLOW_FILES = [`${REPO_CONFIG_DIR}/workflow.yml`, '.relais/workflow.yml']; // transition, à retirer

/** The ignored workflow files present in a repository's working copy, for `factory doctor` and `factory init`, which run in a checkout; the daemon reads its mirror (`ignoredWorkflowFilesOn`). */
export const ignoredWorkflowFiles = (dir: string): string[] => IGNORED_WORKFLOW_FILES.filter((file) => existsSync(join(dir, file)));

export const ignoredWorkflowWarning = (file: string): string =>
  `Warning: ${file} is ignored: the workflow is the ${factoryDefault.name} preset. Delete it; its setup and checks go in ${REPO_CONFIG_PATH}.`;

/** The ref `.factory/config.yml` was read on, as `originHeadOf` gives it: `set` false when `origin/HEAD` is missing and `name` assumed. */
export interface ConfigHead {
  name: string;
  set: boolean;
}

/** Where the file was read, for whoever looks at another copy of it (ORC-523). */
export const readOnDefaultBranch = ({ name, set }: ConfigHead): string =>
  `${name}, ${set ? 'the default branch' : 'assumed to be the default branch (origin/HEAD is not set: `git remote set-head origin --auto`),'} as this clone last fetched it (a local file or a branch not merged is not read)`;

/**
 * Said by `factory doctor` and `factory init` when the repository has no `commands.test` (ORC-412): the red check of the
 * tests step has nothing to run, and the ticket blocks there. `head`: where it was read; undefined when `init` looked
 * for one in the working copy, to propose the file.
 */
export function missingTestCommand(head: ConfigHead | undefined): string {
  const missing = head
    ? `there is no \`commands.test\` in ${REPO_CONFIG_PATH} on ${readOnDefaultBranch(head)}:`
    : `no command that runs the tests detected, to declare as \`commands.test\` in ${REPO_CONFIG_PATH}: without it on the default branch,`;
  return `Warning: ${missing} the red check of the tests step cannot run, and every ticket blocks there (repo_config). Declare the command that runs the tests in that file, e.g. \`commands: { test: npm test }\`.`;
}

/** `missingTestCommand` when the repository's commands have no `test`: none when they could not be read. */
export const testCommandWarnings = (commands: Readonly<Record<string, string>> | undefined, head: ConfigHead | undefined): string[] => (commands && !commands['test'] ? [missingTestCommand(head)] : []);

/** How the daemon reads it on the default branch. `fetch: false`: the forge was just fetched, or the read follows the launch's. */
export interface RepoConfigRead {
  fetch?: boolean;
  /** A read that cannot wait (ORC-537): no mirror yet is a failed read, not one to make first. */
  noClone?: boolean;
}

const PRESET = 'factory/default@1.0';
/** The factory's own configuration: the agent never edits what verifies it. */
export const SOCLE_FORBIDDEN_PATHS: readonly string[] = FORBIDDEN_PATHS;

export class RepoConfigError extends Error {
  constructor(readonly violations: string[]) {
    super(`.factory/config.yml refused:\n- ${violations.join('\n- ')}`);
  }
}

/**
 * A `.factory/config.yml` valid as written that this factory cannot honour (ORC-493): a service none of its backends provides
 * (ORC-282), a setup `verify` does not run (ORC-461). Its message names what to change. The repository's to fix, never a breakdown.
 */
export class RepoConfigRefusal extends Error {}

/** What blocks a ticket as `repo_config`: a file refused, or one this factory cannot honour. */
export const isRepoConfigFault = (err: unknown): err is RepoConfigError | RepoConfigRefusal => err instanceof RepoConfigError || err instanceof RepoConfigRefusal;

const KEYS = ['extends', 'setup', 'commands', 'preview', 'env', 'setup_secrets', 'services', 'sensitive_paths', 'budgets', 'max_diff', 'feature_flags', 'visual_paths', 'network', 'dependencies', 'branches', 'pr_title', 'agent_language', 'tools'];
/** ponytail: languages in the Latin script, on which the output policy's blob check was calibrated; another is a line here and its own check. */
const LANGUAGES: Record<string, string> = { en: 'English', fr: 'French', de: 'German', es: 'Spanish', it: 'Italian', pt: 'Portuguese', nl: 'Dutch' };
const strings = z.array(z.string().min(1));

const VARIABLE = /^[A-Z][A-Z0-9_]*$/;
/**
 * What a repository never hands the runner, whatever the server gives: the sandbox's egress and trust,
 * what runs code in all its processes, the agent's identity, the factory's and the forge's own, and what
 * the `setup` is hardened with (`setupEnv`).
 */
const RESERVED = new RegExp(
  '^(' +
    [
      'HOME', 'USER', 'SHELL', 'PWD', 'PATH', 'PORT', 'ENV', 'BASH_ENV', 'LD_.*', 'NODE_OPTIONS', 'NODE_PATH', 'PYTHONPATH', 'PYTHONSTARTUP',
      '(HTTP|HTTPS|ALL|NO|FTP)_PROXY', 'NODE_USE_ENV_PROXY', 'NODE_EXTRA_CA_CERTS', 'NODE_TLS_REJECT_UNAUTHORIZED', 'SSL_CERT_.*', 'CURL_CA_BUNDLE', 'REQUESTS_CA_BUNDLE',
      'ANTHROPIC_.*', 'CLAUDE.*', 'DISABLE_TELEMETRY', 'FACTORY_.*', 'RELAIS_.*', 'LINEAR_.*', 'GH_.*', 'GITHUB_.*', 'GIT_.*', // RELAIS_ : transition, à retirer (ORC-167)
      'NPM_CONFIG_.*', 'YARN_.*', 'PIP_.*', 'UV_.*',
    ].join('|') +
    ')$',
);

const at = (path: PropertyKey[]): string => path.map((p) => (typeof p === 'number' ? `[${p}]` : `.${String(p)}`)).join('');

/** The setup a commit runs, in `verify`, at a launch and in the dry run (whose fingerprint reads it, ORC-409): its `.factory/config.yml`'s, else the workflow's. */
export const setupOf = (config: Pick<RepoConfig, 'setup'>, workflow: readonly string[]): string[] => (config.setup ? [config.setup] : [...workflow]);

/**
 * Why a ticket's `verify` refuses the `setup` (`setupOf`) of a repository that declares `setup_secrets` (ORC-461), undefined when it
 * does not: the commit `verify` checks is ahead of the default branch, which the launch's rule (`unreviewed`) takes as code nobody
 * reviewed, and a setup on it gets no secret. The dry run is red on it, and `doctor` warns.
 */
export function setupSecretsRefusal(setup: readonly string[], secrets: readonly string[]): string | undefined {
  if (!setup.length || !secrets.length) return undefined;
  const them = secrets.length === 1 ? 'it' : 'them';
  return `${REPO_CONFIG_PATH} declares setup_secrets (${secrets.join(', ')}) for its setup, and verify does not run such a setup: the commit it checks is ahead of the default branch, which nobody reviewed, and as at the launch a setup on such a commit gets no secret. If the setup passes without ${them}, take ${them} out of setup_secrets; if it needs ${them}, the repository cannot be verified by this factory yet`;
}

/**
 * Validates a `.factory/config.yml` (undefined: no file) and merges it over the socle; throws a RepoConfigError listing every
 * violation. `defaultBranch`: the repository's, which the factory's branch names must not collide with (ORC-283), when known.
 */
export function parseRepoConfig(text: string | undefined, o: { defaultBranch?: string } = {}): RepoConfig {
  let raw: unknown;
  try {
    raw = text === undefined ? null : parse(text);
  } catch (err) {
    throw new RepoConfigError([`unreadable YAML: ${(err as Error).message}`]);
  }
  raw ??= {};
  if (typeof raw !== 'object' || Array.isArray(raw)) throw new RepoConfigError(['a YAML object is expected']);
  const r = raw as Record<string, unknown>;
  const violations: string[] = [];
  // `expected` for the value as a whole, `element` for one of its entries, named by its path (`sensitive_paths[1]`).
  const read = <T>(key: string, schema: z.ZodType<T>, expected: string, element = expected): T | undefined => {
    if (r[key] === undefined || r[key] === null) return undefined;
    const res = schema.safeParse(r[key]);
    if (res.success) return res.data;
    const path = res.error.issues[0]?.path ?? [];
    violations.push(path.length === 0 ? `${key}: ${expected}` : `${key}${at(path)}: ${element}`);
    return undefined;
  };

  if (r['extends'] !== undefined && r['extends'] !== null && r['extends'] !== PRESET) violations.push(`extends: only \`${PRESET}\` exists in the MVP`);
  for (const key of Object.keys(r)) {
    if (!KEYS.includes(key)) violations.push(`${key}: unknown key; the repository configuration adds checks or prohibitions, it never removes any from the baseline`);
  }
  const setup = read('setup', z.string().min(1), 'a command is expected');
  const commands = read('commands', z.record(z.string(), z.string().min(1)), 'an object `name: command` is expected', 'a non-empty command is expected');
  // `preview:` left blank is a command forgotten, not an absent key: the proof would be unavailable with no word of why.
  if (r['preview'] === null) violations.push('preview: a command is expected');
  const preview = read('preview', z.string().trim().min(1), 'a command is expected');
  const env = read('env', strings, 'an array of variable names is expected', 'a non-empty variable name is expected');
  const setupSecrets = read('setup_secrets', strings, 'an array of variable names is expected', 'a non-empty variable name is expected');
  for (const [key, names] of [['env', env], ['setup_secrets', setupSecrets]] as const) {
    names?.forEach((name, i) => {
      if (!VARIABLE.test(name)) violations.push(`${key}[${i}]: "${name}" is not a variable name (capitals, digits, _)`);
      else if (RESERVED.test(name)) violations.push(`${key}[${i}]: "${name}" is reserved for the factory`);
      else if (key === 'env' && SECRET_NAME.test(name)) violations.push(`${key}[${i}]: "${name}" has the name of a secret, which the agent would see; a secret is declared under setup_secrets`);
      else if (key === 'env' && setupSecrets?.includes(name)) violations.push(`${key}[${i}]: "${name}" is also under setup_secrets, which the agent must not see`);
    });
  }
  const services = read('services', strings, 'an array is expected', 'a non-empty service name is expected');
  const sensitivePaths = read('sensitive_paths', strings, 'an array of paths is expected', 'a non-empty path is expected');
  const visualPaths = read('visual_paths', strings, 'an array of paths is expected', 'a non-empty path is expected');
  const sensitiveWarnings: string[] = [];
  const enforced: string[] = [];
  for (const [key, paths] of [['sensitive_paths', sensitivePaths], ['visual_paths', visualPaths]] as const) {
    paths?.forEach((p, i) => {
      // Enforced at `checkClone` (ORC-338): a pattern that names nothing of the repository would protect nothing.
      const outside = key === 'sensitive_paths' ? repoPatternError(p) : undefined;
      // Anywhere in the pattern: `!x` and the extglob `src/!(auth)/**` both carve a hole.
      if (p.includes('!')) violations.push(`${key}[${i}]: "${p}" would remove a path; paths can only be added`);
      // A warning, not a refusal: a file that passed before ORC-338 keeps its trusted tickets going; an untrusted branch is refused on it (`checkBranchPaths`).
      else if (outside) sensitiveWarnings.push(`${key}[${i}]: "${p}": ${outside}`);
      else if (key === 'sensitive_paths') enforced.push(p);
    });
  }
  // `off` is factory.yml's alone (ORC-381): said as such, rather than as a malformed value.
  if (r['budgets'] === 'off' || (r['budgets'] as Record<string, unknown> | null | undefined)?.['per_ticket_tokens'] === 'off') {
    violations.push("budgets: `off` is refused here: only factory.yml, the server's configuration, disables a token cap; the repository configuration can only lower `per_ticket_tokens`.");
    // The rest of the object still checked: each fault said at once.
    r['budgets'] = r['budgets'] === 'off' ? undefined : { ...(r['budgets'] as Record<string, unknown>), per_ticket_tokens: undefined };
  }
  const budgets = read('budgets', z.strictObject({ per_ticket_tokens: z.number().int().positive().optional() }), '`{ per_ticket_tokens }` positive integer expected');
  const featureFlags = read('feature_flags', z.strictObject({ provider: z.string().min(1) }), '`{ provider }` expected');
  const network = networkOf(r['network'], violations);
  const dependencies = read('dependencies', z.strictObject({ allow: z.strictObject({ npm: strings.optional(), pypi: strings.optional() }) }), '`{ allow: { npm, pypi } }` expected', 'lists of exact package names under `npm` and `pypi` expected');
  for (const ecosystem of ['npm', 'pypi'] as const) {
    // A pattern would be a rule of its own, which the MVP doc does not have (ORC-165); a name that is none would match nothing.
    dependencies?.allow[ecosystem]?.forEach((name, i) => {
      if (!isPackageName(ecosystem, name)) violations.push(`dependencies.allow.${ecosystem}[${i}]: "${name}" is not an exact package name; patterns are refused`);
    });
  }
  const tools = read('tools', z.strictObject({ per_step: z.record(z.string(), strings) }), '`{ per_step: { step: [tool, …] } }` expected', 'a list of tool names per step expected');
  // A repository at none runs every step at none: no WebFetch. Its ceiling (`repoNetworkCeiling`) is otherwise its steps' own.
  const repoNone = network.level === 'none';
  violations.push(...perStepToolViolations(tools?.per_step ?? {}, factoryDefault.steps, factoryDefault.name, (s) => (repoNone ? 'none' : s.network ?? 'none')));
  const branches = branchesOf(r['branches'], violations, o.defaultBranch);
  const prTitle = prTitleOf(r['pr_title'], violations);
  const codes = Object.keys(LANGUAGES);
  const language = read('agent_language', z.enum(codes as [string, ...string[]]), `one of ${codes.join(', ')} expected`);
  let maxDiff: Partial<MaxDiff> = {};
  try {
    maxDiff = repoMaxDiff(r['max_diff'] as Partial<MaxDiff> | null | undefined);
  } catch (err) {
    if (!(err instanceof MaxDiffConfigError)) throw err;
    violations.push(err.message);
  }

  if (violations.length > 0) throw new RepoConfigError(violations);
  return {
    extends: PRESET,
    ...(setup ? { setup } : {}),
    commands: commands ?? {},
    ...(preview ? { preview } : {}),
    env: env ?? [],
    setupSecrets: setupSecrets ?? [],
    services: services ?? [],
    sensitivePaths: enforced,
    ...(sensitiveWarnings.length ? { sensitivePathWarnings: sensitiveWarnings } : {}),
    forbiddenPaths: [...SOCLE_FORBIDDEN_PATHS],
    maxDiff,
    network,
    ...(budgets ? { budgets: budgets.per_ticket_tokens === undefined ? {} : { perTicketTokens: budgets.per_ticket_tokens } } : {}),
    ...(featureFlags ? { featureFlags } : {}),
    visualPaths: visualPaths ?? [],
    dependencies: { allow: dependencies?.allow ?? {} },
    ...(tools ? { tools: { perStep: tools.per_step } } : {}),
    branches,
    ...(prTitle ? { prTitle } : {}),
    ...(language && language !== 'en' ? { agentLanguage: LANGUAGES[language]! } : {}),
  };
}

/**
 * `branches` (ORC-283): `pattern` over {type}, {id} and {slug}, `types` from a Linear label to a type, `default` the type of
 * a ticket with none of them. Each part left out keeps the convention's; `types`, set, replaces its map whole.
 */
function branchesOf(raw: unknown, violations: string[], defaultBranch: string | undefined): BranchNaming {
  let naming = DEFAULT_BRANCH_NAMING;
  if (raw !== undefined && raw !== null) {
    const res = z.strictObject({ pattern: z.string().min(1).optional(), types: z.record(z.string(), z.string().min(1)).optional() }).safeParse(raw);
    if (!res.success) {
      const path = res.error.issues[0]?.path ?? [];
      violations.push(path[0] === 'types' && path.length === 2 ? `branches${at(path)}: a type, as text, expected` : 'branches: `{ pattern, types }` expected');
      return naming;
    }
    const { pattern, types } = res.data;
    naming = {
      pattern: pattern ?? naming.pattern,
      types: types ? Object.entries(types).filter(([label]) => label !== 'default') : naming.types,
      fallback: types?.['default'] ?? naming.fallback,
    };
  }
  for (const e of branchNamingErrors(naming, defaultBranch)) violations.push(`branches.pattern: ${e}`);
  return naming;
}

/**
 * `pr_title` (ORC-511): `pattern` over {type}, {scope}, {id} and {title}, `scopes` from a Linear label to a scope, `default`
 * the scope of a ticket with none of them.
 */
function prTitleOf(raw: unknown, violations: string[]): PrTitleNaming | undefined {
  if (raw === undefined || raw === null) return undefined;
  const res = z.strictObject({ pattern: z.string().min(1), scopes: z.record(z.string(), z.string().trim().min(1)).optional() }).safeParse(raw);
  if (!res.success) {
    violations.push('pr_title: `{ pattern, scopes }` expected, `pattern` a text and each scope a text');
    return undefined;
  }
  const { pattern, scopes } = res.data;
  for (const e of prTitleErrors(pattern)) violations.push(`pr_title.pattern: ${e}`);
  const fallback = scopes?.['default'];
  return { pattern, scopes: Object.entries(scopes ?? {}).filter(([label]) => label !== 'default'), ...(fallback ? { scopeFallback: fallback } : {}) };
}

function networkOf(raw: unknown, violations: string[]): RepoConfig['network'] {
  const network: RepoConfig['network'] = { level: 'limited', allow: [] };
  if (raw === undefined || raw === null) return network;
  const res = z.strictObject({ level: z.string().optional(), allow: strings.optional() }).safeParse(raw);
  if (!res.success) {
    violations.push('network: `{ level, allow }` expected');
    return network;
  }
  const { level, allow } = res.data;
  if (level === 'full') violations.push('network.level: `full` is reserved for `setup`, never for the agent');
  else if (level !== undefined && level !== 'none' && level !== 'limited' && level !== 'custom') violations.push(`network.level: unknown "${level}" (none, limited, custom)`);
  else if (level) network.level = level;
  allow?.forEach((host, i) => {
    if (!HOST.test(host)) violations.push(`network.allow[${i}]: "${host}" is not a host name; wildcards and ranges are refused`);
  });
  if (allow) network.allow = allow;
  // Only `custom` opens its hosts (`stepPolicy`): a list under another level would pass validation and open nothing.
  if (allow?.length && (level === undefined || level === 'none' || level === 'limited')) violations.push(`network.allow: only the \`custom\` level takes a list of hosts; here \`${level ?? 'limited'}\``);
  return network;
}
