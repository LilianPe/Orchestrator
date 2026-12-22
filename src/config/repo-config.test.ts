import { describe, expect, it } from 'vitest';
import { compilePreset } from '../presets/preset.js';
import { factoryDefault } from '../presets/factory-default.js';
import { DEFAULT_BRANCH_NAMING } from '../core/naming.js';
import { parseRepoConfig, RepoConfigError, repoNetworkCeiling, SOCLE_FORBIDDEN_PATHS } from './repo-config.js';

function violations(yaml: string, defaultBranch?: string): string[] {
  try {
    parseRepoConfig(yaml, defaultBranch === undefined ? {} : { defaultBranch });
    return [];
  } catch (err) {
    if (err instanceof RepoConfigError) return err.violations;
    throw err;
  }
}

const EXAMPLE = `
extends: factory/default@1.0
setup: pnpm install --frozen-lockfile && pnpm db:migrate
commands: { lint: pnpm lint, typecheck: pnpm typecheck, test: pnpm test }
services: [postgres]
sensitive_paths: ["src/auth/**", "src/billing/**", "db/migrations/**"]
budgets: { per_ticket_tokens: 2000000 }
max_diff: { files: 15, lines: 400 }
feature_flags: { provider: openfeature }
visual_paths: ["src/components/**", "app/**"]
network: { level: custom, allow: ["docs.exemple.com"] }
dependencies: { allow: { npm: ["zod", "@types/node"], pypi: ["requests"] } }
`;

