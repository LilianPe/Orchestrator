import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { fakeSecretKind } from '../adapters/secrets/fake.js';
import { SECRET_SOURCE_KINDS } from '../adapters/secrets/registry.js';
import { activeClaudeToken, claudeAccountReader, claudeToken, disabledControls, CREDENTIAL_ENV_ONLY, FactoryYmlError, loadFactoryLimits, loadFactoryYml, parseFactoryYml, parseInstanceKeys, readCapsOf, SPEC_PUBLICATION, specPublicationOf, stepSettings, ticketCapOf, commandTimeoutMsOf } from './factory-yml.js';
import { READ_CAPS } from '../network/reads.js';

const PEM = '-----BEGIN RSA PRIVATE KEY-----\\nabc\\n-----END RSA PRIVATE KEY-----';
const ENV = {
  LINEAR_CLIENT_ID: 'lin-client',
  LINEAR_CLIENT_SECRET: 'lin-secret',
  LINEAR_WEBHOOK_SECRET: 'lin-webhook-secret-123',
  GH_APP_ID: '42',
  GH_APP_KEY: PEM,
  GH_WEBHOOK_SECRET: 'gh-webhook-secret-123',
  CLAUDE_TOKEN_1: 'tok-1',
  CLAUDE_TOKEN_2: 'tok-2',
};

const EXAMPLE = `
linear:   { app_client_id: env:LINEAR_CLIENT_ID, client_secret: env:LINEAR_CLIENT_SECRET, webhook_secret: env:LINEAR_WEBHOOK_SECRET }
github:   { app_id: env:GH_APP_ID, private_key: env:GH_APP_KEY, webhook_secret: env:GH_WEBHOOK_SECRET }
claude:
  runtime: claude-code
  accounts:
    - { name: compte-1, token: env:CLAUDE_TOKEN_1 }
    - { name: compte-2, token: env:CLAUDE_TOKEN_2 }
  active: compte-1
  default_model: claude-sonnet-5-5
  per_step: { review: claude-opus-5-5 }
  effort:
    default: medium
    per_step: { intake: low, clarify: low, spec_draft: high, tests: medium, build: medium, fix: medium, review: high }
concurrency: 1
budgets:
  max_turns: { build: 150, fix: 60, review: 25 }
  on_usage_limit: wait
repos:
  - { id: app, linear_team: ORC, github: LilianPe/Orchestrator }
`;

function violations(yaml: string, env: NodeJS.ProcessEnv = ENV): string[] {
  try {
    parseFactoryYml(yaml, env);
    return [];
  } catch (err) {
    if (err instanceof FactoryYmlError) return err.violations;
    throw err;
  }
}

