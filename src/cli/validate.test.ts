import { chmodSync, mkdirSync, mkdtempSync, renameSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { FactoryYmlError, loadFactoryLimits, type FactoryLimits, type FactoryYml } from '../config/factory-yml.js';
import { factoryDefault } from '../presets/factory-default.js';
import { isAgentStep } from '../presets/preset.js';
import { stepTools } from '../presets/tools.js';
import { runValidateCommand } from './validate.js';

const AGENTS = factoryDefault.steps.filter(isAgentStep).map((s) => s.id);
/** factory.yml's budgets whose worst case on factory/default is its ticket cap exactly: 44 attempts of 1,000 tokens. */
const budgeted = (perTicketTokens = 44_000): FactoryYml => ({ budgets: { perStepTokens: Object.fromEntries(AGENTS.map((s) => [s, 1_000])), perTicketTokens } });
const WITHIN = 'Worst case of factory/default: 44000 tokens and 4050 turns per ticket, within budgets.per_ticket_tokens 44000.';
/** What it shows of the default tools of each agent step (ORC-383). */
const TOOLS = ['Tools of each agent step of factory/default:', ...factoryDefault.steps.filter(isAgentStep).map((s) => `- ${s.id}: ${stepTools(s).join(', ')}`)];
/** What it shows of the preset's models (ORC-538), after the tools. */
const MODELS = ['Models of each step of factory/default:', '- intake: sonnet', '- spec_draft: sonnet', '- tests: sonnet', '- build: sonnet', '- review: opus', '- fix: sonnet', '- rebase: sonnet', '- ask: sonnet'];

function repo(config?: string): string {
  const dir = mkdtempSync(join(tmpdir(), 'factory-validate-'));
  if (config !== undefined) {
    mkdirSync(join(dir, '.factory'));
    writeFileSync(join(dir, '.factory/config.yml'), config);
  }
  return dir;
}

function run(checkout: string, yml: FactoryLimits | undefined = budgeted()): { code: number; out: string[] } {
  const out: string[] = [];
  return { code: runValidateCommand({ checkout, out: (l) => out.push(l), factoryYml: () => yml }), out };
}

describe('factory validate (ORC-209)', () => {
  it('accepts a valid configuration', () => {
    const { code, out } = run(repo('commands: { test: npm test }\n'));
    expect(code).toBe(0);
    expect(out.join('\n')).toContain('.factory/config.yml valid');
  });

  it('warns of a sensitive path that names nothing, without refusing the file (ORC-338)', () => {
    const { code, out } = run(repo('sensitive_paths: [infra, "../x"]\n'));
    expect(code).toBe(0);
    expect(out).toEqual([
      '.factory/config.yml valid: it only adds checks or prohibitions to the baseline.',
      'Warning, ignored entries (a branch that took untrusted content is refused until they are fixed):',
      '- sensitive_paths[1]: "../x": a path from the repository root is expected (no drive, no `..`, no absolute path in a brace)',
      ...TOOLS, ...MODELS,
      WITHIN,
    ]);
  });

  it('refuses a configuration that takes from the socle, one line per violation', () => {
    const { code, out } = run(repo('network: { level: full }\nmax_diff: { files: 99 }\n'));
    expect(code).toBe(1);
    expect(out).toEqual([
      '.factory/config.yml refused:',
      '- network.level: `full` is reserved for `setup`, never for the agent',
      '- max_diff.files = 99 exceeds the baseline 15: the repository configuration can only tighten `max_diff`.',
    ]);
  });

  it('accepts a preview command, and refuses an empty one (ORC-397)', () => {
    expect(run(repo('preview: npm run dev\n')).code).toBe(0);
    expect(run(repo('preview: ""\n'))).toEqual({ code: 1, out: ['.factory/config.yml refused:', '- preview: a command is expected'] });
  });

  it('refuses a config.yaml, which the factory would never read', () => {
    const dir = repo();
    mkdirSync(join(dir, '.factory'));
    writeFileSync(join(dir, '.factory/config.yaml'), 'network: { level: full }\n');
    const { code, out } = run(dir);
    expect(code).toBe(1);
    expect(out.join('\n')).toContain('.factory/config.yaml: rename it to .factory/config.yml');
  });

  it('reports an unreadable file as a violation, not a crash', () => {
    const dir = repo();
    mkdirSync(join(dir, '.factory/config.yml'), { recursive: true });
    const { code, out } = run(dir);
    expect(code).toBe(1);
    expect(out[1]).toMatch(/^- unreadable: /);
  });

  it('reports a .factory it cannot look into as unreadable, not a crash', () => {
    // A loop on the way to .factory (ELOOP).
    const loop = repo();
    symlinkSync('self', join(loop, 'self'));
    const looped = run(join(loop, 'self'));
    expect(looped.code).toBe(1);
    expect(looped.out).toEqual(['.factory/config.yml refused:', expect.stringMatching(/^- unreadable: .*ELOOP/)]);
    // A .factory that cannot be searched (EACCES); root reads it all the same.
    if (process.getuid?.() === 0) return;
    const locked = repo('commands: { test: npm test }\n');
    chmodSync(join(locked, '.factory'), 0o000);
    try {
      const denied = run(locked);
      expect(denied.code).toBe(1);
      expect(denied.out).toEqual(['.factory/config.yml refused:', expect.stringMatching(/^- unreadable: .*EACCES/)]);
    } finally {
      chmodSync(join(locked, '.factory'), 0o755);
    }
  });

  it('refuses a link, at .factory or at its file, as the launch does: git reads nothing through it', () => {
    const file = repo('commands: { test: npm test }\n');
    renameSync(join(file, '.factory/config.yml'), join(file, 'factory.yml'));
    symlinkSync('../factory.yml', join(file, '.factory/config.yml'));
    expect(run(file)).toEqual({ code: 1, out: ['.factory/config.yml refused:', '- .factory/config.yml: a file is expected, not a symbolic link'] });
    const dir = repo('commands: { test: npm test }\n');
    renameSync(join(dir, '.factory'), join(dir, 'ci'));
    symlinkSync('ci', join(dir, '.factory'));
    expect(run(dir)).toEqual({ code: 1, out: ['.factory/config.yml refused:', '- .factory: a folder is expected, not a symbolic link or a file'] });
  });

  it('refuses a dangling link too, at .factory or at its file: the launch refuses it all the same', () => {
    const file = repo('commands: { test: npm test }\n');
    renameSync(join(file, '.factory/config.yml'), join(file, 'gone.yml'));
    symlinkSync('../missing.yml', join(file, '.factory/config.yml'));
    expect(run(file)).toEqual({ code: 1, out: ['.factory/config.yml refused:', '- .factory/config.yml: a file is expected, not a symbolic link'] });
    const dir = repo();
    symlinkSync('missing', join(dir, '.factory'));
    expect(run(dir)).toEqual({ code: 1, out: ['.factory/config.yml refused:', '- .factory: a folder is expected, not a symbolic link or a file'] });
  });

  it('refuses an option where the repository path goes', () => {
    const out: string[] = [];
    expect(runValidateCommand({ checkout: '--json', out: (l) => out.push(l), factoryYml: () => undefined })).toBe(1);
    expect(out).toEqual(['Usage: factory validate [repo] (no options)']);
  });

  it('says the socle applies when the repository has no file', () => {
    const { code, out } = run(repo());
    expect(code).toBe(0);
    expect(out.join('\n')).toContain('no .factory/config.yml');
  });
});

describe('factory validate: the worst case of the preset (ORC-216)', () => {
  it('computes it in tokens and in turns, and accepts it within the ticket cap', () => {
    const { code, out } = run(repo('commands: { test: npm test }\n'));
    expect(code).toBe(0);
    expect(out.at(-1)).toBe(WITHIN);
    expect(run(repo()).out.at(-1)).toBe(WITHIN);
  });

  it('refuses a preset whose worst case exceeds the ticket cap', () => {
    expect(run(repo(), budgeted(43_999))).toEqual({
      code: 1,
      out: ['no .factory/config.yml: the factory/default baseline applies as is.', ...TOOLS, ...MODELS, 'Budgets of factory/default refused:', "- worst case 44000 tokens per ticket exceeds budgets.per_ticket_tokens 43999: lower a step's per_step_tokens or a counter of factory/default"],
    });
  });

  it("takes the repository's per_ticket_tokens, which only lowers the cap", () => {
    const lowered = run(repo('budgets: { per_ticket_tokens: 20000 }\n'));
    expect(lowered.code).toBe(1);
    expect(lowered.out.at(-1)).toContain('exceeds budgets.per_ticket_tokens 20000');
    const raised = run(repo('budgets: { per_ticket_tokens: 90000 }\n'), budgeted(20_000));
    expect(raised.code).toBe(1);
    expect(raised.out.at(-1)).toContain('exceeds budgets.per_ticket_tokens 20000');
  });

  it('refuses while the caps are still to set, rather than passing', () => {
    const { code, out } = run(repo(), {});
    expect(code).toBe(1);
    expect(out.slice(1 + TOOLS.length + MODELS.length)).toEqual([
      'Budgets of factory/default refused:',
      ...AGENTS.map((s) => `- budgets.per_step_tokens.${s}: not set; the worst case of factory/default has no bound without it`),
      '- budgets.per_ticket_tokens: not set; the worst case of factory/default has no bound without it',
    ]);
  });

  describe('a control disabled in factory.yml (ORC-381)', () => {
    const steps = budgeted().budgets!.perStepTokens;

    it('says so, and still validates the rest', () => {
      expect(run(repo(), { ...budgeted(), maxDiff: 'off' })).toEqual({
        code: 0,
        out: ['no .factory/config.yml: the factory/default baseline applies as is.', 'Disabled in factory.yml: max_diff.', ...TOOLS, ...MODELS, WITHIN],
      });
    });

    it('takes no ticket cap under `per_ticket_tokens: off`, but the repository may still set one', () => {
      expect(run(repo(), { budgets: { perStepTokens: steps, perTicketTokens: 'off' } })).toEqual({
        code: 0,
        out: [
          'no .factory/config.yml: the factory/default baseline applies as is.',
          'Disabled in factory.yml: budgets.per_ticket_tokens.',
          ...TOOLS, ...MODELS,
          'Worst case of factory/default: 44000 tokens and 4050 turns per ticket, under no ticket cap.',
        ],
      });
      const lowered = run(repo('budgets: { per_ticket_tokens: 20000 }\n'), { budgets: { perStepTokens: steps, perTicketTokens: 'off' } });
      expect(lowered.code).toBe(1);
      expect(lowered.out.at(-1)).toContain('exceeds budgets.per_ticket_tokens 20000');
    });

    it('computes no worst case in tokens under `budgets: off`', () => {
      expect(run(repo(), { maxDiff: 'off', budgets: { perStepTokens: 'off', perTicketTokens: 'off' } })).toEqual({
        code: 0,
        out: [
          'no .factory/config.yml: the factory/default baseline applies as is.',
          'Disabled in factory.yml: max_diff, budgets.per_step_tokens, budgets.per_ticket_tokens.',
          ...TOOLS, ...MODELS,
          'No worst case of factory/default in tokens: budgets.per_step_tokens is disabled.',
        ],
      });
    });
  });

  it('refuses an invalid factory.yml, one line per violation', () => {
    const out: string[] = [];
    const code = runValidateCommand({ checkout: repo(), out: (l) => out.push(l), factoryYml: () => { throw new FactoryYmlError(['budgets.per_ticket_tokens: a positive integer is expected']); } });
    expect(code).toBe(1);
    expect(out.slice(1)).toEqual(['factory.yml refused:', '- budgets.per_ticket_tokens: a positive integer is expected']);
  });

  it('refuses a factory.yml that still lists projects, as it reads it, saying how to rewrite it into repos (ORC-480)', () => {
    const home = mkdtempSync(join(tmpdir(), 'factory-validate-home-'));
    writeFileSync(join(home, 'factory.yml'), 'budgets: { per_step_tokens: off, per_ticket_tokens: 1000 }\nprojects:\n  - { id: app, repo_path: /repo, linear_team_key: APP }\n');
    const out: string[] = [];
    expect(runValidateCommand({ checkout: repo(), out: (l) => out.push(l), factoryYml: () => loadFactoryLimits(home) })).toBe(1);
    expect(out.slice(1)).toEqual(['factory.yml refused:', expect.stringMatching(/^- projects: replaced by repos \(ORC-480\), one entry per repository/)]);
  });

  it('refuses knowledge.repo_path, saying how to rewrite the section (ORC-481)', () => {
    const home = mkdtempSync(join(tmpdir(), 'factory-validate-home-'));
    writeFileSync(join(home, 'factory.yml'), 'budgets: { per_step_tokens: off, per_ticket_tokens: 1000 }\nknowledge:\n  repo_path: /home/moi/kb\n');
    const out: string[] = [];
    expect(runValidateCommand({ checkout: repo(), out: (l) => out.push(l), factoryYml: () => loadFactoryLimits(home) })).toBe(1);
    expect(out.slice(1)).toEqual(['factory.yml refused:', expect.stringMatching(/^- knowledge\.repo_path: no longer read \(ORC-481\).*`knowledge: \{ github: <owner>\/<name> \}`/)]);
  });

  it('refuses a factory.yml it cannot read, as unreadable, not a crash', () => {
    const out: string[] = [];
    const code = runValidateCommand({ checkout: repo(), out: (l) => out.push(l), factoryYml: () => { throw Object.assign(new Error('EACCES: permission denied'), { code: 'EACCES' }); } });
    expect(code).toBe(1);
    expect(out.slice(1)).toEqual(['factory.yml refused:', '- unreadable: EACCES: permission denied']);
  });
});

describe('factory validate: the tools of each step (ORC-383)', () => {
  it("shows each agent step's tools: read for the steps that read, write for the steps that write", () => {
    const { code, out } = run(repo());
    expect(code).toBe(0);
    expect(out).toContain('- review: Read, Grep, Glob');
    expect(out).toContain('- spec_draft: Read, Grep, Glob');
    expect(out).toContainEqual(expect.stringMatching(/^- build: Read, Grep, Glob, Edit, Write, .*Bash/));
  });

  it("shows factory.yml's tools narrowed by the repository's, and warns of a tool the repository names that factory.yml does not give", () => {
    const yml = { ...budgeted(), tools: { perStep: { build: ['Read', 'Grep', 'Edit', 'Bash'] } } };
    const { code, out } = run(repo('tools: { per_step: { build: [Read, Edit, Write] } }\n'), yml);
    expect(code).toBe(0);
    expect(out).toContain('- build: Read, Edit');
    expect(out).toContain('Warning, tools the repository names that factory.yml does not give the step (ignored):');
    expect(out).toContain('- tools.per_step.build: Write');
  });

  it('refuses a factory.yml that gives a step more than it may have, as the daemon does', () => {
    const { code, out } = run(repo(), { ...budgeted(), tools: { perStep: { review: ['Read', 'Edit'] } } });
    expect(code).toBe(1);
    expect(out.slice(1)).toEqual(['factory.yml refused:', expect.stringMatching(/^- tools\.per_step\.review: Edit: .*read-only/)]);
  });

  it('refuses a repository file that adds a write tool to review', () => {
    const { code, out } = run(repo('tools: { per_step: { review: [Read, Bash] } }\n'));
    expect(code).toBe(1);
    expect(out).toEqual(['.factory/config.yml refused:', expect.stringMatching(/^- tools\.per_step\.review: Bash: /)]);
  });
});

describe('factory validate, the models (ORC-538)', () => {
  const claude = (defaultModel: string, perStep?: Record<string, string>): FactoryLimits => ({ ...budgeted(), models: { default: defaultModel, perStep } });

  it('shows the model of each step, without a warning when the review keeps its own', () => {
    const { code, out } = run(repo(), claude('m-default', { review: 'claude-opus-5-5' }));
    expect(code).toBe(0);
    expect(out).toContain('Models of each step of factory/default:');
    expect(out).toContain('- build: m-default');
    expect(out).toContain('- review: claude-opus-5-5');
    expect(out).toContain('- ask: m-default');
    expect(out.join('\n')).not.toContain('Warning: factory.yml: claude.default_model');
  });

  it("shows the preset's models without a claude section", () => {
    const { out } = run(repo());
    expect(out).toContain('- review: opus');
    expect(out).toContain('- build: sonnet');
  });

  it('warns when default_model takes the review off its preset model', () => {
    const { code, out } = run(repo(), claude('claude-sonnet-5-5'));
    expect(code).toBe(0);
    expect(out.join('\n')).toContain('Warning: factory.yml: claude.default_model (claude-sonnet-5-5)');
  });

  it('refuses a step the preset does not have', () => {
    const { code, out } = run(repo(), claude('m', { reviw: 'm' }));
    expect(code).toBe(1);
    expect(out).toContain('- claude.per_step.reviw: not an agent step of factory/default');
  });

  it("refuses an effort for a step the preset does not have, read from factory.yml", () => {
    const home = mkdtempSync(join(tmpdir(), 'factory-home-'));
    writeFileSync(join(home, 'factory.yml'), 'claude: { runtime: claude-code, default_model: m, effort: { default: medium, per_step: { reviw: high } }, active: a, accounts: [{ name: a, token: env:UNSET_CLAUDE_TOKEN }] }\n');
    const out: string[] = [];
    expect(runValidateCommand({ checkout: repo(), out: (l) => out.push(l), factoryYml: () => loadFactoryLimits(home) })).toBe(1);
    expect(out).toContain('- claude.effort.per_step.reviw: not an agent step of factory/default');
  });

  it("reads them from factory.yml without its accounts' secrets", () => {
    const home = mkdtempSync(join(tmpdir(), 'factory-home-'));
    writeFileSync(join(home, 'factory.yml'), 'claude: { runtime: claude-code, default_model: m, per_step: { review: r }, active: a, accounts: [{ name: a, token: env:UNSET_CLAUDE_TOKEN }] }\n');
    expect(loadFactoryLimits(home).models).toEqual({ default: 'm', perStep: { review: 'r' } });
  });
});