describe('parseRepoConfig (.factory/config.yml, ORC-209)', () => {
  it('reads the example of the MVP doc', () => {
    const c = parseRepoConfig(EXAMPLE);
    expect(c).toMatchObject({
      extends: 'factory/default@1.0',
      setup: 'pnpm install --frozen-lockfile && pnpm db:migrate',
      commands: { lint: 'pnpm lint', typecheck: 'pnpm typecheck', test: 'pnpm test' },
      services: ['postgres'],
      sensitivePaths: ['src/auth/**', 'src/billing/**', 'db/migrations/**'],
      maxDiff: { files: 15, lines: 400 },
      network: { level: 'custom', allow: ['docs.exemple.com'] },
      visualPaths: ['src/components/**', 'app/**'],
      dependencies: { allow: { npm: ['zod', '@types/node'], pypi: ['requests'] } },
    });
  });

  it('gives the socle when there is no file or an empty one', () => {
    for (const text of [undefined, '', '# rien\n']) {
      expect(parseRepoConfig(text)).toEqual({
        extends: 'factory/default@1.0',
        commands: {},
        env: [],
        setupSecrets: [],
        services: [],
        sensitivePaths: [],
        forbiddenPaths: [...SOCLE_FORBIDDEN_PATHS],
        maxDiff: {},
        network: { level: 'limited', allow: [] },
        visualPaths: [],
        dependencies: { allow: {} },
        branches: DEFAULT_BRANCH_NAMING,
      });
    }
  });

  describe("the language of the agent's texts (ORC-512)", () => {
    it('is absent unless declared, and for `en`: English is what the rules already say', () => {
      expect(parseRepoConfig(undefined).agentLanguage).toBeUndefined();
      expect(parseRepoConfig('agent_language: en').agentLanguage).toBeUndefined();
    });

    it.each([['fr', 'French'], ['de', 'German'], ['es', 'Spanish'], ['it', 'Italian'], ['pt', 'Portuguese'], ['nl', 'Dutch'], ['auto', 'auto']])('reads %s as %s', (code, name) => {
      expect(parseRepoConfig(`agent_language: ${code}`).agentLanguage).toBe(name);
    });

    it.each(['ja', 'French', 'FR', 'constructor', '[fr]', '12'])('refuses %s, naming the languages supported', (value) => {
      expect(violations(`agent_language: ${value}`)).toEqual(['agent_language: one of en, fr, de, es, it, pt, nl, auto expected']);
    });
  });

  describe("the model of the PR's title (ORC-511)", () => {
    const refused = (pattern: string) => violations(`pr_title: { pattern: "${pattern}" }`);

    it('is absent unless declared', () => {
      expect(parseRepoConfig(undefined).prTitle).toBeUndefined();
    });

    it('reads the pattern and its scopes, in the order they are declared', () => {
      expect(parseRepoConfig('pr_title: { pattern: "{type}({scope}): {title} ({id})", scopes: { Front: web, API: api } }').prTitle).toEqual({
        pattern: '{type}({scope}): {title} ({id})',
        scopes: [['Front', 'web'], ['API', 'api']],
      });
      expect(parseRepoConfig('pr_title: { pattern: "{id} [{scope}] {title}" }').prTitle).toEqual({ pattern: '{id} [{scope}] {title}', scopes: [] });
    });

    it('takes `default` in `scopes` as the scope of a ticket with none of the labels, as `branches.types` does', () => {
      expect(parseRepoConfig('pr_title: { pattern: "{id} ({scope})", scopes: { API: api, default: core } }').prTitle).toEqual({
        pattern: '{id} ({scope})',
        scopes: [['API', 'api']],
        scopeFallback: 'core',
      });
    });

    it('refuses a {scope} in two pairs of brackets, which would leave the outer ones empty', () => {
      expect(refused('[({scope})] {id} {title}').join()).toContain('pr_title.pattern: {scope} must be written as ({scope}) or [{scope}]');
    });

    it('refuses a model without {id}', () => {
      expect(refused('{type}: {title}')).toEqual(['pr_title.pattern: {id} is required: the title names its ticket']);
    });

    it('refuses an unknown variable, a stray brace and a variable written twice', () => {
      expect(refused('{id} {slug}').join()).toContain('pr_title.pattern: unknown variable(s) {slug}: only {type}, {scope}, {id} and {title}');
      expect(refused('{id} {title').join()).toContain('pr_title.pattern: a `{` or `}` that opens or closes no variable');
      expect(refused('{id} {title} {title}').join()).toContain('pr_title.pattern: {title} is written more than once');
    });

    it('refuses a {scope} outside ( ) or [ ], which an unknown scope could not be removed from', () => {
      expect(refused('{scope}: {title} ({id})').join()).toContain('pr_title.pattern: {scope} must be written as ({scope}) or [{scope}]');
    });

    it('refuses an {id} glued to what surrounds it, with or without a scope', () => {
      for (const pattern of ['{id}{title}', 'v{id} {title}', '{id}({scope})x {title}']) {
        expect(refused(pattern).join(), pattern).toContain('pr_title.pattern: {id} must not touch a letter, a digit or another variable');
      }
    });

    it('refuses another shape, or an unknown key', () => {
      const shape = ['pr_title: `{ pattern, scopes }` expected, `pattern` a text and each scope a text'];
      expect(violations('pr_title: "{id} {title}"')).toEqual(shape);
      expect(violations('pr_title: { scopes: { API: api } }')).toEqual(shape);
      expect(violations('pr_title: { pattern: "{id}", types: { Bug: fix } }')).toEqual(shape);
      expect(violations('pr_title: { pattern: "{id} ({scope})", scopes: { API: 3 } }')).toEqual(shape);
      expect(violations('pr_title: { pattern: "{id} ({scope})", scopes: { API: " " } }')).toEqual(shape);
    });
  });

  describe("the names of the factory's branches (ORC-283)", () => {
    it("defaults to the team's convention: {type}/{id}-{slug}, Bug giving fix, anything else feat", () => {
      expect(parseRepoConfig(undefined).branches).toEqual({ pattern: '{type}/{id}-{slug}', types: [['Bug', 'fix']], fallback: 'feat' });
      expect(parseRepoConfig('branches: { pattern: "agent/{id}" }').branches).toEqual({ pattern: 'agent/{id}', types: [['Bug', 'fix']], fallback: 'feat' });
    });

    it('reads a custom pattern and its types, in the order they are declared, `default` naming the fallback', () => {
      const c = parseRepoConfig('branches:\n  pattern: "{type}/{id}"\n  types: { Security: sec, Bug: bugfix, default: work }\n', { defaultBranch: 'main' });
      expect(c.branches).toEqual({ pattern: '{type}/{id}', types: [['Security', 'sec'], ['Bug', 'bugfix']], fallback: 'work' });
      expect(parseRepoConfig('branches: { types: { Chore: chore } }').branches).toEqual({ pattern: '{type}/{id}-{slug}', types: [['Chore', 'chore']], fallback: 'feat' });
    });

    it('refuses a pattern without {id}, which two tickets would share', () => {
      expect(violations('branches: { pattern: "{type}/{slug}" }')).toEqual(['branches.pattern: {id} is required: without it, two tickets would share a branch']);
    });

    it('refuses an unknown variable', () => {
      expect(violations('branches: { pattern: "{type}/{id}-{title}" }').join()).toContain('branches.pattern: unknown variable(s) {title}');
    });

    it('refuses a name git does not take', () => {
      expect(violations('branches: { pattern: "{type}..{id}" }').join()).toContain('git check-ref-format');
      expect(violations('branches: { types: { Bug: "a b" } }').join()).toContain('git check-ref-format');
    });

    it('refuses a name that collides with the default branch', () => {
      expect(violations('branches: { pattern: "main/{id}-{slug}" }', 'main')).toEqual(['branches.pattern: "main/orc-1-ticket" collides with the default branch main']);
      expect(violations('', 'fix').join()).toContain('collides with the default branch fix');
    });

    it('refuses another shape', () => {
      expect(violations('branches: "{id}"')).toEqual(['branches: `{ pattern, types }` expected']);
      expect(violations('branches: { pattern: "{id}", prefix: x }')).toEqual(['branches: `{ pattern, types }` expected']);
      expect(violations('branches: { types: { Bug: 3 } }')).toEqual(['branches.types.Bug: a type, as text, expected']);
    });
  });

  describe('the dependencies a branch may add (ORC-371)', () => {
    it('reads exact names per ecosystem; an ecosystem left out allows nothing there', () => {
      expect(parseRepoConfig('dependencies: { allow: { npm: [left-pad] } }\n').dependencies).toEqual({ allow: { npm: ['left-pad'] } });
      expect(parseRepoConfig('dependencies: { allow: {} }\n').dependencies).toEqual({ allow: {} });
    });

    it('refuses another shape, another ecosystem, or a pattern, which would be a rule of its own', () => {
      expect(violations('dependencies: [zod]\n')).toEqual(['dependencies: `{ allow: { npm, pypi } }` expected']);
      expect(violations('dependencies: { allow: { cargo: [serde] } }\n')).toEqual(['dependencies.allow: lists of exact package names under `npm` and `pypi` expected']);
      expect(violations('dependencies: { allow: { npm: [""] } }\n')).toEqual(['dependencies.allow.npm[0]: lists of exact package names under `npm` and `pypi` expected']);
      expect(violations('dependencies: { allow: { npm: ["@org/*", "@org/pkg?", " ", "a/b/c"], pypi: ["req*", "../x"] } }\n')).toEqual([
        'dependencies.allow.npm[0]: "@org/*" is not an exact package name; patterns are refused',
        'dependencies.allow.npm[1]: "@org/pkg?" is not an exact package name; patterns are refused',
        'dependencies.allow.npm[2]: " " is not an exact package name; patterns are refused',
        'dependencies.allow.npm[3]: "a/b/c" is not an exact package name; patterns are refused',
        'dependencies.allow.pypi[0]: "req*" is not an exact package name; patterns are refused',
        'dependencies.allow.pypi[1]: "../x" is not an exact package name; patterns are refused',
      ]);
    });
  });

  describe('the variables a repository declares (ORC-211)', () => {
    it('reads names, never values', () => {
      expect(parseRepoConfig('env: [NODE_ENV]\nsetup_secrets: [REGISTRY_TOKEN]\n')).toMatchObject({ env: ['NODE_ENV'], setupSecrets: ['REGISTRY_TOKEN'] });
      expect(violations('env: { NODE_ENV: test }\n')).toEqual(['env: an array of variable names is expected']);
    });

    it.each(['lower_case', 'WITH-DASH', '1DIGIT', 'A=B'])('refuses %s, which is no variable name', (name) => {
      expect(violations(`env: ["${name}"]\n`).join()).toContain(`env[0]: "${name}"`);
    });

    it.each([
      // What would take the sandbox's egress or trust away from the proxy.
      'HTTP_PROXY', 'HTTPS_PROXY', 'ALL_PROXY', 'NO_PROXY', 'SSL_CERT_FILE', 'NODE_EXTRA_CA_CERTS', 'CURL_CA_BUNDLE', 'REQUESTS_CA_BUNDLE', 'NODE_TLS_REJECT_UNAUTHORIZED',
      // What would run code in every process of the sandbox.
      'PATH', 'LD_PRELOAD', 'NODE_OPTIONS', 'BASH_ENV', 'PYTHONPATH',
      // What would change the agent's identity or where its token goes.
      'ANTHROPIC_BASE_URL', 'ANTHROPIC_API_KEY', 'CLAUDE_CODE_OAUTH_TOKEN', 'CLAUDE_CONFIG_DIR', 'FACTORY_API', 'HOME',
      // The factory's and the forge's own: never a repository's to ask for.
      'GH_TOKEN', 'GITHUB_TOKEN', 'LINEAR_API_KEY', 'RELAIS_TOKEN', // RELAIS_ : transition, à retirer (ORC-167)
      // The hardening of the setup.
      'NPM_CONFIG_IGNORE_SCRIPTS', 'UV_NO_BUILD', 'YARN_ENABLE_SCRIPTS', 'PIP_ONLY_BINARY',
    ])('refuses to hand the runner %s, in either list', (name) => {
      expect(violations(`env: [${name}]\n`).join()).toContain('reserved');
      expect(violations(`setup_secrets: [${name}]\n`).join()).toContain('reserved');
    });

    it.each(['API_TOKEN', 'STRIPE_SECRET', 'DB_PASSWORD', 'SIGNING_KEY', 'DATABASE_URL'])('refuses %s as a variable of the agent: a secret goes under setup_secrets', (name) => {
      expect(violations(`env: [${name}]\n`).join()).toContain('setup_secrets');
      expect(violations(`setup_secrets: [${name}]\n`)).toEqual([]);
    });

    it('takes the token of a private registry for the setup', () => {
      expect(parseRepoConfig('setup_secrets: [NPM_TOKEN]\n').setupSecrets).toEqual(['NPM_TOKEN']);
    });

    it('refuses a name in both lists: the agent would see what the setup seals', () => {
      expect(violations('env: [SAME]\nsetup_secrets: [SAME]\n').join()).toContain('SAME');
    });
  });

  describe('the command that starts the application for the visual proof (ORC-397)', () => {
    it('reads it; without it, there is none', () => {
      expect(parseRepoConfig('preview: npm run dev\n').preview).toBe('npm run dev');
      expect(parseRepoConfig(undefined).preview).toBeUndefined();
    });

    it('refuses an empty one, which would start nothing', () => {
      for (const text of ['preview: ""\n', 'preview: "  "\n', 'preview:\n', 'preview: [npm, run, dev]\n']) {
        expect(violations(text)).toEqual(['preview: a command is expected']);
      }
    });
  });

  it('always keeps the forbidden paths of the socle, whatever the file adds', () => {
    expect(parseRepoConfig(EXAMPLE).forbiddenPaths).toEqual(expect.arrayContaining(['.factory/**', '.github/**', 'claims/**']));
  });

  describe('a configuration can only add to the socle, never take from it', () => {
    it('refuses a key that would switch off a control of the socle', () => {
      expect(violations('checks: { disable: ["factory/taille-du-diff"] }\n')).toEqual([
        'checks: unknown key; the repository configuration adds checks or prohibitions, it never removes any from the baseline',
      ]);
    });

    it('refuses a negated path, which would carve a hole in a forbidden or sensitive path', () => {
      expect(violations('sensitive_paths: ["src/**", "!.factory/**"]\n')).toEqual([
        'sensitive_paths[1]: "!.factory/**" would remove a path; paths can only be added',
      ]);
    });

    it('refuses a max_diff wider than the socle', () => {
      expect(violations('max_diff: { files: 20 }\n')).toEqual([
        'max_diff.files = 20 exceeds the baseline 15: the repository configuration can only tighten `max_diff`.',
      ]);
    });

    it('takes a tighter max_diff', () => {
      expect(parseRepoConfig('max_diff: { lines: 200 }\n').maxDiff).toEqual({ lines: 200 });
    });

    it('refuses `max_diff: off`, which only factory.yml can set (ORC-381)', () => {
      expect(violations('max_diff: off\n')).toEqual([
        "max_diff: `off` is refused here: only factory.yml, the server's configuration, disables `max_diff`; the repository configuration can only tighten it.",
      ]);
    });

    it('refuses `off` for the token caps, which only factory.yml can set (ORC-381)', () => {
      const refused = "budgets: `off` is refused here: only factory.yml, the server's configuration, disables a token cap; the repository configuration can only lower `per_ticket_tokens`.";
      expect(violations('budgets: off\n')).toEqual([refused]);
      expect(violations('budgets: { per_ticket_tokens: off }\n')).toEqual([refused]);
      // The rest of the object is still checked.
      expect(violations('budgets: { per_ticket_tokens: off, per_step_tokens: { build: 5 } }\n')).toEqual([refused, 'budgets: `{ per_ticket_tokens }` positive integer expected']);
    });

    it('refuses the full network level', () => {
      expect(violations('network: { level: full }\n')).toEqual(['network.level: `full` is reserved for `setup`, never for the agent']);
    });

    it('takes no cap of the counted reads: a repository can neither lift nor turn off what factory.yml sets (ORC-370)', () => {
      expect(violations('network: { level: limited, reads: off }\n')).toEqual(['network: `{ level, allow }` expected']);
      expect(violations('egress: { max_versions_per_package: 1000 }\n')).toEqual([expect.stringMatching(/^egress: unknown key/)]);
    });

    it('refuses a host wildcard or a network range, which would be full in disguise', () => {
      expect(violations('network: { level: custom, allow: ["docs.exemple.com", "*", "*.com", "0.0.0.0/0"] }\n')).toEqual([
        'network.allow[1]: "*" is not a host name; wildcards and ranges are refused',
        'network.allow[2]: "*.com" is not a host name; wildcards and ranges are refused',
        'network.allow[3]: "0.0.0.0/0" is not a host name; wildcards and ranges are refused',
      ]);
    });

    it('refuses an allow list under a level other than custom: validated, then ignored, it would mislead', () => {
      expect(violations('network: { level: limited, allow: [docs.exemple.com] }\n')).toEqual(['network.allow: only the `custom` level takes a list of hosts; here `limited`']);
      expect(violations('network: { level: none, allow: [docs.exemple.com] }\n')).toEqual(['network.allow: only the `custom` level takes a list of hosts; here `none`']);
      expect(violations('network: { allow: [docs.exemple.com] }\n')).toEqual(['network.allow: only the `custom` level takes a list of hosts; here `limited`']);
      expect(parseRepoConfig('network: { level: limited, allow: [] }\n').network).toEqual({ level: 'limited', allow: [] });
    });

    it('refuses a negation anywhere in a path, extglob included', () => {
      expect(violations('sensitive_paths: ["src/!(auth)/**"]\n')).toEqual([
        'sensitive_paths[0]: "src/!(auth)/**" would remove a path; paths can only be added',
      ]);
    });

    it('keeps out a sensitive path that names nothing in the repository, as a warning, not a refusal (ORC-338), and keeps every glob that does', () => {
      const warnings = (yaml: string) => parseRepoConfig(yaml).sensitivePathWarnings;
      const outside = 'a path from the repository root is expected (no drive, no `..`, no absolute path in a brace)';
      const config = parseRepoConfig('sensitive_paths: ["C:/infra", "../x", "a/../../b", "{src,/etc}", "a/{b,..}/c", "infra"]\n');
      expect(config.sensitivePaths).toEqual(['infra']);
      expect(config.sensitivePathWarnings).toEqual([
        `sensitive_paths[0]: "C:/infra": ${outside}`,
        `sensitive_paths[1]: "../x": ${outside}`,
        `sensitive_paths[2]: "a/../../b": ${outside}`,
        `sensitive_paths[3]: "{src,/etc}": ${outside}`,
        `sensitive_paths[4]: "a/{b,..}/c": ${outside}`,
      ]);
      expect(warnings('sensitive_paths: [".", "./", "/"]\n')).toEqual([
        'sensitive_paths[0]: ".": it names the whole repository, or nothing: name a directory or a file',
        'sensitive_paths[1]: "./": it names the whole repository, or nothing: name a directory or a file',
        'sensitive_paths[2]: "/": it names the whole repository, or nothing: name a directory or a file',
      ]);
      expect(warnings(`sensitive_paths: ["${'x'.repeat(70_000)}"]\n`)).toEqual(['sensitive_paths[0]: "' + 'x'.repeat(70_000) + '": not a glob (pattern is too long)']);
      expect(warnings('sensitive_paths: ["{./infra,db}/**", "a/./b"]\n')).toHaveLength(2);
      expect(parseRepoConfig('sensitive_paths: [infra]\n')).not.toHaveProperty('sensitivePathWarnings');
      // A leading `/` is read from the root, as `./` is.
      const globs = ['infra', 'infra/**', '/infra/**', 'src/auth*', '**/migrations/**', 'src/**/*.sql', 'a/?.ts', '{db,sql}/**'];
      expect(parseRepoConfig(`sensitive_paths: ${JSON.stringify(globs)}\n`).sensitivePaths).toEqual(globs);
    });

    it('refuses a sensitive_paths that is not a list of paths', () => {
      expect(violations('sensitive_paths: "infra/**"\n')).toEqual(['sensitive_paths: an array of paths is expected']);
      expect(violations('sensitive_paths: [3]\n')).toEqual(['sensitive_paths[0]: a non-empty path is expected']);
    });

    it('refuses a preset other than factory/default', () => {
      expect(violations('extends: factory/fast@1.0\n')).toEqual(['extends: only `factory/default@1.0` exists in the MVP']);
    });
  });

  describe('the tools of a step, which a repository can only restrict (ORC-383)', () => {
    it("reads a list per agent step", () => {
      expect(parseRepoConfig('tools: { per_step: { build: [Read, Grep, Glob, Edit, Write], review: [Read, Grep] } }\n').tools).toEqual({
        perStep: { build: ['Read', 'Grep', 'Glob', 'Edit', 'Write'], review: ['Read', 'Grep'] },
      });
      expect(parseRepoConfig(undefined)).not.toHaveProperty('tools');
    });

    it('refuses a write tool on a read-only step, and names it', () => {
      expect(violations('tools: { per_step: { review: [Read, Edit] } }\n')).toEqual([expect.stringMatching(/^tools\.per_step\.review: Edit: .*read-only/)]);
      expect(violations('tools: { per_step: { intake: [Bash] } }\n')).toEqual([expect.stringMatching(/^tools\.per_step\.intake: Bash: /)]);
    });

    it('refuses WebFetch on a repository at network none, a tool the factory never gives, and a step that has no agent', () => {
      expect(violations('network: { level: none }\ntools: { per_step: { build: [Read, WebFetch] } }\n')).toEqual([expect.stringMatching(/^tools\.per_step\.build: WebFetch: .*none/)]);
      expect(parseRepoConfig('tools: { per_step: { build: [Read, WebFetch] } }\n').tools).toEqual({ perStep: { build: ['Read', 'WebFetch'] } });
      expect(violations('tools: { per_step: { build: [WebSearch, Task] } }\n')).toHaveLength(2);
      expect(violations('tools: { per_step: { verify: [Read] } }\n')).toEqual([expect.stringMatching(/^tools\.per_step\.verify: not an agent step of factory\/default/)]);
      expect(violations('tools: { per_step: { build: Read } }\n')).toEqual([expect.stringMatching(/^tools/)]);
    });
  });

  it('reads an empty value as absent, extends included', () => {
    expect(parseRepoConfig('extends:\nsetup:\n').extends).toBe('factory/default@1.0');
  });

  it('names the element that fails, not only its key', () => {
    expect(violations('sensitive_paths: ["src/**", ""]\ncommands: { test: "" }\n')).toEqual([
      'commands.test: a non-empty command is expected',
      'sensitive_paths[1]: a non-empty path is expected',
    ]);
  });

  it('maps its network level onto the levels of the preset, so the step check keeps working', () => {
    expect(repoNetworkCeiling(parseRepoConfig('network: { level: custom, allow: [docs.exemple.com] }\n'))).toBe('limited');
    expect(repoNetworkCeiling(parseRepoConfig(undefined))).toBe('limited');
    expect(repoNetworkCeiling(parseRepoConfig('network: { level: none }\n'))).toBe('none');
    // A ceiling the preset can be compiled against: build at limited is refused under none.
    expect(() => compilePreset(factoryDefault, { repoNetwork: repoNetworkCeiling(parseRepoConfig('network: { level: none }\n')) })).toThrow(/wider than the repository level none/);
  });

  it('lists every violation with the path of its key', () => {
    expect(violations('network: { level: full }\nmax_diff: { files: 99 }\nservices: postgres\n')).toEqual([
      'services: an array is expected',
      'network.level: `full` is reserved for `setup`, never for the agent',
      'max_diff.files = 99 exceeds the baseline 15: the repository configuration can only tighten `max_diff`.',
    ]);
  });

  it('refuses a file that is not YAML', () => {
    expect(violations('a: [\n')[0]).toMatch(/^unreadable YAML/);
  });
});