describe('factory.yml (ORC-209, part B)', () => {
  it('reads the example of the MVP doc, each env: resolved', () => {
    const c = parseFactoryYml(EXAMPLE, ENV);
    expect(c.linear).toEqual({ clientId: 'lin-client', clientSecret: 'lin-secret', webhookSecret: 'lin-webhook-secret-123' });
    expect(c.github).toEqual({ appId: '42', privateKey: PEM, webhookSecret: 'gh-webhook-secret-123' });
    expect(c.claude).toMatchObject({ runtime: 'claude-code', active: 'compte-1', defaultModel: 'claude-sonnet-5-5', perStep: { review: 'claude-opus-5-5' } });
    expect(c.claude?.accounts).toEqual([{ name: 'compte-1', token: 'tok-1' }, { name: 'compte-2', token: 'tok-2' }]);
    expect(c.concurrency).toBe(1);
    expect(c.budgets).toEqual({ maxTurns: { build: 150, fix: 60, review: 25 }, onUsageLimit: 'wait' });
    expect(c.repos).toEqual([{ id: 'app', linearTeamKey: 'ORC', github: 'LilianPe/Orchestrator' }]);
  });

  it('names the key whose variable is missing', () => {
    const { LINEAR_WEBHOOK_SECRET: _, ...env } = ENV;
    expect(violations(EXAMPLE, env)).toEqual(['linear.webhook_secret: the environment variable LINEAR_WEBHOOK_SECRET is not set']);
  });

  it('refuses a secret written in the file instead of env:NAME', () => {
    expect(violations('github: { app_id: 42, private_key: "-----BEGIN RSA PRIVATE KEY-----" }\n')).toEqual([
      'github.private_key: a reference `<source>:<path>` is expected (`env:NAME`), never a secret in clear in factory.yml',
    ]);
  });

  it('refuses an unknown key with its path', () => {
    expect(violations('limits: {}\nclaude: { runtime: claude-code, accounts: [{ name: x, token: env:CLAUDE_TOKEN_1 }], active: x, default_model: m, color: red }\n')).toEqual([
      'limits: unknown key',
      'claude.color: unknown key',
    ]);
  });

  it('names the required keys of a section that are missing or empty', () => {
    expect(violations('claude: { runtime: claude-code, accounts: [{ name: a, token: env:CLAUDE_TOKEN_1 }] }\ngithub: { app_id: 42, private_key: }\n')).toEqual([
      'github.private_key: required',
      'claude.active: required',
      'claude.default_model: required',
    ]);
  });

  it('does not blame the active account when the accounts themselves are malformed', () => {
    expect(violations('claude: { runtime: claude-code, accounts: [{ name: a, token: env:CLAUDE_TOKEN_1, extra: 1 }], active: a, default_model: m }\n')).toEqual([
      'claude.accounts: `[{ name, token }]` expected',
    ]);
  });

  it('refuses an env: reference whose name is not a variable name', () => {
    expect(violations('linear: { webhook_secret: "env:" }\ngithub: { app_id: 1, private_key: "env: GH_APP_KEY" }\n')).toEqual([
      'linear.webhook_secret: "env:" does not name a variable (`env:NAME`)',
      'github.private_key: "env: GH_APP_KEY" does not name a variable (`env:NAME`)',
    ]);
  });

  it('refuses an active account that is not declared', () => {
    expect(violations('claude: { runtime: claude-code, accounts: [{ name: a, token: env:CLAUDE_TOKEN_1 }], active: b, default_model: m }\n')).toEqual([
      'claude.active: "b" is not one of the declared accounts (a)',
    ]);
  });

  it('refuses a repository that is not org/name', () => {
    expect(violations('repos: [{ id: app, linear_team: ORC, github: Orchestrator }]\n')).toEqual(['repos[0].github: `<org>/<repo>` expected']);
  });

  describe('one list of repositories (ORC-480)', () => {
    const OLD = 'projects:\n  - { id: app, repo_path: /code/app, linear_team_key: ORC }\nrepos:\n  - { linear_team: ORC, github: org/app, env: { NODE_ENV: test } }\n';
    const REWRITE = /projects: replaced by repos \(ORC-480\), one entry per repository: `\{ id, github, linear_team, authz, preset, effects, env, secrets \}`\. .*rename linear_team_key to linear_team, replace repo_path by github: <owner>\/<name>.*env and secrets of the repos entry of its team and repository/;

    it('reads each entry whole: its id, repository, team, roles, kind and values', () => {
      const c = parseFactoryYml(
        'repos:\n  - id: app\n    github: org/app\n    linear_team: ORC\n    authz: { validators: [v1, v2], github_logins: { v1: octo } }\n    env: { NODE_ENV: test }\n  - { id: ghost, github: org/app, linear_team: ORC, preset: factory/fantome, effects: none }\n',
        ENV,
      );
      expect(c.repos).toEqual([
        { id: 'app', github: 'org/app', linearTeamKey: 'ORC', authz: { maintainers: [], validators: ['v1', 'v2'], githubLogins: { v1: 'octo' } }, env: { NODE_ENV: 'test' } },
        { id: 'ghost', github: 'org/app', linearTeamKey: 'ORC', preset: 'factory/fantome', effects: 'none' },
      ]);
    });

    it('refuses projects, saying how to rewrite it into repos, and nothing of the old repos entries', () => {
      const said = violations(OLD);
      expect(said).toHaveLength(1);
      expect(said[0]).toMatch(REWRITE);
    });

    it("refuses a target repository's repo_path, the daemon reading its own mirror", () => {
      expect(violations('repos: [{ id: app, github: org/app, linear_team: ORC, repo_path: /code/app }]\n')).toEqual([
        'repos[0].repo_path: no longer read (ORC-480): the daemon fetches the repository github names into a mirror of its own; delete it',
      ]);
    });

    // ORC-481: the knowledge base is a clone the daemon keeps, as the repositories' mirrors.
    it("refuses knowledge.repo_path, saying how to rewrite the section", () => {
      expect(violations('knowledge: { repo_path: /home/moi/kb }\n')).toEqual([
        'knowledge.repo_path: no longer read (ORC-481): the daemon keeps its own clone of the knowledge base under <FACTORY_HOME>/knowledge. ' +
          "Rewrite the section as `knowledge: { github: <owner>/<name> }`, the GitHub repository of that clone's origin, and install the GitHub App " +
          'on that repository with Contents: Read and write (it reads and pushes the notes with its token)',
      ]);
      expect(parseFactoryYml('knowledge: { github: org/notes }\n', ENV).knowledge).toEqual({ github: 'org/notes' });
    });

    it('refuses them on every read of the file: the instance keys, the claude section, validate\'s limits', () => {
      const home = mkdtempSync(join(tmpdir(), 'factory-yml-old-'));
      try {
        writeFileSync(join(home, 'factory.yml'), `budgets: { per_step_tokens: off }\n${OLD}`);
        expect(() => loadFactoryLimits(home)).toThrow(REWRITE);
        expect(() => parseInstanceKeys(readFileSync(join(home, 'factory.yml'), 'utf8'))).toThrow(REWRITE);
        expect(() => claudeAccountReader(home, {})()).toThrow(REWRITE);
        writeFileSync(join(home, 'factory.yml'), 'budgets: { per_step_tokens: off }\nknowledge: { repo_path: /kb }\n');
        expect(() => loadFactoryLimits(home)).toThrow(/knowledge\.repo_path: no longer read \(ORC-481\)/);
        expect(() => parseInstanceKeys(readFileSync(join(home, 'factory.yml'), 'utf8'))).toThrow(/knowledge\.repo_path: no longer read/);
      } finally {
        rmSync(home, { recursive: true, force: true });
      }
    });

    it('requires the id, the key of tickets and labels, once per entry', () => {
      expect(violations('repos: [{ github: org/app, linear_team: ORC }]\n').join()).toContain('repos[0].id');
      expect(violations('repos: [{ id: app, github: org/app, linear_team: ORC }, { id: app, github: org/site, linear_team: OPS }]\n')).toEqual(['repos[1].id: app is already the id of repos[0]']);
    });

    it("leaves out each entry's env and secrets from the instance keys, which a shell without the daemon's variables reads", () => {
      const yml = parseInstanceKeys('secret_sources: { vault: { kind: env } }\nrepos:\n  - { id: app, github: org/app, linear_team: ORC, env: { API: env:UNSET_HERE }, secrets: { T: vault:X } }\n');
      expect(yml.repos).toEqual([{ id: 'app', github: 'org/app', linearTeamKey: 'ORC' }]);
    });
  });

  it('reads the threshold of the full-read refusal (ORC-279)', () => {
    expect(parseFactoryYml('read_guard: { max_lines: 500 }', ENV).readGuard).toEqual({ maxLines: 500 });
    expect(parseFactoryYml('concurrency: 1', ENV).readGuard).toBeUndefined();
    expect(parseFactoryYml('read_guard: {}', ENV).readGuard).toBeUndefined();
  });

  it('refuses a threshold that is not a positive integer, and an unknown key of read_guard', () => {
    for (const bad of ['0', '-1', '1.5', 'beaucoup']) expect(violations(`read_guard: { max_lines: ${bad} }`).join()).toContain('read_guard.max_lines');
    expect(violations('read_guard: { lines: 500 }')).toContain('read_guard.lines: unknown key');
    expect(violations('read_guard: 500')).toContain('read_guard: an object is expected');
  });

  it('reads the caps of the reads that move a public counter, each defaulted on its own (ORC-370)', () => {
    expect(readCapsOf(parseFactoryYml('egress: { max_versions_per_package: 4, max_assets_per_repo: 2 }', ENV))).toEqual({ versionsPerPackage: 4, assetsPerRepo: 2 });
    expect(readCapsOf(parseFactoryYml('egress: { max_assets_per_repo: 2 }', ENV))).toEqual({ ...READ_CAPS, assetsPerRepo: 2 });
    expect(readCapsOf(undefined)).toEqual(READ_CAPS);
  });

  it('never turns the caps of the counted reads off: a positive integer, nothing else', () => {
    for (const bad of ['0', '-1', '1.5', 'off']) {
      expect(violations(`egress: { max_versions_per_package: ${bad} }`).join(), bad).toContain('egress.max_versions_per_package: a positive integer is expected; the cap cannot be turned off');
    }
    expect(violations('egress: off')).toContain('egress: an object is expected');
    expect(violations('egress: { versions: 3 }')).toContain('egress.versions: unknown key');
  });

  it('reads the definition of a serious defect the audit sheets count by, none by default (ORC-229)', () => {
    expect(parseFactoryYml('audit: { serious_defect: "Breaks a user flow or loses data" }', ENV).audit).toEqual({ seriousDefect: 'Breaks a user flow or loses data' });
    expect(parseFactoryYml('concurrency: 1', ENV).audit).toBeUndefined();
    expect(parseFactoryYml('audit: {}', ENV).audit).toBeUndefined();
  });

  it('refuses an empty definition, and an unknown key of audit (ORC-229)', () => {
    for (const bad of ['""', '"   "', '12']) expect(violations(`audit: { serious_defect: ${bad} }`).join()).toContain('audit.serious_defect');
    expect(violations('audit: { definition: x }')).toContain('audit.definition: unknown key');
  });

  it("reads the tools of each step, and hands them to the agent steps (ORC-383)", () => {
    const yml = parseFactoryYml('tools: { per_step: { build: [Read, Edit, Write], review: [Read] } }', ENV);
    expect(yml.tools).toEqual({ perStep: { build: ['Read', 'Edit', 'Write'], review: ['Read'] } });
    expect(stepSettings(yml)).toEqual({ tools: { perStep: { build: ['Read', 'Edit', 'Write'], review: ['Read'] } } });
    expect(parseFactoryYml('concurrency: 1', ENV).tools).toBeUndefined();
  });

  it('refuses tools that are not a list of names per step, and an unknown key of tools (ORC-383)', () => {
    expect(violations('tools: { per_step: { build: Read } }').join()).toContain('tools.per_step');
    expect(violations('tools: { per_step: { build: [""] } }').join()).toContain('tools.per_step');
    expect(violations('tools: { build: [Read] }')).toContain('tools.build: unknown key');
  });

  it('reads how a human message is acknowledged, a comment by default (ORC-380)', () => {
    expect(parseFactoryYml('acknowledge: reaction', ENV).acknowledge).toBe('reaction');
    expect(parseFactoryYml('acknowledge: comment', ENV).acknowledge).toBe('comment');
    expect(parseFactoryYml('concurrency: 1', ENV).acknowledge).toBeUndefined();
    expect(violations('acknowledge: emoji')).toEqual(['acknowledge: `comment` or `reaction` expected']);
  });

  it('reads the API key of the small model of messages as a server secret (ORC-445)', () => {
    const yml = parseFactoryYml('message_model: { api_key: env:MESSAGE_KEY }', { ...ENV, MESSAGE_KEY: 'sk-message' });
    expect(yml.messageModel).toEqual({ apiKey: 'sk-message' });
    expect(yml.secretRefs).toEqual({ 'message_model.api_key': { source: 'env', path: 'MESSAGE_KEY' } });
    expect(violations('message_model: { api_key: env:MESSAGE_KEY }')).toEqual(['message_model.api_key: the environment variable MESSAGE_KEY is not set']);
    expect(violations('message_model: { api_key: sk-in-clear }')).toEqual([expect.stringContaining('never a secret in clear')]);
    expect(violations('message_model: { key: env:MESSAGE_KEY }')).toEqual(['message_model.key: unknown key']);
  });

  it('reads the Linear status of each step and where the spec is published, SPEC_PUBLICATION for what is unset (ORC-382)', () => {
    expect(parseFactoryYml('statuses:\n  spec_draft: Spec\n  build: In Progress', ENV).statuses).toEqual({ spec_draft: 'Spec', build: 'In Progress' });
    expect(stepSettings(parseFactoryYml('statuses:\n  spec_draft: Spec', ENV))).toMatchObject({ statuses: { spec_draft: 'Spec' } });
    expect(violations('statuses:\n  spec_draft: ""')).toEqual(['statuses: `step: Linear status` expected']);
    expect(parseFactoryYml('spec:\n  publish: doc', ENV).spec).toEqual({ mode: 'doc' });
    expect(specPublicationOf(parseFactoryYml('spec:\n  threshold: 2000', ENV))).toEqual({ mode: 'comment+doc', threshold: 2000 });
    expect(specPublicationOf(undefined)).toEqual(SPEC_PUBLICATION);
    expect(violations('spec:\n  publish: page\n  threshold: 0\n  size: 1')).toEqual([
      'spec.size: unknown key',
      'spec.publish: `comment`, `comment+doc` or `doc` expected',
      'spec.threshold: a positive integer is expected: characters',
    ]);
  });

  it('hands the effort and the budgets to the agent steps, nothing without them (ORC-136)', () => {
    expect(stepSettings(undefined)).toEqual({});
    expect(stepSettings({ budgets: { maxTurns: { build: 10 } } })).toEqual({ budgets: { maxTurns: { build: 10 } } });
    const claude = { runtime: 'claude-code' as const, accounts: [], active: 'a', defaultModel: 'm', effort: { default: 'low' as const, perStep: { build: 'high' as const } } };
    expect(stepSettings({ claude })).toEqual({ effort: { default: 'low', perStep: { build: 'high' } } });
  });

  describe('the values of a repository (ORC-211)', () => {
    const env = { ...ENV, ORG_REGISTRY_TOKEN: 'registry-secret-1', API: 'https://api.exemple.com' };

    it('reads its variables, in clear or env:NAME, and its secrets as references, unread (ORC-308)', () => {
      const c = parseFactoryYml('repos:\n  - id: app\n    linear_team: ORC\n    github: org/app\n    env: { NODE_ENV: test, API_URL: env:API }\n    secrets: { REGISTRY_TOKEN: env:ORG_REGISTRY_TOKEN }\n', env);
      expect(c.repos).toEqual([{ id: 'app', linearTeamKey: 'ORC', github: 'org/app', env: { NODE_ENV: 'test', API_URL: 'https://api.exemple.com' }, secrets: { REGISTRY_TOKEN: { source: 'env', path: 'ORG_REGISTRY_TOKEN' } } }]);
    });

    it('refuses a secret written in the file', () => {
      expect(violations('repos: [{ id: app, linear_team: ORC, github: org/app, secrets: { REGISTRY_TOKEN: en-clair-123 } }]\n', env)).toEqual([
        'repos[0].secrets.REGISTRY_TOKEN: a reference `<source>:<path>` is expected (`env:NAME`), never a secret in clear in factory.yml',
      ]);
    });

    it('checks the syntax of a reference only: a variable not set is read, and refused, at the setup (ORC-308)', () => {
      expect(violations('repos: [{ id: app, linear_team: ORC, github: org/app, secrets: { REGISTRY_TOKEN: env:NOPE, SHORT: env:SHORT } }]\n', { ...env, SHORT: 'abc' })).toEqual([]);
      expect(violations('repos: [{ id: app, linear_team: ORC, github: org/app, secrets: { REGISTRY_TOKEN: "env:not a name" } }]\n', env)).toEqual([
        'repos[0].secrets.REGISTRY_TOKEN: "not a name" does not name a variable (`env:NAME`)',
      ]);
    });

    it('still resolves env:NAME of its variables at load', () => {
      expect(violations('repos: [{ id: app, linear_team: ORC, github: org/app, env: { API_URL: env:NOPE } }]\n', env).join()).toContain('NOPE');
    });
  });

  describe('secret_sources (ORC-308)', () => {
    const kinds = { ...SECRET_SOURCE_KINDS, fake: fakeSecretKind({}) };
    const parse = (yaml: string) => parseFactoryYml(yaml, ENV, kinds);
    const faults = (yaml: string): string[] => {
      try {
        parse(yaml);
        return [];
      } catch (err) {
        if (err instanceof FactoryYmlError) return err.violations;
        throw err;
      }
    };

    it('reads a declared source and the references to it', () => {
      const c = parse('secret_sources:\n  coffre: { kind: fake, name: coffre }\nrepos:\n  - id: app\n    linear_team: ENG\n    github: org/app\n    secrets:\n      NPM_TOKEN: env:NPM_TOKEN\n      DB_SEED_KEY: coffre:kv/app#seed_key\n');
      expect(c.secretSources).toEqual({ coffre: { kind: 'fake', options: { name: 'coffre' } } });
      expect(c.repos?.[0]?.secrets).toEqual({ NPM_TOKEN: { source: 'env', path: 'NPM_TOKEN' }, DB_SEED_KEY: { source: 'coffre', path: 'kv/app#seed_key' } });
    });

    it('refuses a reference to a source that is not declared, naming the path of its key', () => {
      expect(faults('repos:\n  - { id: app, linear_team: ENG, github: org/app, secrets: { DB_SEED_KEY: "coffre:kv/app#seed_key" } }\n')).toEqual([
        'repos[0].secrets.DB_SEED_KEY: its source is neither `env` nor declared under secret_sources',
      ]);
    });

    it('refuses a path its source does not accept, through its adapter', () => {
      expect(faults('secret_sources: { coffre: { kind: fake, name: coffre } }\nrepos:\n  - { id: app, linear_team: ENG, github: org/app, secrets: { K: "coffre:no-hash" } }\n')).toEqual([
        'repos[0].secrets.K: "no-hash" is not `<path>#<key>`',
      ]);
    });

    it('refuses an unknown adapter, a missing kind, options its adapter refuses, and a source named env', () => {
      expect(faults('secret_sources:\n  a: { kind: nope }\n  b: { name: x }\n  c: { kind: fake }\n  env: { kind: fake, name: x }\n  d: fake\n')).toEqual([
        'secret_sources.a.kind: no adapter nope (env, systemd-creds, file, sops, vault, fake)',
        'secret_sources.b.kind: required (env, systemd-creds, file, sops, vault, fake)',
        'secret_sources.c.name: required',
        'secret_sources.env: built in, it is not declared',
        'secret_sources.d: an object `{ kind, … }` is expected',
      ]);
    });

    it('refuses a declared source of an unknown adapter once, not again at each reference to it', () => {
      expect(faults('secret_sources: { coffre: { kind: nope } }\nrepos:\n  - { id: app, linear_team: ENG, github: org/app, secrets: { K: "coffre:kv/app#k" } }\n')).toEqual([
        'secret_sources.coffre.kind: no adapter nope (env, systemd-creds, file, sops, vault, fake)',
      ]);
    });

    it('skips a secret written without a value, as repos[].env does, and refuses an empty text', () => {
      const yml = parseFactoryYml('repos:\n  - { id: app, linear_team: ENG, github: org/app, secrets: { NPM_TOKEN: , K: env:NPM_TOKEN } }\n', ENV);
      expect(yml.repos![0]!.secrets).toEqual({ K: { source: 'env', path: 'NPM_TOKEN' } });
      expect(violations('repos:\n  - { id: app, linear_team: ENG, github: org/app, secrets: { NPM_TOKEN: "" } }\n')).toEqual(['repos[0].secrets.NPM_TOKEN: a non-empty text is expected']);
    });

    it('names the key of a source or a kind that only an object prototype holds, never a crash', () => {
      expect(violations('repos:\n  - { id: app, linear_team: ENG, github: org/app, secrets: { K: "constructor:foo" } }\n')).toEqual([
        'repos[0].secrets.K: its source is neither `env` nor declared under secret_sources',
      ]);
      expect(violations('secret_sources: { a: { kind: toString } }\n')).toEqual(['secret_sources.a.kind: no adapter toString (env, systemd-creds, file, sops, vault)']);
      expect(violations('secret_sources: { __proto__: { kind: env } }\nrepos:\n  - { id: app, linear_team: ENG, github: org/app, secrets: { K: "__proto__:FOO" } }\n')).toEqual([
        'secret_sources.__proto__: not a name a source can take',
        'repos[0].secrets.K: its source is neither `env` nor declared under secret_sources',
      ]);
    });

    it('knows env, systemd-creds, file, sops and vault by default, and checks a vault declaration through its adapter (ORC-418)', () => {
      expect(violations('secret_sources: { coffre: { kind: vault } }\n')).toEqual([
        'secret_sources.coffre.address: an https URL is expected (http on the loopback only)',
        'secret_sources.coffre.token: required, or token_file',
      ]);
    });

    it('refuses a source credential not written env:NAME: resolved and masked, never in clear in factory.yml (ORC-418)', () => {
      const env = { VAULT_TOKEN: 'hvs.from-env' };
      const yml = (token: string) => `secret_sources: { coffre: { kind: vault, address: "https://vault.example.com", token: "${token}" } }\n`;
      expect(violations(yml('hvs.in-clear'), env)).toEqual([`secret_sources.coffre.token: ${CREDENTIAL_ENV_ONLY}`]);
      // A reference of another source is no secret in clear, but a source's options are read from the environment alone.
      expect(violations(yml('creds:vault-token'), env)).toEqual([`secret_sources.coffre.token: ${CREDENTIAL_ENV_ONLY}`]);
      expect(parseFactoryYml(yml('env:VAULT_TOKEN'), env).secretSources?.['coffre']?.options['token']).toBe('hvs.from-env');
    });
  });

  describe('the server secrets by reference (ORC-398)', () => {
    const kinds = { ...SECRET_SOURCE_KINDS, fake: fakeSecretKind({}) };
    const SEALED = `secret_sources: { coffre: { kind: fake, name: coffre } }
github: { app_id: 42, private_key: "coffre:gh#key", webhook_secret: env:GH_WEBHOOK_SECRET }
linear: { client_secret: "coffre:lin#secret" }
claude: { runtime: claude-code, accounts: [{ name: a, token: "coffre:claude#a" }], active: a, default_model: m }
secrets_key: "coffre:factory#secrets_key"
`;
    const values = new Map([
      ['coffre:gh#key', PEM],
      ['coffre:lin#secret', 'lin-secret-sealed'],
      ['coffre:claude#a', 'tok-sealed'],
      ['coffre:factory#secrets_key', 'secrets-key-sealed-of-at-least-32-chars'],
    ]);
    const faults = (yaml: string, sealed?: ReadonlyMap<string, string>): string[] => {
      try {
        parseFactoryYml(yaml, ENV, kinds, sealed);
        return [];
      } catch (err) {
        if (err instanceof FactoryYmlError) return err.violations;
        throw err;
      }
    };

    it('takes the value read from its source for each reference, and keeps every reference by its key', () => {
      const c = parseFactoryYml(SEALED, ENV, kinds, values);
      expect(c.github).toEqual({ appId: '42', privateKey: PEM, webhookSecret: 'gh-webhook-secret-123' });
      expect(c.linear?.clientSecret).toBe('lin-secret-sealed');
      expect(c.claude?.accounts).toEqual([{ name: 'a', token: 'tok-sealed' }]);
      expect(c.secretsKey).toBe('secrets-key-sealed-of-at-least-32-chars');
      expect(c.secretRefs).toEqual({
        'github.private_key': { source: 'coffre', path: 'gh#key' },
        'github.webhook_secret': { source: 'env', path: 'GH_WEBHOOK_SECRET' },
        'linear.client_secret': { source: 'coffre', path: 'lin#secret' },
        'claude.accounts[0].token': { source: 'coffre', path: 'claude#a' },
        secrets_key: { source: 'coffre', path: 'factory#secrets_key' },
      });
    });

    it('deferred, leaves a reference unread without a fault: the first pass of the start', () => {
      const c = parseFactoryYml(SEALED, ENV, kinds, 'defer');
      expect(c.github).toBeUndefined();
      expect(c.secretsKey).toBeUndefined();
      expect(c.secretRefs?.['github.private_key']).toEqual({ source: 'coffre', path: 'gh#key' });
    });

    it('without the values, names each reference only the start reads', () => {
      expect(faults(SEALED)).toEqual([
        'linear.client_secret: coffre:lin#secret is read from its source at the daemon\'s start',
        'github.private_key: coffre:gh#key is read from its source at the daemon\'s start',
        'claude.accounts[0].token: coffre:claude#a is read from its source at the daemon\'s start',
        'secrets_key: coffre:factory#secrets_key is read from its source at the daemon\'s start',
      ]);
    });

    it('refuses a secrets_key too short to derive a key from', () => {
      expect(faults('secrets_key: env:CLAUDE_TOKEN_1\n')).toEqual(['secrets_key: at least 32 characters expected']);
    });

    it('refuses a reference to a source not declared, or a path its adapter refuses', () => {
      expect(faults('github: { app_id: 42, private_key: "vault:gh#key" }\nsecrets_key: "coffre:no-hash"\nsecret_sources: { coffre: { kind: fake, name: coffre } }\n', values)).toEqual([
        'github.private_key: its source is neither `env` nor declared under secret_sources',
        'secrets_key: "no-hash" is not `<path>#<key>`',
      ]);
    });

    it('resolves an option of a source written env:NAME, and names it when its variable is not set (point 5)', () => {
      const c = parseFactoryYml('secret_sources: { coffre: { kind: fake, name: env:CLAUDE_TOKEN_1 } }\n', ENV, kinds);
      expect(c.secretSources).toEqual({ coffre: { kind: 'fake', options: { name: 'tok-1' } } });
      expect(c.secretRefs).toEqual({ 'secret_sources.coffre.name': { source: 'env', path: 'CLAUDE_TOKEN_1' } });
      expect(faults('secret_sources: { coffre: { kind: fake, name: env:NOPE } }\n')).toEqual([
        'secret_sources.coffre.name: the environment variable NOPE is not set',
        'secret_sources.coffre.name: required',
      ]);
    });

    it('a Claude account read from a source is re-read with the values of the start; a new one waits for the next start', () => {
      const h = mkdtempSync(join(tmpdir(), 'factory-home-'));
      const yaml = SEALED.replace('fake', 'env').replace(', name: coffre', '').replace(/coffre:([a-z]+)#([a-z_]+)/g, 'coffre:SEALED_$1');
      writeFileSync(join(h, 'factory.yml'), yaml);
      const logs: string[] = [];
      const account = claudeAccountReader(h, ENV, (m) => logs.push(m), new Map([['coffre:SEALED_claude', 'tok-sealed']]));
      expect(account()).toEqual({ name: 'a', token: 'tok-sealed' });
      writeFileSync(join(h, 'factory.yml'), yaml.replace('[{ name: a, token: "coffre:SEALED_claude" }], active: a', '[{ name: a, token: "coffre:SEALED_claude" }, { name: b, token: "coffre:SEALED_b" }], active: b'));
      expect(account()).toEqual({ name: 'a', token: 'tok-sealed' });
      expect(logs).toEqual([
        'Warning: factory.yml: the Claude account is not read again, a stays active: invalid factory.yml:\n- claude.accounts[1].token: coffre:SEALED_b is read from its source at the daemon\'s start',
      ]);
    });
  });

  describe('the Claude token (ORC-337)', () => {
    it('trims the Claude token, and refuses one a header cannot carry, naming where it came from (ORC-337)', () => {
      expect(claudeToken('  sk-ant-oat01-abc\n', 'X')).toBe('sk-ant-oat01-abc');
      expect(claudeToken('   ', 'X')).toBeUndefined();
      expect(claudeToken(undefined, 'X')).toBeUndefined();
      for (const bad of ['sk-ant\r\nX-Injected: 1', 'a\nb', 'a\u0000b', 'a\u007fb']) expect(() => claudeToken(bad, 'CLAUDE_CODE_OAUTH_TOKEN'), JSON.stringify(bad)).toThrow(/^CLAUDE_CODE_OAUTH_TOKEN: the Claude token holds a character/);
      expect(activeClaudeToken(parseFactoryYml(EXAMPLE, { ...ENV, CLAUDE_TOKEN_1: 'tok-1\n' }))).toBe('tok-1');
    });

    it('gives the token of the active account, none without a claude section', () => {
      expect(activeClaudeToken(parseFactoryYml(EXAMPLE, ENV))).toBe('tok-1');
      expect(activeClaudeToken(parseFactoryYml(EXAMPLE.replace('active: compte-1', 'active: compte-2'), ENV))).toBe('tok-2');
      expect(activeClaudeToken(parseFactoryYml('concurrency: 1\n', ENV))).toBeUndefined();
      expect(activeClaudeToken(undefined)).toBeUndefined();
    });
  });

  it('is optional: no file in the home, no configuration', () => {
    expect(loadFactoryYml(mkdtempSync(join(tmpdir(), 'factory-home-')), ENV)).toBeUndefined();
  });

  it('is read from the home', () => {
    const home = mkdtempSync(join(tmpdir(), 'factory-home-'));
    writeFileSync(join(home, 'factory.yml'), 'concurrency: 2\n');
    expect(loadFactoryYml(home, ENV)).toEqual({ concurrency: 2 });
  });

  describe('command_timeout_minutes (ORC-529)', () => {
    it('reads a whole number of minutes, for the daemon and for the CLI alike', () => {
      expect(parseFactoryYml('command_timeout_minutes: 45\n').commandTimeoutMinutes).toBe(45);
      expect(commandTimeoutMsOf(parseFactoryYml('command_timeout_minutes: 45\n'))).toBe(45 * 60_000);
      const home = mkdtempSync(join(tmpdir(), 'factory-home-'));
      writeFileSync(join(home, 'factory.yml'), 'command_timeout_minutes: 45\n');
      expect(loadFactoryLimits(home)).toEqual({ commandTimeoutMinutes: 45 });
    });

    it('is 15 minutes when unset', () => {
      expect(commandTimeoutMsOf(parseFactoryYml('concurrency: 1\n'))).toBe(15 * 60_000);
      expect(commandTimeoutMsOf(undefined)).toBe(15 * 60_000);
    });

    it.each(['0', '-5', '1.5', 'twenty', '"20"', '1441', 'off'])('refuses %s, naming the key and what it takes', (value) => {
      expect(violations(`command_timeout_minutes: ${value}\n`)).toEqual(['command_timeout_minutes: a whole number of minutes from 1 to 1440 is expected']);
    });
  });

  it('gives factory validate its budgets, max_diff and tools alone, the secrets of the file left unresolved (ORC-216, ORC-381, ORC-383)', () => {
    const home = mkdtempSync(join(tmpdir(), 'factory-home-'));
    expect(loadFactoryLimits(home)).toEqual({});
    writeFileSync(join(home, 'factory.yml'), 'linear:\n  client_secret: env:NOT_IN_THIS_SHELL\nmax_diff: off\nbudgets:\n  per_ticket_tokens: 1000\n  per_step_tokens: { build: 10 }\ntools:\n  per_step: { build: [Read, Edit] }\n');
    expect(loadFactoryLimits(home)).toEqual({ maxDiff: 'off', budgets: { perTicketTokens: 1000, perStepTokens: { build: 10 } }, tools: { perStep: { build: ['Read', 'Edit'] } } });
    writeFileSync(join(home, 'factory.yml'), 'budgets:\n  per_ticket_tokens: -1\nmax_diff: { files: 30 }\n');
    // Both faults at once, as the daemon says them.
    expect(() => loadFactoryLimits(home)).toThrow(expect.objectContaining({ violations: [expect.stringContaining('budgets.per_ticket_tokens'), expect.stringContaining('max_diff')] }));
    writeFileSync(join(home, 'factory.yml'), 'linear: {}\n');
    expect(loadFactoryLimits(home)).toEqual({});
  });

  describe('the controls a server disables (ORC-381)', () => {
    const notOff = 'max_diff: only `off` exists here; without it, the baseline (15 files, 400 lines) applies, tightened by each repository';

    it('reads `max_diff: off`, and nothing else for max_diff', () => {
      expect(parseFactoryYml('max_diff: off\n').maxDiff).toBe('off');
      expect(violations('max_diff: { files: 30 }\n')).toEqual([notOff]);
      expect(violations('max_diff: false\n')).toEqual([notOff]);
    });

    it('reads `budgets: off` as every token cap off', () => {
      expect(parseFactoryYml('budgets: off\n').budgets).toEqual({ perStepTokens: 'off', perTicketTokens: 'off' });
      expect(violations('budgets: none\n')).toEqual(['budgets: an object is expected, or `off`']);
    });

    it('reads `off` per cap, the others kept', () => {
      expect(parseFactoryYml('budgets:\n  per_ticket_tokens: off\n  per_step_tokens: { build: 10 }\n  max_turns: { build: 5 }\n').budgets).toEqual({
        perTicketTokens: 'off',
        perStepTokens: { build: 10 },
        maxTurns: { build: 5 },
      });
      expect(parseFactoryYml('budgets:\n  per_step_tokens: off\n').budgets).toEqual({ perStepTokens: 'off' });
      expect(violations('budgets: { max_turns: off }\n')).toEqual(['budgets.max_turns: `step: positive integer` expected']);
    });

    it('names each disabled control, none by default', () => {
      expect(disabledControls(undefined)).toEqual([]);
      expect(disabledControls({ budgets: { perTicketTokens: 10 } })).toEqual([]);
      expect(disabledControls({ maxDiff: 'off', budgets: { perStepTokens: 'off', perTicketTokens: 'off' } })).toEqual(['max_diff', 'budgets.per_step_tokens', 'budgets.per_ticket_tokens']);
      expect(disabledControls({ budgets: { perTicketTokens: 'off' } })).toEqual(['budgets.per_ticket_tokens']);
    });

    it('hands no per-step cap to the agent steps when it is off', () => {
      expect(stepSettings({ budgets: { perStepTokens: 'off', maxTurns: { build: 10 } } })).toEqual({ budgets: { maxTurns: { build: 10 } } });
    });

    it('gives the daemon no ticket cap when it is off: no run is stopped for it', () => {
      expect(ticketCapOf({ budgets: { perTicketTokens: 'off' } })).toBeUndefined();
      expect(ticketCapOf({ budgets: { perTicketTokens: 1000 } })).toBe(1000);
      expect(ticketCapOf(undefined)).toBeUndefined();
    });
  });

  describe('the Claude account runs use (ORC-215)', () => {
    const home = () => {
      const h = mkdtempSync(join(tmpdir(), 'factory-home-'));
      writeFileSync(join(h, 'factory.yml'), EXAMPLE);
      return h;
    };

    it('takes a change of `active` at the next read, without a restart', () => {
      const h = home();
      const account = claudeAccountReader(h, ENV);
      expect(account()).toEqual({ name: 'compte-1', token: 'tok-1' });
      writeFileSync(join(h, 'factory.yml'), EXAMPLE.replace('active: compte-1', 'active: compte-2'));
      expect(account()).toEqual({ name: 'compte-2', token: 'tok-2' });
    });

    it("without an active account, the daemon's CLAUDE_CODE_OAUTH_TOKEN, under no name", () => {
      const h = mkdtempSync(join(tmpdir(), 'factory-home-'));
      expect(claudeAccountReader(h, { CLAUDE_CODE_OAUTH_TOKEN: ' tok-d\n' })()).toEqual({ token: 'tok-d' });
      expect(claudeAccountReader(h, {})()).toEqual({});
    });

    it('re-reads the claude section alone: a fault elsewhere in the file does not stop a switch', () => {
      const h = home();
      const account = claudeAccountReader(h, ENV);
      writeFileSync(join(h, 'factory.yml'), EXAMPLE.replace('active: compte-1', 'active: compte-2').replace('concurrency: 1', 'concurrency: -1'));
      expect(account()).toEqual({ name: 'compte-2', token: 'tok-2' });
    });

    it('refuses a faulty file at the first read, as the start does; later, keeps the last account and logs once', () => {
      const h = home();
      const logs: string[] = [];
      const account = claudeAccountReader(h, ENV, (m) => logs.push(m));
      writeFileSync(join(h, 'factory.yml'), EXAMPLE.replace('active: compte-1', 'active: compte-3'));
      expect(account()).toEqual({ name: 'compte-1', token: 'tok-1' });
      expect(account()).toEqual({ name: 'compte-1', token: 'tok-1' });
      expect(logs).toEqual(['Warning: factory.yml: the Claude account is not read again, compte-1 stays active: invalid factory.yml:\n- claude.active: "compte-3" is not one of the declared accounts (compte-1, compte-2)']);
      expect(() => claudeAccountReader(h, ENV)).toThrow(FactoryYmlError);
    });

    it('keeps the last account while the file is gone, as an editor saving it leaves it, and logs it once', () => {
      const h = home();
      const logs: string[] = [];
      const account = claudeAccountReader(h, { ...ENV, CLAUDE_CODE_OAUTH_TOKEN: 'tok-d' }, (m) => logs.push(m));
      rmSync(join(h, 'factory.yml'));
      expect(account()).toEqual({ name: 'compte-1', token: 'tok-1' });
      expect(account()).toEqual({ name: 'compte-1', token: 'tok-1' });
      expect(logs).toEqual(['Warning: factory.yml: the Claude account is not read again, compte-1 stays active: the file is gone']);
      writeFileSync(join(h, 'factory.yml'), EXAMPLE.replace('active: compte-1', 'active: compte-2'));
      expect(account()).toEqual({ name: 'compte-2', token: 'tok-2' });
    });
  });
});

describe('the labels a repository requires to start a ticket (ORC-509)', () => {
  const repo = (line: string) => `repos:\n  - id: app\n    github: org/app\n    linear_team: ORC\n    ${line}\n`;

  it('reads them on the entry of the repository, their surrounding spaces dropped', () => {
    expect(parseFactoryYml(repo("required_labels: [Ready, ' No design ']"), {}).repos?.[0]).toMatchObject({ requiredLabels: ['Ready', 'No design'] });
  });

  it('leaves an entry without the option as it is', () => {
    expect(parseFactoryYml(repo('effects: none'), {}).repos?.[0]).not.toHaveProperty('requiredLabels');
  });

  it.each(['required_labels: Ready', 'required_labels: []', "required_labels: ['  ']", 'required_labels: [1]', 'required_labels:'])('refuses `%s`, naming the key', (line) => {
    expect(() => parseFactoryYml(repo(line), {})).toThrow(/repos\[0\]\.required_labels/);
  });
});

describe('the labels a repository requires to merge (ORC-510)', () => {
  const repo = (line: string) => `repos:\n  - id: app\n    github: org/app\n    linear_team: ORC\n    ${line}\n`;

  it('reads them on the entry of the repository, their surrounding spaces dropped', () => {
    expect(parseFactoryYml(repo("required_merge_labels: [Reviewed, ' No review ']"), {}).repos?.[0]).toMatchObject({ requiredMergeLabels: ['Reviewed', 'No review'] });
  });

  it('leaves an entry without the option as it is', () => {
    expect(parseFactoryYml(repo('effects: none'), {}).repos?.[0]).not.toHaveProperty('requiredMergeLabels');
  });

  it.each(['required_merge_labels: Reviewed', 'required_merge_labels: []', "required_merge_labels: ['  ']", 'required_merge_labels: [1]', 'required_merge_labels:'])('refuses `%s`, naming the key', (line) => {
    expect(() => parseFactoryYml(repo(line), {})).toThrow(/repos\[0\]\.required_merge_labels/);
  });
});

describe('the workflows a repository excepts from the refusal of doctor (ORC-514)', () => {
  const repo = (line: string) => `repos:\n  - id: app\n    github: org/app\n    linear_team: ORC\n    ${line}\n`;
  const exceptions = (...entries: string[]) => repo(`workflow_exceptions: [${entries.join(', ')}]`);

  it('reads them on the entry of the repository, their surrounding spaces dropped', () => {
    const text = exceptions("{ workflow: ' .github/workflows/preview.yml ', reason: ' Deploys a preview ' }", '{ workflow: .github/workflows/docs.yaml, reason: Publishes the docs }');
    expect(parseFactoryYml(text, {}).repos?.[0]).toMatchObject({
      workflowExceptions: [
        { workflow: '.github/workflows/preview.yml', reason: 'Deploys a preview' },
        { workflow: '.github/workflows/docs.yaml', reason: 'Publishes the docs' },
      ],
    });
  });

  it('takes the extension in any case, as doctor lists the files', () => {
    expect(parseFactoryYml(exceptions('{ workflow: .github/workflows/preview.YML, reason: Why }'), {}).repos?.[0]?.workflowExceptions).toHaveLength(1);
  });

  it('leaves an entry without the option as it is', () => {
    expect(parseFactoryYml(repo('effects: none'), {}).repos?.[0]).not.toHaveProperty('workflowExceptions');
  });

  it.each(['{ workflow: .github/workflows/ci.yml }', '{ workflow: .github/workflows/ci.yml, reason: }', "{ workflow: .github/workflows/ci.yml, reason: '  ' }"])('refuses `%s`, an exception without a reason', (entry) => {
    expect(() => parseFactoryYml(exceptions(entry), {})).toThrow(/repos\[0\]\.workflow_exceptions\[0\]\.reason/);
  });

  it.each(["'.github/workflows/*.yml'", "'.github/workflows/preview-?.yml'", 'preview.yml', '.github/workflows/preview', '.github/workflows/sub/preview.yml', "''"])(
    'refuses the workflow %s: one file, never a pattern',
    (path) => {
      expect(() => parseFactoryYml(exceptions(`{ workflow: ${path}, reason: Why }`), {})).toThrow(/repos\[0\]\.workflow_exceptions\[0\]\.workflow/);
    },
  );

  it('refuses two exceptions for one workflow', () => {
    const entry = '{ workflow: .github/workflows/ci.yml, reason: Why }';
    expect(() => parseFactoryYml(exceptions(entry, entry), {})).toThrow(/repos\[0\]\.workflow_exceptions\[1\]\.workflow/);
  });

  it.each(['workflow_exceptions: []', 'workflow_exceptions:', 'workflow_exceptions: .github/workflows/ci.yml', 'workflow_exceptions: [{ workflow: .github/workflows/ci.yml, reason: Why, job: test }]'])(
    'refuses `%s`, naming the key',
    (line) => {
      expect(() => parseFactoryYml(repo(line), {})).toThrow(/repos\[0\]\.workflow_exceptions/);
    },
  );
});

describe('who may sign in to the dashboard (ORC-399)', () => {
  const GH = 'github: { app_id: env:GH_APP_ID, private_key: env:GH_APP_KEY, client_id: Iv1.abc, client_secret: env:GH_APP_CLIENT_SECRET }\n';
  const env = { ...ENV, GH_APP_CLIENT_SECRET: 'client-secret-123' };

  it("reads the App's OAuth client, its secret from the environment, and the logins, org and team let in", () => {
    const c = parseFactoryYml(`${GH}dashboard: { logins: [armand, LilianPe], org: acme, team: acme/factory-ops }\n`, env);
    expect(c.github).toEqual({ appId: '42', privateKey: PEM, clientId: 'Iv1.abc', clientSecret: 'client-secret-123' });
    expect(c.dashboard).toEqual({ logins: ['armand', 'LilianPe'], org: 'acme', team: 'acme/factory-ops' });
    expect(parseFactoryYml('dashboard: { org: acme }\n', env).dashboard).toEqual({ logins: [], org: 'acme' });
  });

  it('refuses the client secret in clear, a dashboard that lets nobody in, and names that are not GitHub logins, orgs or teams', () => {
    expect(violations('github: { app_id: 1, private_key: env:GH_APP_KEY, client_secret: plain }\n')).toEqual(['github.client_secret: a reference `<source>:<path>` is expected (`env:NAME`), never a secret in clear in factory.yml']);
    expect(violations('dashboard: {}\n')).toEqual(['dashboard: name the logins, the org or the team let in']);
    expect(violations('dashboard: { logins: [] }\n')).toEqual(['dashboard: name the logins, the org or the team let in']);
    expect(violations('dashboard: { logins: ["a b"], org: "acme/x", team: acme, extra: 1 }\n')).toEqual([
      'dashboard.extra: unknown key',
      'dashboard.logins: GitHub logins expected',
      'dashboard.org: a GitHub org expected',
      'dashboard.team: `<org>/<team-slug>` expected',
    ]);
  });
});
