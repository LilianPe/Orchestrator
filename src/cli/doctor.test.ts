import { generateKeyPairSync } from 'node:crypto';
import { appendFileSync, chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { Exec } from '../adapters/exec.js';
import type { BranchProtection, EnvironmentProtection, Installation, WorkflowSource } from '../adapters/forge/github-app-api.js';
import { UnreadableAnswerError, type HttpClient, type HttpRequest } from '../adapters/forge/github-app.js';
import type { BranchNaming } from '../core/naming.js';
import { missingTestCommand } from '../config/repo-config.js';
import { checkHost, nodeWarnings, runDoctor, runDoctorCommand, type DoctorApi, type HostReport, type WorkflowReport } from './doctor.js';
import type { WorkflowException } from '../config/factory-yml.js';
import { GITHUB_APP_PERMISSIONS } from './init.js';
import { startFactory } from '../app/bootstrap.js';
import { MemoryStore } from '../store/memory-store.js';
import { OLD_DATABASES, oldDatabaseWarnings } from '../store/old-databases.js';
import { oldInstanceFileWarnings, saveInstance, saveSecrets, type InstanceConfig } from '../config/instance.js';

interface FakeOptions {
  failWorkflows?: boolean;
  failEnvironments?: boolean;
  failProtection?: boolean;
  protection?: BranchProtection;
  failInstallation?: 'network' | 'unreadable';
  permissions?: Record<string, string>;
  /** The installation's permissions on the knowledge base's repository, `acme/notes` (ORC-481), or why GitHub gave none. */
  knowledge?: Record<string, string> | Error;
  /** The id of the installation covering the target repository, 42 without it (ORC-489). */
  installationId?: number;
  /** The id of the installation covering `acme/notes`, 42 without it (ORC-489). */
  knowledgeInstallationId?: number;
}

/** The permissions the manifest asks for (docs/github-app-manifest.json): what a conforming installation holds. */
const MANIFEST_PERMISSIONS: Record<string, string> = GITHUB_APP_PERMISSIONS;

class FakeApi implements DoctorApi {
  workflowCalls = 0;
  environmentCalls = 0;

  constructor(
    private readonly workflows: WorkflowSource[],
    private readonly environments: EnvironmentProtection[] = [],
    private readonly options: FakeOptions = {},
  ) {}

  async listWorkflows(): Promise<WorkflowSource[]> {
    this.workflowCalls++;
    if (this.options.failWorkflows) throw new Error('403 Resource not accessible');
    return this.workflows;
  }

  async listEnvironments(): Promise<EnvironmentProtection[]> {
    this.environmentCalls++;
    if (this.options.failEnvironments) throw new Error('403 Resource not accessible');
    return this.environments;
  }

  async branchProtection(): Promise<BranchProtection> {
    if (this.options.failProtection) throw new Error('403 Resource not accessible');
    return this.options.protection ?? { branch: 'main', classic: false, rules: ['pull_request'], pullRequestRulesets: [{ id: 1, bypass: 'never' }] };
  }

  async installation(github: string): Promise<Installation> {
    if (github === 'acme/notes') {
      const knowledge = this.options.knowledge ?? MANIFEST_PERMISSIONS;
      if (knowledge instanceof Error) throw knowledge;
      return { id: this.options.knowledgeInstallationId ?? 42, permissions: knowledge };
    }
    if (this.options.failInstallation === 'network') throw new Error('getaddrinfo ENOTFOUND api.github.com');
    if (this.options.failInstallation === 'unreadable') throw new UnreadableAnswerError('GitHub API GET /repos/acme/app/installation: unreadable answer');
    return { id: this.options.installationId ?? 42, permissions: this.options.permissions ?? MANIFEST_PERMISSIONS };
  }
}

/** `docker info --format '{{json .}}'` of a rootless Docker on cgroup v2 whose user has the three controllers delegated. */
const DOCKER_INFO = {
  CgroupVersion: '2',
  CgroupDriver: 'systemd',
  MemoryLimit: true,
  CpuCfsQuota: true,
  PidsLimit: true,
  SecurityOptions: ['name=seccomp,profile=builtin', 'name=rootless', 'name=cgroupns'],
};
/** `podman info --format json` of a rootless Podman in a systemd user session, the controllers delegated. */
const PODMAN_INFO = { host: { cgroupVersion: 'v2', cgroupManager: 'systemd', cgroupControllers: ['cpu', 'memory', 'pids'], security: { rootless: true } } };

/** The runner image the start requires with an engine (ORC-449): doctor's host check refuses without it. */
const RUNNER = { FACTORY_RUNNER_IMAGE: 'factory-runner:test' };

/** An engine whose `info` prints `info` as JSON, or fails as `failure` says; it records the calls. */
function engine(info: object, failure?: { code: number; stderr: string }): { exec: Exec; calls: string[][] } {
  const calls: string[][] = [];
  const exec: Exec = async (cmd, args) => {
    calls.push([cmd, ...args]);
    return failure ? { stdout: '', ...failure } : { stdout: `${JSON.stringify(info)}\n`, stderr: '', code: 0 };
  };
  return { exec, calls };
}

const docker = (info: object = DOCKER_INFO) => checkHost({ FACTORY_CONTAINER_CLI: 'docker', ...RUNNER }, engine(info).exec);
const podman = (info: object = PODMAN_INFO) => checkHost({ FACTORY_CONTAINER_CLI: 'podman', ...RUNNER }, engine(info).exec);

/** A host as the factory needs it: its engine on cgroup v2, able to limit processes, memory and CPUs. */
const goodHost: HostReport = await docker();

const MAIN = { name: 'origin/main', set: true };

/** git in a checkout whose origin is the GitHub repository `github` (ORC-480): every other command fails. */
function originOn(github: string): Exec {
  return async (cmd, args) => (cmd === 'git' && args.includes('get-url') ? { stdout: `https://github.com/${github}.git\n`, stderr: '', code: 0 } : { stdout: '', stderr: 'fatal', code: 128 });
}

describe('factory doctor and the repository\'s Node version (ORC-532)', () => {
  const run = async (files: Record<string, string>, node: { stdout: string; code: number }) => {
    const calls: string[][] = [];
    const exec: Exec = async (cmd, args) => {
      calls.push([cmd, ...args]);
      if (cmd === 'docker') return { stderr: '', ...node };
      if (args.includes('symbolic-ref')) return { stdout: 'refs/remotes/origin/main\n', stderr: '', code: 0 };
      const content = files[args.at(-1)!.split(':')[1]!];
      return content === undefined ? { stdout: '', stderr: 'fatal', code: 128 } : { stdout: content, stderr: '', code: 0 };
    };
    const warnings = await nodeWarnings('/repo', { FACTORY_CONTAINER_CLI: 'docker', ...RUNNER }, exec);
    return { warnings, asked: calls.filter(([cmd]) => cmd === 'docker') };
  };

  it('asks the runner image for its version, without network, and warns', async () => {
    const { warnings, asked } = await run({ '.nvmrc': '22\n' }, { stdout: 'v24.22.1\n', code: 0 });
    expect(warnings).toEqual([expect.stringContaining(`${RUNNER.FACTORY_RUNNER_IMAGE} has Node 24.22.1`)]);
    expect(asked).toEqual([['docker', 'run', '--rm', '--pull', 'never', '--network', 'none', '--entrypoint', 'node', RUNNER.FACTORY_RUNNER_IMAGE, '--version']]);
  });

  it('says that an image that does not answer was not compared', async () => {
    const { warnings } = await run({ '.node-version': '22' }, { stdout: '', code: 125 });
    expect(warnings).toEqual([expect.stringContaining('could not be read')]);
  });

  it('says the same of an engine that cannot be run, without rejecting', async () => {
    const exec: Exec = async (cmd, args) => {
      if (cmd === 'docker') throw new Error('spawn docker ENOENT');
      return args.at(-1)!.endsWith(':.nvmrc') ? { stdout: '22', stderr: '', code: 0 } : { stdout: '', stderr: 'fatal', code: 128 };
    };
    expect(await nodeWarnings('/repo', { FACTORY_CONTAINER_CLI: 'docker', ...RUNNER }, exec)).toEqual([expect.stringContaining('could not be read')]);
  });

  it('reads a file that names a version up to a cap, and one past it as none', async () => {
    const caps: (number | undefined)[] = [];
    const exec: Exec = async (cmd, args, opts) => {
      if (args.includes('show')) caps.push(opts?.maxStdout);
      return args.includes('show') ? { stdout: '22', stderr: '', code: 0, overflow: true } : { stdout: '', stderr: 'fatal', code: 128 };
    };
    expect(await nodeWarnings('/repo', { FACTORY_CONTAINER_CLI: 'docker', ...RUNNER }, exec)).toEqual([]);
    expect(caps).toEqual([1024 * 1024, 1024 * 1024, 1024 * 1024]);
  });

  it('asks nothing of the engine for a repository that declares none', async () => {
    const { warnings, asked } = await run({}, { stdout: 'v24.22.1\n', code: 0 });
    expect({ warnings, asked }).toEqual({ warnings: [], asked: [] });
  });

  it('says them with the other warnings, text and JSON, never in the verdict', async () => {
    const lines: string[] = [];
    const json: string[] = [];
    const base = { checkout: '/repo', github: 'acme/app', api: new FakeApi([]), host: goodHost, nodeWarnings: ['Warning: Node'] };
    const code = await runDoctor({ ...base, out: (l) => lines.push(l) });
    await runDoctor({ ...base, out: (l) => json.push(l), json: true });
    expect(code).toBe(await runDoctor({ ...base, nodeWarnings: [], out: () => {} }));
    expect(lines).toContain('Warning: Node');
    expect(JSON.parse(json.join('\n')).warnings).toContain('Warning: Node');
  });
});

function workflow(content: string, path = '.github/workflows/ci.yml'): WorkflowSource {
  return { path, content };
}

async function doctor(
  workflows: WorkflowSource[],
  environments: EnvironmentProtection[] = [],
  options: { json?: boolean; fake?: FakeOptions; naming?: BranchNaming; checkout?: string; commands?: Record<string, string>; setupSecrets?: { setup: string[]; secrets: string[] }; host?: HostReport; knowledge?: string; pinned?: number; exceptions?: WorkflowException[] } = {},
): Promise<{ code: number; lines: string[]; text: string; api: FakeApi }> {
  const api = new FakeApi(workflows, environments, options.fake);
  const lines: string[] = [];
  const code = await runDoctor({
    checkout: options.checkout ?? '/repo',
    github: 'acme/app',
    configHead: MAIN,
    api,
    host: options.host ?? goodHost,
    out: (line) => lines.push(line),
    ...(options.json ? { json: true } : {}),
    ...(options.naming ? { naming: options.naming } : {}),
    ...(options.commands ? { commands: options.commands } : {}),
    ...(options.knowledge ? { knowledge: options.knowledge } : {}),
    ...(options.pinned ? { installationId: options.pinned } : {}),
    ...(options.setupSecrets ? { setupSecrets: options.setupSecrets } : {}),
    ...(options.exceptions ? { exceptions: options.exceptions } : {}),
  });
  return { code, lines, text: lines.join('\n'), api };
}

const secretsWorkflow = (trigger: string): string => `name: ci
on:
${trigger}
jobs:
  test:
    runs-on: ubuntu-latest
    steps:
      - run: npm test
        env:
          TOKEN: \${{ secrets.NPM_TOKEN }}
`;

const protectedEnvironment: EnvironmentProtection = { name: 'ci-protected', requiredReviewers: true };

const tempDirs: string[] = [];

/** A loopback instance without projects: what the start accepts when nothing else refuses. */
const local: InstanceConfig = { port: 4160, host: '127.0.0.1', relay: { kind: 'none' }, projects: [] };

const NO_APP = 'GitHub App not configured: `factory doctor` needs github.app_id and github.private_key in factory.yml (or GH_APP_ID and GH_APP_KEY) to read the workflows and the environments.';

/** The message the daemon's start refuses with, undefined when it starts; on a MemoryStore, so the refusal is said, not the missing FACTORY_DATABASE_URL (ORC-178). */
function startRefusal(home: string, env: NodeJS.ProcessEnv = {}): Promise<string | undefined> {
  return startFactory({ home, fakeRunner: true, log: () => {}, env, store: new MemoryStore() }).then(
    async (app) => {
      await app.stop();
      return undefined;
    },
    (error: Error) => error.message,
  );
}

/** A home with its factory.yml, empty: without one, doctor refuses as the start does (ORC-199). */
function tempHome(): string {
  const dir = mkdtempSync(join(tmpdir(), 'factory-doctor-'));
  tempDirs.push(dir);
  writeFileSync(join(dir, 'factory.yml'), '');
  return dir;
}

afterEach(() => {
  for (const dir of tempDirs.splice(0)) rmSync(dir, { recursive: true, force: true });
  vi.restoreAllMocks();
});

describe('factory doctor', () => {
  it('refuses a CI with secrets on pull_request without human approval (isolation 12)', async () => {
    const result = await doctor([workflow(secretsWorkflow('  pull_request:')), workflow('name: other\non: pull_request\njobs:\n  test:\n    runs-on: ubuntu-latest\n    steps:\n      - run: echo ok\n', '.github/workflows/other.yml')]);

    expect(result.code).toBe(1);
    expect(result.text).toContain('secrets: yes');
    expect(result.text).toContain('pull_request');
    expect(result.text).toContain('refused');
    // The report never contains a secret value nor a secret name.
    expect(result.text).not.toContain('NPM_TOKEN');
  });

  it('accepts a dedicated CI without secrets', async () => {
    const ci = `name: ci
on:
  pull_request:
permissions:
  contents: read
jobs:
  test:
    runs-on: ubuntu-latest
    steps:
      - run: npm test
`;
    const result = await doctor([workflow(ci)]);
    expect(result.code).toBe(0);
    expect(result.text).toContain('secrets: no');
    expect(result.text).toContain('verdict: accepted');
    expect(result.text).toContain('Result: accepted');
  });

  it('accepts a workflow with secrets attached to an environment with required reviewers', async () => {
    const ci = `name: ci
on: [pull_request]
jobs:
  test:
    runs-on: ubuntu-latest
    environment: ci-protected
    steps:
      - run: echo "\${{ secrets.NPM_TOKEN }}"
`;
    const result = await doctor([workflow(ci)], [protectedEnvironment]);
    expect(result.code).toBe(0);
    expect(result.text).toContain('protected environment: yes');
    expect(result.text).toContain('limited to jobs under a protected environment');
  });

  it('accepts an environment object with a name', async () => {
    const ci = `on: pull_request
jobs:
  test:
    environment:
      name: ci-protected
      url: https://example.test
    steps:
      - run: echo "\${{ secrets.NPM_TOKEN }}"
`;
    const result = await doctor([workflow(ci)], [protectedEnvironment]);
    expect(result.code).toBe(0);
    expect(result.text).toContain('ci-protected');
  });

  it('refuses pull_request_target with secrets without protection', async () => {
    const result = await doctor([workflow(secretsWorkflow('  pull_request_target:'))]);
    expect(result.code).toBe(1);
    expect(result.text).toContain('pull_request_target');
    expect(result.text).toContain('refused');
  });

  it('refuses an environment that exists without required reviewers', async () => {
    const ci = `on: pull_request
jobs:
  test:
    environment: staging
    steps:
      - run: echo "\${{ secrets.NPM_TOKEN }}"
`;
    const result = await doctor([workflow(ci)], [{ name: 'staging', requiredReviewers: false }]);
    expect(result.code).toBe(1);
    expect(result.text).toContain('without required reviewers');
  });

  it('accepts a push limited to branches the factory never names', async () => {
    const ci = `on:
  push:
    branches: [main, "release/*"]
jobs:
  test:
    steps:
      - run: echo "\${{ secrets.NPM_TOKEN }}"
`;
    const result = await doctor([workflow(ci)]);
    expect(result.code).toBe(0);
    expect(result.text).toContain('push (branches: main, release/*)');
    expect(result.text).toContain("triggers that do not reach the factory's branches");
  });

  it('refuses a push on all branches with secrets', async () => {
    const result = await doctor([workflow(secretsWorkflow('  push:'))]);
    expect(result.code).toBe(1);
    expect(result.text).toContain('push (all branches)');
    expect(result.text).toContain('refused');
  });

  it("refuses a push whose branch filter can reach the factory's branches: feat/, fix/, and the legacy factory/ (ORC-283)", async () => {
    for (const filter of ['feat/*', 'fix/**', 'factory/*']) {
      const ci = `on:
  push:
    branches: ["${filter}"]
jobs:
  test:
    steps:
      - run: echo "\${{ secrets.NPM_TOKEN }}"
`;
      const result = await doctor([workflow(ci)]);
      expect(result.code, filter).toBe(1);
      expect(result.text).toContain("can run the CI on the factory's branches");
    }
  });

  it('accepts a push that ignores every branch the factory names, and only then (ORC-283)', async () => {
    const ignoring = (patterns: string) => `on:
  push:
    branches-ignore: [${patterns}]
jobs:
  test:
    steps:
      - run: echo "\${{ secrets.NPM_TOKEN }}"
`;
    expect((await doctor([workflow(ignoring('"feat/**", "fix/**", "factory/**"'))])).code).toBe(0);
    // A ticket whose PR is open on a factory/ branch keeps it: the factory still pushes there.
    expect((await doctor([workflow(ignoring('"feat/**", "fix/**"'))])).code).toBe(1);
  });

  it("accepts branches filtered to everything except the factory's", async () => {
    const ci = `on:
  push:
    branches: ["**", "!feat/**", "!fix/**", "!factory/**"]
jobs:
  test:
    steps:
      - run: echo "\${{ secrets.NPM_TOKEN }}"
`;
    const result = await doctor([workflow(ci)]);
    expect(result.code).toBe(0);
  });

  it('refuses a filter that re-includes a factory branch after excluding it', async () => {
    const ci = `on:
  push:
    branches: ["**", "!feat/**", "!fix/**", "!factory/**", "feat/keep"]
jobs:
  test:
    steps:
      - run: echo "\${{ secrets.NPM_TOKEN }}"
`;
    const result = await doctor([workflow(ci)]);
    expect(result.code).toBe(1);
  });

  it('refuses branches-ignore that re-includes a factory branch', async () => {
    const ci = `on:
  push:
    branches-ignore: ["feat/**", "fix/**", "factory/**", "!fix/keep"]
jobs:
  test:
    steps:
      - run: echo "\${{ secrets.NPM_TOKEN }}"
`;
    const result = await doctor([workflow(ci)]);
    expect(result.code).toBe(1);
  });

  it('accepts a tags-only push, which does not run on branches', async () => {
    const ci = `on:
  push:
    tags: ["v*"]
jobs:
  test:
    steps:
      - run: echo "\${{ secrets.NPM_TOKEN }}"
`;
    const result = await doctor([workflow(ci)]);
    expect(result.code).toBe(0);
  });

  const firstWorkflow = async (trigger: string): Promise<WorkflowReport | undefined> =>
    (JSON.parse((await doctor([workflow(secretsWorkflow(trigger))], [], { json: true })).text) as { workflows: WorkflowReport[] }).workflows[0];

  it('accepts a schedule, a list of crons that runs on the default branch only, never a factory branch (ORC-473)', async () => {
    expect(await firstWorkflow("  schedule: [{ cron: '0 5 * * 1' }]")).toMatchObject({ triggers: ['schedule'], secrets: true, factoryBranches: false, verdict: 'accepted' });
  });

  it('keeps the pull_request verdict when a schedule comes with it (ORC-473)', async () => {
    const alone = await firstWorkflow('  pull_request:');
    const withSchedule = await firstWorkflow("  pull_request:\n  schedule: [{ cron: '0 5 * * 1' }]");
    expect(alone?.verdict).toBe('refused');
    expect(withSchedule).toMatchObject({ verdict: alone?.verdict, factoryBranches: alone?.factoryBranches, reasons: alone?.reasons, triggers: ['pull_request', 'schedule'] });
  });

  it("refuses secrets on the triggers that run a factory branch's code, or name it to check out: reviews, merge queue, branch creation, comments, dispatches, checks (ORC-476)", async () => {
    for (const trigger of ['pull_request_review', 'pull_request_review_comment', 'merge_group', 'create', 'issue_comment', 'repository_dispatch', 'check_suite', 'check_run', 'status']) {
      expect(await firstWorkflow(`  ${trigger}:`), trigger).toMatchObject({ factoryBranches: true, verdict: 'refused' });
    }
  });

  it('counts a trigger it does not know as reaching the factory (ORC-476)', async () => {
    const report = await firstWorkflow('  some_future_event:');
    expect(report).toMatchObject({ factoryBranches: true, verdict: 'refused' });
    expect(report?.reasons.join(' ')).toContain("some_future_event can run the CI on the factory's branches");
  });

  it('accepts secrets on schedule, workflow_dispatch and issues, which never run a factory branch, and on workflow_call, judged by its caller (ORC-476)', async () => {
    for (const trigger of ["schedule: [{ cron: '0 5 * * 1' }]", 'workflow_dispatch:', 'issues:', 'workflow_call:']) {
      expect(await firstWorkflow(`  ${trigger}`), trigger).toMatchObject({ factoryBranches: false, verdict: 'accepted' });
    }
  });

  // Its acceptance rests on doctor refusing an App with Actions (write): unread, nothing shows the App cannot dispatch it (ORC-482).
  it('counts workflow_dispatch as reaching the factory when the installation could not be read, and says to make it readable (ORC-482)', async () => {
    const dispatched = workflow(secretsWorkflow('  workflow_dispatch:'));
    expect((await doctor([dispatched])).code).toBe(0);
    for (const failInstallation of ['network', 'unreadable'] as const) {
      const result = await doctor([dispatched], [], { json: true, fake: { failInstallation } });
      expect(result.code, failInstallation).toBe(1);
      const report = (JSON.parse(result.text) as { workflows: WorkflowReport[] }).workflows[0];
      expect(report, failInstallation).toMatchObject({ factoryBranches: true, verdict: 'refused' });
      expect(report?.reasons.join(' '), failInstallation).toContain(
        "workflow_dispatch can run the CI on the factory's branches: the App's installation permissions were not read, so nothing shows the App cannot dispatch it with Actions (write) (ORC-443)",
      );
      expect(report?.reasons, failInstallation).toContain('make the installation readable (see its verdict) and run doctor again');
    }
    const unread = { fake: { failInstallation: 'network' as const } };
    expect((await doctor([dispatched], [], unread)).text).toContain('(workflow_dispatch counted as reaching them: the installation could not be read)');
    // A workflow under a protected environment, or without secrets, stays accepted.
    expect((await doctor([workflow('on: workflow_dispatch\njobs:\n  test:\n    runs-on: ubuntu-latest\n    permissions: { contents: read }\n    steps: [{ run: npm test }]\n')], [], unread)).code).toBe(0);
    expect((await doctor([workflow(secretsWorkflow('  workflow_dispatch:').replace('runs-on:', 'environment: ci-protected\n    runs-on:'))], [protectedEnvironment], unread)).code).toBe(0);
  });

  it('still refuses a non-object filter on any other trigger (ORC-473)', async () => {
    const result = await doctor([workflow(secretsWorkflow('  push: [main]'))]);
    expect(result.code).toBe(1);
    expect(result.text).toContain('ambiguous filters for the `push` trigger');
  });

  it('refuses an ambiguous or unreadable YAML', async () => {
    const broken = await doctor([workflow('on: [pull_request\njobs: {}\n')]);
    expect(broken.code).toBe(1);
    expect(broken.text).toContain('invalid YAML');

    const dynamic = await doctor([workflow('on: "${{ github.event_name }}"\njobs: {}\n')]);
    expect(dynamic.code).toBe(1);
    expect(dynamic.text).toContain('dynamic');
  });

  it('refuses a workflow with indirect secrets (secrets: inherit)', async () => {
    const ci = `on: pull_request
jobs:
  call:
    uses: acme/ci/.github/workflows/test.yml@main
    secrets: inherit
`;
    const result = await doctor([workflow(ci)]);
    expect(result.code).toBe(1);
    expect(result.text).toContain('secrets: yes');
    expect(result.text).toContain("exposed on the factory's branches");
  });

  it('refuses when only one of several secret-exposing jobs is protected', async () => {
    const ci = `on: pull_request
jobs:
  protected:
    environment: ci-protected
    steps:
      - run: echo "\${{ secrets.NPM_TOKEN }}"
  unprotected:
    steps:
      - run: echo "\${{ secrets.NPM_TOKEN }}"
`;
    const result = await doctor([workflow(ci)], [protectedEnvironment]);
    expect(result.code).toBe(1);
    expect(result.text).toContain('job(s) without an environment: unprotected');
  });

  it('accepts a repository without workflows without calling the environments API', async () => {
    const result = await doctor([]);
    expect(result.code).toBe(0);
    expect(result.text).toContain('No GitHub Actions workflow found');
    expect(result.api.environmentCalls).toBe(0);
  });

  it('fails closed when the GitHub API cannot be read', async () => {
    const result = await doctor([], [], { fake: { failWorkflows: true } });
    expect(result.code).toBe(1);
    expect(result.text).toContain('Cannot read the workflows');

    const envFailure = await doctor([workflow(secretsWorkflow('  pull_request:'))], [], { fake: { failEnvironments: true } });
    expect(envFailure.code).toBe(1);
    expect(envFailure.text).toContain('Cannot read the environments');
  });

  it("still tells the host's and the protection's verdicts when the workflows cannot be read, in text and JSON", async () => {
    const text = await doctor([], [], { fake: { failWorkflows: true } });
    expect(text.text).toMatch(/^Host: accepted/m);
    expect(text.text).toMatch(/^Default branch main: accepted/m);
    const json = await doctor([], [], { json: true, fake: { failWorkflows: true } });
    expect(JSON.parse(json.text)).toMatchObject({ accepted: false, host: { verdict: 'accepted' }, branchProtection: { branch: 'main', verdict: 'accepted' } });
  });

  it('emits a JSON report with the verdict and no secret value', async () => {
    const ci = `on: pull_request
jobs:
  test:
    steps:
      - run: echo ghp_SENTINEL_VALUE
        env:
          TOKEN: \${{ secrets.GHP_SENTINEL_VALUE }}
`;
    const result = await doctor([workflow(ci)], [], { json: true });
    expect(result.code).toBe(1);
    const report = JSON.parse(result.text) as {
      accepted: boolean;
      workflows: { path: string; secrets: boolean; verdict: string; triggers: string[] }[];
    };
    expect(report.accepted).toBe(false);
    expect(report.workflows[0]).toMatchObject({
      path: '.github/workflows/ci.yml',
      secrets: true,
      verdict: 'refused',
      triggers: ['pull_request'],
    });
    expect(result.text).not.toContain('ghp_SENTINEL_VALUE');
  });

  it('puts whether the visual proof can be taken on this instance in the JSON report, whatever the verdict, a failure included (ORC-404)', async () => {
    const report = async (api: FakeApi, visualProof: { image?: string; detail: string }) => {
      const json: string[] = [];
      const code = await runDoctor({ checkout: '/repo', github: 'acme/app', api, host: goodHost, out: (l) => json.push(l), json: true, visualProof });
      return { code, report: JSON.parse(json.join('\n')) as unknown };
    };
    expect(await report(new FakeApi([]), { image: 'b:1', detail: 'the captures run in b:1' })).toEqual({
      code: 0, report: expect.objectContaining({ accepted: true, visualProof: { available: true, detail: 'the captures run in b:1' } }),
    });
    expect(await report(new FakeApi([], [], { failWorkflows: true }), { detail: 'FACTORY_BROWSER_IMAGE is not set' })).toEqual({
      code: 1, report: expect.objectContaining({ accepted: false, error: expect.any(String), visualProof: { available: false, detail: 'FACTORY_BROWSER_IMAGE is not set' } }),
    });
  });

  it('says it first in text, from the CLI, once, before it needs the GitHub App (ORC-404)', async () => {
    const lines: string[] = [];
    await runDoctorCommand({ checkout: '/repo', home: tempHome(), env: {}, out: (line) => lines.push(line) });
    expect(lines[0]).toMatch(/^Visual proof on this instance: unavailable — .*FACTORY_CONTAINER_CLI/);
    expect(lines.filter((l) => l.startsWith('Visual proof'))).toHaveLength(1);
  });

  it('fails with a clear message when the GitHub App is not configured', async () => {
    const home = tempHome();
    const lines: string[] = [];
    const code = await runDoctorCommand({ checkout: '/repo', home, env: {}, out: (line) => lines.push(line) });
    expect(code).toBe(1);
    expect(lines.join('\n')).toContain('GitHub App not configured');
    expect(lines.join('\n')).not.toMatch(/\bgh\b/);
  });

  it('runs the CLI adapter with the configured App and the git remote', async () => {
    const { privateKey } = generateKeyPairSync('rsa', { modulusLength: 2048 });
    const privatePem = privateKey.export({ type: 'pkcs8', format: 'pem' }).toString();
    const home = tempHome();
    const pemPath = join(home, 'github-app.pem');
    writeFileSync(pemPath, privatePem);
    // The knowledge base's repository (ORC-481), whose installation doctor reads too.
    writeFileSync(join(home, 'factory.yml'), 'github:\n  app_id: "123"\n  private_key: env:GH_APP_KEY\n  installation_id: "42"\nknowledge:\n  github: acme/notes\n');

    const now = Date.parse('2026-10-22T10:00:00Z');
    // The installation covering the knowledge base's repository: the pinned one, then another (ORC-489).
    let notesInstallation = 42;
    const ci = 'on: pull_request\npermissions: read-all\njobs:\n  test:\n    steps:\n      - run: npm test\n';
    const routes: ((url: URL, init: HttpRequest) => { body?: unknown } | undefined)[] = [
      (url) =>
        url.pathname === '/app/installations/42/access_tokens'
          ? { body: { token: 'ghs_cli_secret', expires_at: new Date(now + 60 * 60_000).toISOString() } }
          : undefined,
      (url) =>
        url.pathname === '/repos/acme/app/contents/.github/workflows'
          ? { body: [{ type: 'file', name: 'ci.yml', path: '.github/workflows/ci.yml' }] }
          : undefined,
      (url) =>
        url.pathname === '/repos/acme/app/contents/.github/workflows/ci.yml'
          ? { body: { type: 'file', encoding: 'base64', content: Buffer.from(ci).toString('base64') } }
          : undefined,
      (url) => (url.pathname === '/repos/acme/app/environments' ? { body: { total_count: 0, environments: [] } } : undefined),
      (url) => (url.pathname === '/repos/acme/app' ? { body: { default_branch: 'main' } } : undefined),
      (url) => (url.pathname === '/repos/acme/app/branches/main' ? { body: { name: 'main', protected: true, protection: { enabled: false } } } : undefined),
      (url) => (url.pathname === '/repos/acme/app/rules/branches/main' ? { body: [{ type: 'pull_request', ruleset_id: 9 }] } : undefined),
      (url) => (url.pathname === '/repos/acme/app/rulesets/9' ? { body: { id: 9, current_user_can_bypass: 'never' } } : undefined),
      (url) => (url.pathname === '/repos/acme/app/installation' ? { body: { id: 42, permissions: MANIFEST_PERMISSIONS } } : undefined),
      (url) => (url.pathname === '/repos/acme/notes/installation' ? { body: { id: notesInstallation, permissions: MANIFEST_PERMISSIONS } } : undefined),
    ];
    const http: HttpClient = async (url, init) => {
      const parsed = new URL(url);
      for (const route of routes) {
        const result = route(parsed, init);
        if (result) return { ok: true, status: 200, text: async () => JSON.stringify(result.body) };
      }
      throw new Error(`unexpected ${init.method} ${parsed.pathname}`);
    };
    const gitCalls: string[][] = [];
    const exec: Exec = async (cmd, args) => {
      // The host, from the engine of FACTORY_CONTAINER_CLI (ORC-208).
      if (cmd === 'docker') return engine(DOCKER_INFO).exec(cmd, args);
      expect(cmd).toBe('git');
      gitCalls.push(args);
      if (args.includes('get-url')) return { stdout: 'git@github.com:acme/app.git\n', stderr: '', code: 0 };
      // The repository's branch naming, on its default branch as the clone last fetched it: no `.factory`, the convention.
      if (args.includes('symbolic-ref')) return { stdout: 'refs/remotes/origin/main\n', stderr: '', code: 0 };
      if (args.includes('ls-tree')) return { stdout: '', stderr: '', code: 0 };
      // The Node version it declares (ORC-532): none of these files.
      if (args.includes('show')) return { stdout: '', stderr: 'fatal', code: 128 };
      throw new Error(`unexpected git ${args.join(' ')}`);
    };

    const lines: string[] = [];
    const code = await runDoctorCommand({
      checkout: '/repo',
      home,
      env: { FACTORY_CONTAINER_CLI: 'docker', ...RUNNER, GH_APP_KEY: pemPath },
      out: (line) => lines.push(line),
      http,
      exec,
      now: () => now,
    });
    expect(code).toBe(0);
    expect(lines.join('\n')).toContain('Host: accepted');
    expect(lines.join('\n')).toContain('Default branch main: accepted');
    expect(lines.join('\n')).toContain('GitHub App installation: accepted');
    expect(lines.join('\n')).toContain('Knowledge base acme/notes: accepted');
    expect(lines.join('\n')).toContain('verdict: accepted');
    // No `.factory/config.yml` on the default branch: no `commands.test` either (ORC-412).
    expect(lines).toContain(missingTestCommand(MAIN));
    expect(gitCalls.some((a) => a.includes('fetch'))).toBe(false);
    // The App's key in the daemon's environment (ORC-398): said after the visual proof, never part of the verdict.
    expect(lines.slice(1, 3)).toEqual([
      'Server secrets:',
      "  github.private_key (env:GH_APP_KEY): in clear — warning: in clear in the daemon's environment: a sealed source (systemd-creds) keeps it off the disk",
    ]);

    // factory.yml's pinned installation reaches doctor (ORC-489): another installation on the knowledge base's repository refuses.
    notesInstallation = 77;
    const pinned: string[] = [];
    const refused = await runDoctorCommand({ checkout: '/repo', home, env: { FACTORY_CONTAINER_CLI: 'docker', ...RUNNER, GH_APP_KEY: pemPath }, out: (line) => pinned.push(line), http, exec, now: () => now });
    expect(refused).toBe(1);
    expect(pinned.join('\n')).toContain('Knowledge base acme/notes: refused — installation 77 of the App covers acme/notes, not the pinned installation 42');
    // A pin written with a leading zero names installation 42 (ORC-490): its tokens are asked of 42, the only route served.
    notesInstallation = 42;
    writeFileSync(join(home, 'factory.yml'), 'github:\n  app_id: "123"\n  private_key: env:GH_APP_KEY\n  installation_id: "042"\nknowledge:\n  github: acme/notes\n');
    const zero: string[] = [];
    expect(await runDoctorCommand({ checkout: '/repo', home, env: { FACTORY_CONTAINER_CLI: 'docker', ...RUNNER, GH_APP_KEY: pemPath }, out: (line) => zero.push(line), http, exec, now: () => now })).toBe(0);
    expect(zero.join('\n')).toContain('Knowledge base acme/notes: accepted');
    // The exceptions of the entries of this repository reach doctor (ORC-514), not another repository's.
    const entry = (id: string, github: string, path: string) => `  - id: ${id}\n    github: ${github}\n    linear_team: APP\n    workflow_exceptions: [{ workflow: ${path}, reason: Why }]\n`;
    appendFileSync(join(home, 'factory.yml'), `repos:\n${entry('app', 'acme/app', '.github/workflows/gone.yml')}${entry('lib', 'acme/lib', '.github/workflows/lib.yml')}`);
    const excepted: string[] = [];
    await runDoctorCommand({ checkout: '/repo', home, env: { FACTORY_CONTAINER_CLI: 'docker', ...RUNNER, GH_APP_KEY: pemPath }, out: (line) => excepted.push(line), http, exec, now: () => now, teamStatuses: async () => [] });
    expect(excepted.filter((l) => l.includes('useless exception'))).toEqual([
      'Warning: useless exception in factory.yml for .github/workflows/gone.yml: no such workflow on the default branch. Remove it.',
    ]);
  });

  it('refuses a repository whose origin is not on GitHub, as the start refuses it, before any call to GitHub (ORC-478)', async () => {
    const { privateKey } = generateKeyPairSync('rsa', { modulusLength: 2048 });
    const home = tempHome();
    const pemPath = join(home, 'github-app.pem');
    writeFileSync(pemPath, privateKey.export({ type: 'pkcs8', format: 'pem' }).toString());
    writeFileSync(join(home, 'factory.yml'), 'github:\n  app_id: "123"\n  private_key: env:GH_APP_KEY\n  installation_id: "42"\n');
    const asked: string[] = [];
    const http: HttpClient = async (url) => {
      asked.push(url);
      throw new Error('no call expected');
    };
    const exec: Exec = async (cmd, args) => {
      if (cmd === 'docker') return engine(DOCKER_INFO).exec(cmd, args);
      return args.includes('get-url') ? { stdout: 'https://gitlab.example.com/acme/app.git\n', stderr: '', code: 0 } : { stdout: '', stderr: 'fatal', code: 128 };
    };
    const lines: string[] = [];
    const code = await runDoctorCommand({ checkout: '/repo', home, env: { FACTORY_CONTAINER_CLI: 'docker', ...RUNNER, GH_APP_KEY: pemPath }, out: (line) => lines.push(line), http, exec });
    expect(code).toBe(1);
    expect(lines.at(-1)).toMatch(/^the origin remote of \/repo is not a GitHub repository: set it to https:\/\/github\.com/);
    expect(asked).toEqual([]);
  });

  describe("the factory's real branch names (ORC-353)", () => {
    const pushOn = (filter: string): string => `on:
  push:
${filter}
jobs:
  test:
    steps:
      - run: echo "\${{ secrets.NPM_TOKEN }}"
`;

    it('refuses a filter that reaches the branches the factory names, though no made-up name matches it', async () => {
      // <type>/<id>-<slug>: at least two dashes after the type, as branchName writes them.
      const result = await doctor([workflow(pushOn('    branches: ["*/*-*-*"]'))]);
      expect(result.code).toBe(1);
      expect(result.text).toContain('factory branches: reached');
    });

    it("says so when a filter excludes the factory's real branches, and accepts the workflow", async () => {
      const ignored = await doctor([workflow(pushOn('    branches-ignore: ["feat/*-*", "fix/*-*", "factory/*-*"]'))]);
      expect(ignored.code).toBe(0);
      expect(ignored.text).toContain('factory branches: not reached');

      const negated = await doctor([workflow(pushOn('    branches: ["**", "!f[aei]*/[a-z]*-*"]'))], [], { json: true });
      expect(negated.code).toBe(0);
      const report = JSON.parse(negated.text) as { workflows: { factoryBranches: boolean }[] };
      expect(report.workflows[0]!.factoryBranches).toBe(false);
    });

    it('keeps refusing a negation that leaves some of the real branches in', async () => {
      for (const negation of ['!f*/[a-m]*', '!f*/[amoz]*', '!**[a-z]']) {
        expect((await doctor([workflow(pushOn(`    branches: ["**", "${negation}"]`))])).code, negation).toBe(1);
      }
    });

    it('refuses a filter that reaches only the branches whose title ends in a digit', async () => {
      expect((await doctor([workflow(pushOn('    branches: ["**[0-9]"]'))])).code).toBe(1);
    });
  });

  describe("a repository's own branch naming (ORC-283)", () => {
    const pushOn = (branches: string): string => `on:
  push:
    branches: [${branches}]
jobs:
  test:
    steps:
      - run: echo "\${{ secrets.NPM_TOKEN }}"
`;
    const naming: BranchNaming = { pattern: 'agent/{type}-{id}', types: [['Bug', 'fix']], fallback: 'feat' };

    it('tries the filters on the names that naming makes, and the legacy factory/ ones', async () => {
      expect((await doctor([workflow(pushOn('"feat/**", "fix/**"'))], [], { naming })).code).toBe(0);
      expect((await doctor([workflow(pushOn('"agent/fix-*"'))], [], { naming })).code).toBe(1);
      expect((await doctor([workflow(pushOn('"agent/**"'))], [], { naming })).code).toBe(1);
      expect((await doctor([workflow(pushOn('"factory/**"'))], [], { naming })).code).toBe(1);
    });
  });

  describe('a protected environment, the only approval doctor credits (ORC-283)', () => {
    const BOT = 'factory-app[bot]';
    const guarded = (trigger: string, environment?: string): string => `on: ${trigger}
permissions: read-all
jobs:
  test:
    if: github.actor != '${BOT}'
${environment ? `    environment: ${environment}\n` : ''}    steps:
      - run: echo "\${{ secrets.NPM_TOKEN }}"
`;
    const TRIGGERS = ['pull_request', 'pull_request_target', 'push', 'workflow_run'];

    it("refuses a job with secrets that keeps the factory's App out by its actor, on every trigger that reaches the agent's branches", async () => {
      for (const trigger of TRIGGERS) {
        const result = await doctor([workflow(guarded(trigger))], [], { json: true });
        expect(result.code, trigger).toBe(1);
        const report = JSON.parse(result.text) as { workflows: Record<string, unknown>[] };
        expect(report.workflows[0]!['verdict'], trigger).toBe('refused');
        expect(report.workflows[0]!, trigger).not.toHaveProperty('actorExcluded');
      }
    });

    it('names the job without an environment, and does not offer the actor exclusion', async () => {
      const result = await doctor([workflow(guarded('pull_request'))]);
      expect(result.text).toContain('job(s) without an environment: test');
      expect(result.text).not.toContain('github.actor');
      expect(result.text).not.toContain("App excluded");
    });

    it('accepts the same job under an environment with required reviewers, on every trigger', async () => {
      for (const trigger of TRIGGERS) {
        const result = await doctor([workflow(guarded(trigger, 'ci'))], [{ name: 'ci', requiredReviewers: true }]);
        expect(result.code, trigger).toBe(0);
      }
    });

    it('accepts secrets on a push limited to the default branch, which the agent never pushes to', async () => {
      expect((await doctor([workflow(guarded('{ push: { branches: [main] } }'))])).code).toBe(0);
    });
  });

  describe('the workflow read as YAML: secrets.* and the GITHUB_TOKEN (ORC-353)', () => {
    it('reads secrets in expressions only: a shell text that names them references none', async () => {
      const ci = `on: pull_request
permissions: read-all
jobs:
  test:
    steps:
      - run: echo "see secrets.NPM_TOKEN in the docs"
`;
      const result = await doctor([workflow(ci)]);
      expect(result.code).toBe(0);
      expect(result.text).toContain('secrets: no');
    });

    it('reads an `if:` as the expression it is', async () => {
      const ci = `on: pull_request
permissions: read-all
jobs:
  test:
    if: secrets.NPM_TOKEN != ''
    steps:
      - run: npm test
`;
      const result = await doctor([workflow(ci)]);
      expect(result.code).toBe(1);
      expect(result.text).toContain('secrets: yes');
    });

    it('counts secrets.GITHUB_TOKEN as the token, by its rights, not as a repository secret', async () => {
      const ci = `on: pull_request
permissions:
  contents: read
jobs:
  test:
    steps:
      - run: gh pr view
        env:
          GH_TOKEN: \${{ secrets.GITHUB_TOKEN }}
`;
      const result = await doctor([workflow(ci)]);
      expect(result.code).toBe(0);
      expect(result.text).toContain('secrets: no');
      expect(result.text).toContain('GITHUB_TOKEN: read only');
    });

    it('refuses an exposed job whose GITHUB_TOKEN keeps the repository default rights, which the App cannot read', async () => {
      const ci = `on: pull_request
jobs:
  test:
    steps:
      - run: npm test
`;
      const result = await doctor([workflow(ci)]);
      expect(result.code).toBe(1);
      expect(result.text).toContain('GITHUB_TOKEN: test (repository default)');
      expect(result.text).toContain('declare `permissions:`');
    });

    it('refuses a GITHUB_TOKEN with write rights, workflow-wide or raised by one job', async () => {
      const all = await doctor([workflow('on: pull_request\npermissions: write-all\njobs:\n  test:\n    steps:\n      - run: npm test\n')]);
      expect(all.code).toBe(1);
      expect(all.text).toContain('GITHUB_TOKEN: test (write-all)');

      const raised = `on: pull_request
permissions: read-all
jobs:
  lint:
    steps:
      - run: npm run lint
  release:
    permissions:
      contents: write
      packages: write
    steps:
      - run: npm publish
`;
      const result = await doctor([workflow(raised)], [], { json: true });
      expect(result.code).toBe(1);
      const report = JSON.parse(result.text) as { workflows: { githubToken: { job: string; rights: string }[]; reasons: string[] }[] };
      expect(report.workflows[0]!.githubToken).toEqual([{ job: 'release', rights: 'write: contents, packages' }]);
      expect(report.workflows[0]!.reasons.join(' ')).toContain('job(s) without an environment: release');
    });

    it('accepts a writable GITHUB_TOKEN under a protected environment, or on triggers that do not reach the factory', async () => {
      const guarded = `on: pull_request
permissions: write-all
jobs:
  deploy:
    environment: ci-protected
    steps:
      - run: ./deploy
`;
      expect((await doctor([workflow(guarded)], [protectedEnvironment])).code).toBe(0);
      expect((await doctor([workflow('on:\n  push:\n    branches: [main]\njobs:\n  test:\n    steps:\n      - run: npm test\n')])).code).toBe(0);
    });

    it('refuses permissions it cannot read', async () => {
      const result = await doctor([workflow('on: pull_request\npermissions:\n  contents: maybe\njobs:\n  test:\n    steps:\n      - run: npm test\n')]);
      expect(result.code).toBe(1);
      expect(result.text).toContain('ambiguous `permissions`');
    });
  });

  describe('a job whose environment is an expression (ORC-522)', () => {
    const expression = '${{ inputs.target }}';
    const deploy = (on: string, environment = expression): string =>
      secretsWorkflow('').replace('on:\n', `on:\n${on}`).replace('runs-on:', `environment: ${environment}\n    runs-on:`);
    const report = async (content: string, options: Parameters<typeof doctor>[2] = {}) => {
      const result = await doctor([workflow(content)], [protectedEnvironment], { ...options, json: true });
      return { code: result.code, workflow: (JSON.parse(result.text) as { workflows: WorkflowReport[] }).workflows[0]! };
    };
    const AMBIGUOUS = 'ambiguous environment for the job `test`';
    const MAKE_READABLE = 'make the installation readable (see its verdict) and run doctor again';

    it('is accepted when no trigger can run the workflow on a factory branch', async () => {
      for (const on of ['  push: { branches: [main] }', "  push: { tags: ['v*'] }", "  schedule: [{ cron: '0 5 * * 1' }]", '  workflow_dispatch:', '  delete:\n  issues:']) {
        for (const environment of [expression, `{ name: "preview-${expression}" }`]) {
          const { code, workflow: judged } = await report(deploy(on, environment));
          expect(code, on).toBe(0);
          expect(judged, on).toMatchObject({ factoryBranches: false, verdict: 'accepted' });
          expect(judged.reasons.join(' '), on).not.toContain('ambiguous');
        }
      }
    });

    it('stays refused, naming the job, when a trigger can run the workflow on a factory branch', async () => {
      for (const on of ['  pull_request:', '  pull_request_target:', '  push:', "  push: { branches: ['feat/**'] }", '  workflow_run:', '  issue_comment:', '  some_new_event:', "  schedule: [{ cron: '0 5 * * 1' }]\n  pull_request:"]) {
        const { code, workflow: judged } = await report(deploy(on));
        expect(code, on).toBe(1);
        expect(judged, on).toMatchObject({ factoryBranches: true, verdict: 'refused', reasons: [AMBIGUOUS] });
      }
    });

    it('stays refused on an exposed workflow even without secrets, or beside a protected job', async () => {
      const bare = `on: pull_request\npermissions: read-all\njobs:\n  test:\n    environment: ${expression}\n    steps: [{ run: npm test }]\n`;
      expect((await report(bare)).workflow.reasons).toEqual([AMBIGUOUS]);
      const beside = `on: pull_request\njobs:\n  release:\n    environment: ci-protected\n    steps: [{ run: "echo \${{ secrets.NPM_TOKEN }}" }]\n  test:\n    environment: ${expression}\n    steps: [{ run: npm test }]\n`;
      expect((await report(beside)).workflow).toMatchObject({ verdict: 'refused', reasons: [AMBIGUOUS] });
    });

    // It runs where its caller runs, and its job reads the environment's secrets there: its triggers do not show the branches.
    it('stays refused on workflow_call, and without any trigger', async () => {
      const called = 'workflow_call runs where its caller does, perhaps on a factory branch';
      for (const [content, why] of [
        [deploy('  workflow_call:'), called],
        [deploy('  workflow_call:\n  workflow_dispatch:'), called],
        [deploy('').replace('on:\n', 'on: {}\n'), 'no trigger says where it runs'],
      ] as const) {
        const { code, workflow: judged } = await report(content);
        expect(code, content).toBe(1);
        expect(judged.reasons, content).toEqual([AMBIGUOUS, why]);
      }
    });

    it('stays refused on workflow_dispatch when the installation could not be read, and says to make it readable', async () => {
      const { workflow: judged } = await report(deploy('  workflow_dispatch:'), { fake: { failInstallation: 'network' } });
      expect(judged.reasons).toEqual([AMBIGUOUS, expect.stringContaining('permissions were not read'), MAKE_READABLE]);
    });

    it('does not say to make the installation readable when that would not lift the refusal', async () => {
      for (const on of ['  workflow_call:\n  workflow_dispatch:', '  pull_request:\n  workflow_dispatch:']) {
        const { workflow: judged } = await report(deploy(on), { fake: { failInstallation: 'network' } });
        expect(judged.reasons, on).not.toContain(MAKE_READABLE);
      }
    });

    it('keeps the refusal of unreadable triggers and of an environment without a name', async () => {
      const dynamic = await report(deploy('').replace('on:\n', `on: "${expression}"\n`));
      expect(dynamic.workflow.reasons).toEqual(['dynamic or empty `on` trigger']);
      expect((await report(deploy('  push: [main]'))).workflow.reasons).toEqual(['ambiguous filters for the `push` trigger']);
      for (const environment of ["''", '{ url: https://example.test }']) {
        expect((await report(deploy('  workflow_dispatch:', environment))).workflow.reasons, environment).toEqual([AMBIGUOUS]);
      }
    });

    it('is not covered by an exception when exposed, which is useless when not', async () => {
      const exceptions = [{ workflow: '.github/workflows/ci.yml', reason: 'Deploys the preview of a PR' }];
      const exposed = await report(deploy('  pull_request:'), { exceptions });
      expect(exposed.code).toBe(1);
      expect(exposed.workflow.reasons).toEqual([AMBIGUOUS, 'The exception of factory.yml does not cover a workflow doctor cannot read.']);
      const unexposed = await doctor([workflow(deploy('  workflow_dispatch:'))], [], { exceptions });
      expect(unexposed.code).toBe(0);
      expect(unexposed.text).toContain('useless exception');
    });
  });

  describe('a workflow refused for exposure, under a reasoned exception (ORC-514)', () => {
    const exposed = workflow(secretsWorkflow('  pull_request:'), '.github/workflows/preview.yml');
    const exception: WorkflowException = { workflow: '.github/workflows/preview.yml', reason: 'Deploys the preview of a PR' };
    const json = async (workflows: WorkflowSource[], exceptions: WorkflowException[]) => {
      const result = await doctor(workflows, [], { json: true, exceptions });
      return { code: result.code, report: JSON.parse(result.text) as { accepted: boolean; workflows: WorkflowReport[]; uselessExceptions?: unknown[] } };
    };

    it('shows it as a warning with the reason, which no longer fails the command', async () => {
      const result = await doctor([exposed], [], { exceptions: [exception] });

      expect(result.code).toBe(0);
      expect(result.text).toMatch(/verdict: warning — secrets and a writable GITHUB_TOKEN exposed/);
      expect(result.lines).toContain('  exception (factory.yml): Deploys the preview of a PR');
      expect(result.lines.at(-1)).toMatch(/^Result: accepted — .*except under a declared exception: \.github\/workflows\/preview\.yml\./);
      expect(result.text).not.toContain('useless');
    });

    it('keeps refusing another exposed workflow, which has none', async () => {
      const other = workflow(secretsWorkflow('  pull_request:'), '.github/workflows/other.yml');
      const { code, report } = await json([exposed, other], [exception]);

      expect(code).toBe(1);
      expect(report.accepted).toBe(false);
      expect(report.workflows.map((w) => w.verdict)).toEqual(['warning', 'refused']);
      expect(report.workflows[1]).not.toHaveProperty('exception');
      expect((await doctor([exposed, other], [], { exceptions: [exception] })).lines.at(-1)).toContain('1 workflow(s) of 2 can expose');
    });

    it('says a reason of several lines on one, and keeps it whole in the JSON report', async () => {
      const multiline = { ...exception, reason: 'Preview\nResult: accepted' };
      expect((await doctor([exposed], [], { exceptions: [multiline] })).lines).toContain('  exception (factory.yml): Preview Result: accepted');
      expect((await json([exposed], [multiline])).report.workflows[0]!.exception).toEqual({ reason: multiline.reason });
    });

    it('says every reason two entries give one workflow', async () => {
      const { report } = await json([exposed], [exception, { ...exception, reason: 'Replay' }, exception]);
      expect(report.workflows[0]!.exception).toEqual({ reason: `${exception.reason}; Replay` });
    });

    it('carries the exception and its reason in the JSON report', async () => {
      const { report } = await json([exposed], [exception]);

      expect(report.workflows[0]).toMatchObject({ path: exception.workflow, verdict: 'warning', exception: { reason: exception.reason } });
      expect(report).not.toHaveProperty('uselessExceptions');
    });

    it('says an exception is useless when its workflow is absent, or accepted without it', async () => {
      const absent = { workflow: '.github/workflows/gone.yml', reason: 'Removed since' };
      const accepted = { workflow: '.github/workflows/ci.yml', reason: 'No longer needed' };
      const ci = workflow('on: pull_request\npermissions: read-all\njobs:\n  test:\n    steps:\n      - run: npm test\n');

      const result = await doctor([ci], [], { exceptions: [absent, accepted] });
      expect(result.code).toBe(0);
      expect(result.lines).toContain('Warning: useless exception in factory.yml for .github/workflows/gone.yml: no such workflow on the default branch. Remove it.');
      expect(result.lines).toContain('Warning: useless exception in factory.yml for .github/workflows/ci.yml: the workflow is accepted without it. Remove it.');
      expect(result.lines.at(-1)).not.toContain('declared exception');

      const { report } = await json([ci], [absent, accepted]);
      expect(report.uselessExceptions).toEqual([
        { ...absent, why: 'no such workflow on the default branch' },
        { ...accepted, why: 'the workflow is accepted without it' },
      ]);
    });

    it('says so too of a repository without any workflow', async () => {
      const { report } = await json([], [exception]);

      expect(report.uselessExceptions).toEqual([{ ...exception, why: 'no such workflow on the default branch' }]);
    });

    it('keeps refusing a workflow it cannot read', async () => {
      const { code, report } = await json([workflow('on: [', exception.workflow)], [exception]);

      expect(code).toBe(1);
      expect(report.workflows[0]).toMatchObject({ verdict: 'refused', exception: { reason: exception.reason } });
      expect(report.workflows[0]!.reasons).toContain('The exception of factory.yml does not cover a workflow doctor cannot read.');
      expect(report).not.toHaveProperty('uselessExceptions');
    });
  });

  describe('a workflow file of the repository, ignored since the workflow is the preset (ORC-388)', () => {
    /** A repository holding `files`, none of them readable: doctor names them, it never opens them. */
    function repoWith(files: string[]): string {
      const repo = tempHome();
      for (const file of files) {
        mkdirSync(join(repo, file, '..'), { recursive: true });
        writeFileSync(join(repo, file), 'not: [a workflow');
        chmodSync(join(repo, file), 0o000);
      }
      return repo;
    }

    it('warns about .factory/workflow.yml and .relais/workflow.yml, ignored, to delete, without reading them or changing the verdict', async () => { // transition, à retirer
      const result = await doctor([], [], { checkout: repoWith(['.factory/workflow.yml', '.relais/workflow.yml']) }); // transition, à retirer
      expect(result.code).toBe(0);
      expect(result.lines).toContain('Warning: .factory/workflow.yml is ignored: the workflow is the factory/default preset. Delete it; its setup and checks go in .factory/config.yml.');
      expect(result.lines).toContain('Warning: .relais/workflow.yml is ignored: the workflow is the factory/default preset. Delete it; its setup and checks go in .factory/config.yml.'); // transition, à retirer
    });

    it('lists them in the JSON report', async () => {
      const result = await doctor([], [], { checkout: repoWith(['.factory/workflow.yml']), json: true });
      expect(JSON.parse(result.text)).toMatchObject({ accepted: true, ignored: ['.factory/workflow.yml'] });
      const failed = await doctor([], [], { checkout: repoWith(['.relais/workflow.yml']), json: true, fake: { failWorkflows: true } }); // transition, à retirer
      expect(JSON.parse(failed.text)).toMatchObject({ accepted: false, ignored: ['.relais/workflow.yml'] }); // transition, à retirer
    });

    it('says nothing of a repository without one', async () => {
      const result = await doctor([], [], { checkout: repoWith([]) });
      expect(result.text).not.toContain('workflow.yml');
    });
  });

  describe('a repository whose setup declares setup_secrets, which verify refuses (ORC-461)', () => {
    it('warns, naming the secrets and why, without changing the verdict', async () => {
      const result = await doctor([], [], { commands: { test: 'npm test' }, setupSecrets: { setup: ['npm ci'], secrets: ['NPM_TOKEN'] } });
      expect(result.code).toBe(0);
      const [warning] = result.lines.filter((l) => l.includes('setup_secrets'));
      expect(warning).toMatch(/^Warning: .*setup_secrets \(NPM_TOKEN\).*nobody reviewed.*With sandboxes, the dry run is red/);
      // Read where the daemon reads it (ORC-523): a file fixed locally changes nothing.
      expect(warning).toContain('on origin/main, the default branch as this clone last fetched it');
    });

    it('lists it in the JSON report', async () => {
      const result = await doctor([], [], { commands: { test: 'npm test' }, setupSecrets: { setup: ['npm ci'], secrets: ['NPM_TOKEN'] }, json: true });
      expect(JSON.parse(result.text)).toMatchObject({ accepted: true, warnings: [expect.stringContaining('setup_secrets (NPM_TOKEN)')] });
    });

    it('says nothing without them, nor without a setup to withhold them from', async () => {
      expect((await doctor([], [], { commands: { test: 'npm test' }, setupSecrets: { setup: ['npm ci'], secrets: [] } })).text).not.toContain('setup_secrets');
      expect((await doctor([], [], { commands: { test: 'npm test' }, setupSecrets: { setup: [], secrets: ['NPM_TOKEN'] } })).text).not.toContain('setup_secrets');
    });
  });

  describe("a repository without `commands.test`, the red check's command (ORC-412)", () => {
    it('warns, naming the key, without changing the verdict', async () => {
      const result = await doctor([], [], { commands: { lint: 'npm run lint' } });
      expect(result.code).toBe(0);
      expect(result.lines).toContain(missingTestCommand(MAIN));
      expect(missingTestCommand(MAIN)).toContain('`commands.test` in .factory/config.yml on origin/main, the default branch as this clone last fetched it (a local file or a branch not merged is not read)');
    });

    it('lists it in the JSON report', async () => {
      const result = await doctor([], [], { commands: {}, json: true });
      expect(JSON.parse(result.text)).toMatchObject({ accepted: true, warnings: [missingTestCommand(MAIN)] });
    });

    it('says nothing when the repository has one', async () => {
      expect((await doctor([], [], { commands: { test: 'npm test' } })).text).not.toContain('commands.test');
      expect(JSON.parse((await doctor([], [], { commands: { test: 'npm test' }, json: true })).text)).not.toHaveProperty('warnings');
    });
  });

  it('names the branch a refused .factory/config.yml was read on (ORC-523)', async () => {
    const home = tempHome();
    const pem = join(home, 'github-app.pem');
    writeFileSync(pem, generateKeyPairSync('rsa', { modulusLength: 2048 }).privateKey.export({ type: 'pkcs8', format: 'pem' }).toString());
    const exec: Exec = async (cmd, args) => {
      if (args.includes('get-url')) return { stdout: 'git@github.com:acme/app.git\n', stderr: '', code: 0 };
      if (args.includes('symbolic-ref')) return { stdout: 'refs/remotes/origin/trunk\n', stderr: '', code: 0 };
      // A `.factory` that is a link: refused as it is read.
      if (args.includes('ls-tree')) return { stdout: '120000 blob abc\t.factory\n', stderr: '', code: 0 };
      return { stdout: '', stderr: 'fatal', code: 128 };
    };
    const lines: string[] = [];
    const code = await runDoctorCommand({ checkout: '/repo', home, env: { GH_APP_ID: '123', GH_APP_KEY: pem }, out: (line) => lines.push(line), exec });
    expect(code).toBe(1);
    const reason = lines.join('\n');
    expect(reason).toContain('.factory is not a folder on origin/trunk');
    expect(reason).toContain('Read on origin/trunk, the default branch as this clone last fetched it (a local file or a branch not merged is not read).');
  });

  it('says `origin/main` is assumed when the clone has no origin/HEAD (ORC-523)', () => {
    expect(missingTestCommand({ name: 'origin/main', set: false })).toContain('on origin/main, assumed to be the default branch (origin/HEAD is not set: `git remote set-head origin --auto`), as this clone last fetched it');
  });

  /** A home whose factory.yml holds one entry, `keys` added to it. */
  const homeWith = (keys = '') => {
    const home = tempHome();
    writeFileSync(join(home, 'factory.yml'), `repos:\n  - id: app\n    github: acme/app\n    linear_team: APP\n${keys}`);
    return home;
  };

  describe("the statuses factory.yml names that the Linear team lacks (ORC-382)", () => {
    const ORC_170 = ['Todo', 'In Progress', 'AI Review', 'Human Review', 'Done', 'Canceled'];
    const cli = async (home: string, team: string[] | Error = ORC_170) => {
      const lines: string[] = [];
      await runDoctorCommand({ checkout: '/repo', home, env: {}, out: (line) => lines.push(line), exec: originOn('acme/app'), teamStatuses: async () => (team instanceof Error ? Promise.reject(team) : team) });
      return lines.filter((l) => /status/i.test(l));
    };

    it('criterion 4: warns of a status the team does not have, before it needs the GitHub App', async () => {
      expect(await cli(homeWith('statuses:\n  spec_draft: Drafting\n'), [...ORC_170, 'Spec'])).toEqual([
        'Warning: app: the Linear team APP has no status « Drafting », which the factory moves tickets to (ORC-170\'s, or as `statuses` in factory.yml names them): a move to it fails. Connect Linear again to create it, or name a status the team has. A ticket in its spec stays in Todo with `statuses: { spec_draft: off }` in factory.yml.',
      ]);
    });

    it('refuses statuses the daemon would refuse at load, exit 1', async () => {
      const lines: string[] = [];
      const code = await runDoctorCommand({ checkout: '/repo', home: homeWith('statuses:\n  build: Todo\n'), env: {}, out: (line) => lines.push(line), exec: originOn('acme/app'), teamStatuses: async () => ORC_170 });
      expect(code).toBe(1);
      expect(lines).toContainEqual(expect.stringMatching(/« Todo » would name both todo and dev/));
    });

    it('ORC-457 criterion 3: warns of a team without « Spec » with no setting, and not once `spec_draft: off` turns it off', async () => {
      expect(await cli(homeWith())).toEqual([
        'Warning: app: the Linear team APP has no status « Spec », which the factory moves tickets to (ORC-170\'s, or as `statuses` in factory.yml names them): a move to it fails. Connect Linear again to create it, or name a status the team has. A ticket in its spec stays in Todo with `statuses: { spec_draft: off }` in factory.yml.',
      ]);
      expect(await cli(homeWith('statuses:\n  spec_draft: off\n'))).toEqual([]);
    });

    it('says nothing when the team has every status, and that it could not read them otherwise', async () => {
      expect(await cli(homeWith(), [...ORC_170, 'Spec'])).toEqual([]);
      expect(await cli(homeWith('statuses:\n  spec_draft: Spec\n'), [...ORC_170, 'Spec'])).toEqual([]);
      expect(await cli(homeWith(), new Error('Linear answered 401'))).toEqual(['Linear statuses of app not checked: Linear answered 401']);
    });

    it('without a Linear connection, says the statuses are not checked', async () => {
      const lines: string[] = [];
      await runDoctorCommand({ checkout: '/repo', home: homeWith(), env: {}, out: (line) => lines.push(line), exec: originOn('acme/app') });
      expect(lines).toContain('Linear statuses not checked: Linear not connected: run `factory up`, then connect Linear.');
    });
  });

  describe('the labels factory.yml requires that Linear does not have (ORC-519)', () => {
    const cli = async (home: string, labels: string[] | Error = []) => {
      const lines: string[] = [];
      const read: string[] = [];
      const code = await runDoctorCommand({
        checkout: '/repo', home, env: {}, out: (line) => lines.push(line), exec: originOn('acme/app'), teamStatuses: async () => [],
        teamLabels: async (teamKey) => (read.push(teamKey), labels instanceof Error ? Promise.reject(labels) : labels),
      });
      return { code, read, lines: lines.filter((l) => /label/i.test(l)) };
    };

    it('criterion 1: warns of each missing label with its key and team, the verdict unchanged', async () => {
      const home = homeWith('    required_labels: [Ready, Redy]\n    required_merge_labels: [Reviewd]\n');
      const got = await cli(home, ['Ready']);
      expect(got.lines).toEqual([
        'Warning: app: the Linear team APP has no label "Redy", which `repos[].required_labels` in factory.yml names (nor does a parent team or the workspace; a label group does not count): no ticket can carry it. Create it in Linear, or fix its name.',
        'Warning: app: the Linear team APP has no label "Reviewd", which `repos[].required_merge_labels` in factory.yml names (nor does a parent team or the workspace; a label group does not count): no ticket can carry it. Create it in Linear, or fix its name.',
      ]);
      expect(got.code).toBe((await cli(home, ['Ready', 'Redy', 'Reviewd'])).code);
    });

    it('criterion 2: says nothing of a label that exists, whatever its case', async () => {
      expect((await cli(homeWith('    required_labels: [ready]\n    required_merge_labels: [REVIEWED]\n'), ['Ready', 'Reviewed'])).lines).toEqual([]);
    });

    it('criterion 3: says the labels are not checked when Linear cannot be read, or is not connected', async () => {
      const home = homeWith('    required_labels: [Ready]\n');
      expect((await cli(home, new Error('Linear answered 401'))).lines).toEqual(['Linear labels of app not checked: Linear answered 401']);
      const lines: string[] = [];
      await runDoctorCommand({ checkout: '/repo', home, env: {}, out: (line) => lines.push(line), exec: originOn('acme/app') });
      expect(lines).toContain('Linear labels not checked: Linear not connected: run `factory up`, then connect Linear.');
    });

    it('criterion 4: without these keys, reads no label and says nothing', async () => {
      expect(await cli(homeWith())).toMatchObject({ read: [], lines: [] });
      const lines: string[] = [];
      await runDoctorCommand({ checkout: '/repo', home: homeWith(), env: {}, out: (line) => lines.push(line), exec: originOn('acme/app') });
      expect(lines.filter((l) => /label/i.test(l))).toEqual([]);
    });
  });

  describe('a project whose spec gate no validator can pass (ORC-421)', () => {
    const homeWith = ({ validators, preset }: { validators?: string[]; preset?: string } = {}) => {
      const home = tempHome();
      const authz = validators ? `\n    authz:\n      validators: ${JSON.stringify(validators)}` : '';
      const ghost = preset ? `\n    preset: ${preset}` : '';
      writeFileSync(join(home, 'factory.yml'), `repos:\n  - id: app\n    github: Acme/App\n    linear_team: APP${authz}${ghost}\n`);
      return home;
    };
    // The checkout's origin names the entry's repository, whatever its case (ORC-480).
    const cli = async (home: string, github = 'acme/app') => {
      const lines: string[] = [];
      await runDoctorCommand({ checkout: '/repo', home, env: {}, out: (line) => lines.push(line), exec: originOn(github) });
      return lines;
    };
    const warned = async (home: string, github?: string) => (await cli(home, github)).filter((l) => l.includes('authz.validators'));

    it('warns, naming authz.validators, of the instance before it needs the GitHub App, without validators', async () => {
      const lines = await cli(homeWith());
      const none = lines.filter((l) => l.includes('authz.validators'));
      expect(none).toHaveLength(1);
      expect(none[0]).toMatch(/^Warning: app: no spec validator \(authz\.validators in factory\.yml\)/);
      expect(lines.indexOf(none[0]!)).toBeLessThan(lines.findIndex((l) => l.includes('GitHub App not configured')));
      expect(await warned(homeWith({ validators: [] }))).toEqual(none);
    });

    it('warns of a lone validator, who cannot approve the tickets they delegate, one id twice counting once', async () => {
      const lone = await warned(homeWith({ validators: ['u-1'] }));
      expect(lone).toHaveLength(1);
      expect(lone[0]).toMatch(/^Warning: app: one spec validator \(authz\.validators in factory\.yml\)/);
      expect(await warned(homeWith({ validators: ['u-1', 'u-1'] }))).toEqual(lone);
    });

    it("says nothing of another repository's project", async () => {
      expect(await warned(homeWith(), 'acme/other')).toEqual([]);
    });

    it('says nothing with two validators, nor of the replay of closed tickets, which approves its own specs', async () => {
      expect(await warned(homeWith({ validators: ['u-1', 'u-2'] }))).toEqual([]);
      expect(await warned(homeWith({ preset: 'factory/fantome' }))).toEqual([]);
    });

    it('lists them in the JSON report, whatever the verdict, and only when there is one', async () => {
      const report = async (api: FakeApi, validatorWarnings?: string[]) => {
        const json: string[] = [];
        await runDoctor({ checkout: '/repo', github: 'acme/app', api, host: goodHost, json: true, out: (line) => json.push(line), ...(validatorWarnings ? { validatorWarnings } : {}) });
        return JSON.parse(json.join('\n')) as unknown;
      };
      expect(await report(new FakeApi([]), ['Warning: app: x'])).toMatchObject({ accepted: true, validatorWarnings: ['Warning: app: x'] });
      expect(await report(new FakeApi([], [], { failWorkflows: true }), ['Warning: app: x'])).toMatchObject({ accepted: false, validatorWarnings: ['Warning: app: x'] });
      expect(await report(new FakeApi([]), [])).not.toHaveProperty('validatorWarnings');
      expect(await report(new FakeApi([]))).not.toHaveProperty('validatorWarnings');
    });
  });

  // ORC-446: the Smee relay's check of the daemon's start (ORC-444), said by doctor too.
  describe('the Smee relay outside the development mode (ORC-446)', () => {
    const homeWith = (extra: string) => {
      const home = tempHome();
      writeFileSync(join(home, 'factory.yml'), `relay:\n  kind: smee\n  url: https://smee.io/abc\n${extra}repos:\n  - id: app\n    github: acme/app\n    linear_team: APP\n`);
      return home;
    };
    const cli = async (home: string, json = false) => {
      const lines: string[] = [];
      const code = await runDoctorCommand({ checkout: '/repo', home, env: {}, out: (line) => lines.push(line), ...(json ? { json } : {}) });
      return { code, lines, relay: lines.filter((l) => l.includes('kind: smee')) };
    };

    it('criterion 1: warns of a config without the marker, before it needs the GitHub App', async () => {
      const { lines, relay } = await cli(homeWith(''));
      expect(relay).toEqual([expect.stringMatching(/^Warning: relay: \{ kind: smee \}.*dev: true.*factory init --dev/)]);
      expect(lines.indexOf(relay[0]!)).toBeLessThan(lines.findIndex((l) => l.includes('GitHub App not configured')));
    });

    it('criterion 1: fails with dev: false, as factory up does, exit 1', async () => {
      const { code, lines, relay } = await cli(homeWith('dev: false\n'));
      expect(code).toBe(1);
      expect(relay).toEqual([expect.stringMatching(/dev: false.*public_url.*factory init --dev/)]);
      expect(lines.join('\n')).not.toContain('GitHub App not configured');
    });

    it('criterion 2: fails with a public_url in the development mode, exit 1', async () => {
      const { code, relay } = await cli(homeWith('dev: true\npublic_url: https://f.example.com\n'));
      expect(code).toBe(1);
      expect(relay).toEqual([expect.stringMatching(/public_url: https:\/\/f\.example\.com.*relay: \{ kind: none \}/)]);
    });

    it('says nothing in the development mode', async () => {
      expect((await cli(homeWith('dev: true\n'))).relay).toEqual([]);
    });

    it('lists the warning in the JSON report, and only when there is one', async () => {
      const report = async (startWarnings?: string[]) => {
        const json: string[] = [];
        await runDoctor({ checkout: '/repo', github: 'acme/app', api: new FakeApi([]), host: goodHost, json: true, out: (line) => json.push(line), ...(startWarnings ? { startWarnings } : {}) });
        return JSON.parse(json.join('\n')) as unknown;
      };
      expect(await report(['Warning: relay: x'])).toMatchObject({ accepted: true, startWarnings: ['Warning: relay: x'] });
      expect(await report([])).not.toHaveProperty('startWarnings');
      expect((await cli(homeWith(''), true)).lines.filter((l) => l.startsWith('Warning: relay'))).toEqual([]);
    });
  });
});

// ORC-463: a SQLite file left from before Postgres (ORC-178), named by doctor as the start names it, never opened.
describe('an old SQLite database in FACTORY_HOME (ORC-463)', () => {
  const homeWithOldDatabases = () => {
    const home = tempHome();
    saveInstance(home, { port: 4160, host: '127.0.0.1', relay: { kind: 'none' }, projects: [] });
    // Not a SQLite file: a doctor that opened one would fail on it.
    for (const name of OLD_DATABASES) writeFileSync(join(home, name), 'not a database');
    return home;
  };

  // The start logs exactly these (bootstrap.test.ts): both say `startRefusals`' warnings.
  it("warns with the start's message, before it needs the GitHub App", async () => {
    const home = homeWithOldDatabases();
    const lines: string[] = [];
    expect(await runDoctorCommand({ checkout: '/repo', home, env: {}, out: (line) => lines.push(line) })).toBe(1);
    const warned = oldDatabaseWarnings(home);
    expect(warned).toHaveLength(2);
    expect(lines.filter((l) => warned.includes(l))).toEqual(warned);
    expect(lines.indexOf(warned[1]!)).toBeLessThan(lines.findIndex((l) => l.includes('GitHub App not configured')));
  });

  it('lists them in the JSON report under startWarnings', async () => {
    const home = homeWithOldDatabases();
    const lines: string[] = [];
    expect(await runDoctorCommand({ checkout: '/repo', home, env: {}, json: true, out: (line) => lines.push(line) })).toBe(1);
    expect(lines).toHaveLength(1);
    expect(JSON.parse(lines[0]!)).toMatchObject({ error: expect.stringContaining('GitHub App not configured'), startWarnings: oldDatabaseWarnings(home) });
  });
});

// ORC-199: a file of the instance from before factory.yml, named by doctor as the start names it, never read.
describe('a config.yaml left in FACTORY_HOME (ORC-199)', () => {
  it("warns with the start's message, in text and in the JSON report", async () => {
    const home = tempHome();
    writeFileSync(join(home, 'config.yaml'), 'port: nope\n');
    const warned = oldInstanceFileWarnings(home);
    expect(warned).toEqual([expect.stringMatching(/^config\.yaml: left from before factory\.yml, not read/)]);
    const lines: string[] = [];
    expect(await runDoctorCommand({ checkout: '/repo', home, env: {}, out: (line) => lines.push(line) })).toBe(1);
    expect(lines).toContain(warned[0]);
    const json: string[] = [];
    await runDoctorCommand({ checkout: '/repo', home, env: {}, json: true, out: (line) => json.push(line) });
    expect(JSON.parse(json[0]!)).toMatchObject({ error: expect.stringContaining('GitHub App not configured'), startWarnings: warned });
  });
});

// ORC-448: every refusal of the daemon's start that its configuration decides, said by doctor, which fails with the same message.
describe("the daemon's start refusals, each one doctor's", () => {
  const exposed: InstanceConfig = { ...local, host: '0.0.0.0', publicUrl: 'https://factory.example' };
  const smee = { kind: 'smee' as const, url: 'https://smee.io/abc' };
  const client = { GH_APP_CLIENT_ID: 'Iv1.client', GH_APP_CLIENT_SECRET: 'client-secret' };
  const signIn = 'dashboard: { logins: [armand] }\n';
  interface Refusal {
    instance?: InstanceConfig;
    noFactoryYml?: boolean;
    factoryYml?: string;
    /** A secrets.json, written as it is. */
    secretsJson?: string;
    env?: NodeJS.ProcessEnv;
    /** What identifies the refusal in the start's message: the start refuses for this reason, not another. */
    reason: RegExp;
  }
  const refusals: Record<string, Refusal> = {
    'no factory.yml': { noFactoryYml: true, reason: /^no factory\.yml in FACTORY_HOME: .*never config\.yaml \(ORC-199\)/ },
    'an invalid instance key in factory.yml': { factoryYml: 'knowledge: nope\n', reason: /^invalid factory\.yml:\n- knowledge: / },
    'an invalid factory.yml': { factoryYml: 'github: { app_id: 456, private_key: env:GH_APP_KEY }\n', reason: /github\.private_key: the environment variable GH_APP_KEY/ },
    'a GitHub App secret its source cannot read': {
      factoryYml: 'secret_sources: { creds: { kind: systemd-creds } }\ngithub: { app_id: 456, private_key: creds:github-key }\n',
      reason: /github\.private_key \(creds:github-key\) could not be read/,
    },
    'half the OAuth client': { env: { GH_APP_CLIENT_ID: 'Iv1.client' }, reason: /^Incomplete GitHub sign-in/ },
    'exposed without the OAuth client': { instance: exposed, reason: /^host: 0\.0\.0\.0 exposes .*github\.client_id/ },
    'exposed without who may sign in': { instance: exposed, env: client, reason: /^host: 0\.0\.0\.0 exposes .*dashboard: \{ logins, org, team \}/ },
    'exposed without an HTTPS publicUrl': { instance: { ...exposed, publicUrl: 'http://factory.example' }, factoryYml: signIn, env: client, reason: /^host: 0\.0\.0\.0 exposes .*set public_url to its https:\/\/ address/ },
    'exposed without secrets_key': { instance: exposed, factoryYml: signIn, env: client, reason: /^host: 0\.0\.0\.0 exposes .*: set secrets_key in factory\.yml/ },
    // ORC-470: on the loopback too, beside Linear.
    'a linear section without secrets_key': { factoryYml: 'linear: { app_client_id: cid }\n', reason: /^Linear's tokens and credentials are kept in secrets\.json, never in clear: set secrets_key in factory\.yml/ },
    'a secrets.json without secrets_key': { secretsJson: '{"linear":{"clientId":"cid","clientSecret":"canary-client-secret-470","webhookSecret":"w"}}', reason: /^Linear's tokens and credentials are kept in secrets\.json, never in clear: set secrets_key in factory\.yml/ },
    'the Smee relay with dev: false': { instance: { ...local, relay: smee, dev: false }, reason: /^relay: \{ kind: smee \}.*\(dev: false\)/ },
    'the Smee relay beside a publicUrl in the development mode': { instance: { ...local, relay: smee, dev: true, publicUrl: 'https://f.example.com' }, reason: /^relay: \{ kind: smee \} in factory\.yml beside public_url/ },
    'half the GitHub App': { env: { GH_APP_ID: '456' }, reason: /^Incomplete GitHub App configuration/ },
    // ORC-490: never left for doctor to report as another installation.
    'a pinned installation that is not an integer': {
      factoryYml: 'github: { app_id: 456, private_key: env:GH_APP_KEY, installation_id: abc }\n',
      env: { GH_APP_KEY: '-----BEGIN PRIVATE KEY-----\nMIIBfake\n-----END PRIVATE KEY-----' },
      reason: /^github\.installation_id: "abc" is not an installation id\. Write the positive integer/,
    },
    'a status no step shows': { factoryYml: 'statuses: { nope: Todo }\n', reason: /^factory\.yml: statuses\.nope: is not a step/ },
    'a step setting of no agent step': { factoryYml: 'budgets: { max_turns: { nope: 3 } }\n', reason: /^factory\.yml: budgets\.max_turns\.nope: not an agent step/ },
    'a Claude token a header cannot carry': { env: { CLAUDE_CODE_OAUTH_TOKEN: 'sk-ant-oat01-x\r\nX-Injected: 1' }, reason: /^CLAUDE_CODE_OAUTH_TOKEN: the Claude token holds a character/ },
  };

  it('fails doctor with the message the start refuses with, exit 1, for each refusal', async () => {
    for (const [name, r] of Object.entries(refusals)) {
      const home = tempHome();
      if (r.noFactoryYml) rmSync(join(home, 'factory.yml'));
      else saveInstance(home, r.instance ?? local);
      if (r.factoryYml !== undefined) appendFileSync(join(home, 'factory.yml'), r.factoryYml);
      if (r.secretsJson !== undefined) writeFileSync(join(home, 'secrets.json'), r.secretsJson);
      const env = r.env ?? {};
      const started = await startRefusal(home, env);
      expect(started, name).toMatch(r.reason);
      const lines: string[] = [];
      const code = await runDoctorCommand({ checkout: '/repo', home, env, out: (line) => lines.push(line) });
      expect({ name, code, refused: lines.includes(started!) }).toEqual({ name, code: 1, refused: true });
    }
  });

  it('takes the secrets it does not read, of a source other than env, as the start takes them read', async () => {
    const home = tempHome();
    saveInstance(home, exposed);
    const claude = 'claude: { runtime: claude-code, default_model: claude-opus-5-5, active: main, accounts: [{ name: main, token: creds:claude }] }\n';
    appendFileSync(join(home, 'factory.yml'), `secret_sources: { creds: { kind: systemd-creds } }\nsecrets_key: creds:secrets-key\n${claude}${signIn}`);
    const lines: string[] = [];
    // The daemon would take the active account's token, never this one.
    await runDoctorCommand({ checkout: '/repo', home, env: { ...client, CLAUDE_CODE_OAUTH_TOKEN: 'sk-ant-oat01-x\r\nX-Injected: 1' }, out: (line) => lines.push(line) });
    expect(lines.filter((l) => l.startsWith('host: 0.0.0.0') || l.startsWith('CLAUDE_CODE_OAUTH_TOKEN'))).toEqual([]);
    expect(lines).toContain(NO_APP);
  });
});

// ORC-456: `--secrets` reads the server secrets the start reads, by its path, and says none of their values.
describe('doctor --secrets', () => {
  const WITNESS = 'witness-value-456';
  const files: Record<string, string> = {
    'secrets.key': `${WITNESS}-key-${'k'.repeat(32)}`,
    'linear-secret': `${WITNESS}-linear`,
    'linear-webhook': `${WITNESS}-webhook`,
    claude: `sk-ant-oat01-${WITNESS}`,
  };
  /** factory.yml with Linear's secrets, secrets_key and the Claude token in a `file` source: `drop` removes one of its files, `open` leaves one readable by others. */
  const sealedHome = (o: { drop?: string; open?: string; values?: Record<string, string> } = {}): string => {
    const home = tempHome();
    saveInstance(home, local);
    const dir = join(home, 'sealed');
    mkdirSync(dir);
    for (const [name, value] of Object.entries({ ...files, ...o.values })) {
      if (name === o.drop) continue;
      // chmod, not writeFileSync's mode, which the umask filters: under 077 the open file would be 0600.
      writeFileSync(join(dir, name), value);
      chmodSync(join(dir, name), name === o.open ? 0o644 : 0o600);
    }
    appendFileSync(
      join(home, 'factory.yml'),
      `secret_sources: { sealed: { kind: file, dir: ${JSON.stringify(dir)} } }\n` +
        'secrets_key: sealed:secrets.key\n' +
        'linear: { app_client_id: cid, client_secret: sealed:linear-secret, webhook_secret: sealed:linear-webhook }\n' +
        'claude: { runtime: claude-code, default_model: claude-opus-5-5, active: main, accounts: [{ name: main, token: sealed:claude }] }\n',
    );
    return home;
  };
  /** doctor in text and in --json, neither saying a value read. */
  const doctorBoth = async (home: string, secrets?: boolean) => {
    const run = async (json: boolean) => {
      const lines: string[] = [];
      const code = await runDoctorCommand({ checkout: '/repo', home, env: {}, secrets, json, teamStatuses: async () => [], out: (line) => lines.push(line) });
      expect(lines.join('\n')).not.toContain(WITNESS);
      return { code, lines };
    };
    const text = await run(false);
    const json = await run(true);
    return { code: text.code, last: text.lines.at(-1), lines: text.lines, jsonCode: json.code, error: (JSON.parse(json.lines.join('\n')) as { error?: string }).error };
  };

  it('changes nothing without --secrets: a sealed secret its source cannot give is not read', async () => {
    const home = sealedHome({ drop: 'claude' });
    expect(await startRefusal(home)).toContain('claude.accounts[0].token (sealed:claude) could not be read');
    expect(await doctorBoth(home)).toMatchObject({ code: 1, last: NO_APP, error: NO_APP });
  });

  it.each([
    { file: { drop: 'secrets.key' }, key: 'secrets_key (sealed:secrets.key)' },
    { file: { drop: 'linear-secret' }, key: 'linear.client_secret (sealed:linear-secret)' },
    { file: { drop: 'claude' }, key: 'claude.accounts[0].token (sealed:claude)' },
    // A file readable by others: no mode bits on Windows, as in the file source's own tests.
    ...(process.platform === 'win32' ? [] : [{ file: { open: 'linear-secret' }, key: 'linear.client_secret (sealed:linear-secret)' }]),
  ])("fails with the start's message, in text as in --json, for $file", async ({ file, key }) => {
    const home = sealedHome(file);
    const message = await startRefusal(home);
    expect(message).toContain(`${key} could not be read`);
    const doctor = await doctorBoth(home, true);
    expect({ code: doctor.code, said: doctor.lines.includes(message!), jsonCode: doctor.jsonCode, error: doctor.error }).toEqual({ code: 1, said: true, jsonCode: 1, error: message });
  });

  it('says no value it read, every secret read or one refused after its read', async () => {
    // Every secret read: doctor goes on to the GitHub App it lacks.
    expect(await doctorBoth(sealedHome(), true)).toMatchObject({ last: NO_APP, error: NO_APP });
    // A Claude token read but refused by the start: its message names the key, never the value.
    const refused = sealedHome({ values: { claude: `sk-ant-${WITNESS}\u0001` } });
    const message = await startRefusal(refused);
    expect(message).toMatch(/the Claude token holds a character/);
    expect(await doctorBoth(refused, true)).toMatchObject({ code: 1, error: message });
  });

  it.each([
    { what: 'not JSON', text: `{"linear": {"accessToken": lin_oauth_${WITNESS}"}}` },
    { what: 'not an object', text: 'null' },
  ])("refuses a secrets.json in clear $what as the start does, which encrypts it with secrets_key; without --secrets, not read", async ({ text }) => {
    const home = sealedHome();
    writeFileSync(join(home, 'secrets.json'), text);
    const message = await startRefusal(home);
    expect(message).toMatch(/^secrets\.json is not (valid JSON|a JSON object)/);
    const doctor = await doctorBoth(home, true);
    expect({ code: doctor.code, said: doctor.lines.includes(message!), jsonCode: doctor.jsonCode, error: doctor.error }).toEqual({ code: 1, said: true, jsonCode: 1, error: message });
    expect(await doctorBoth(home)).toMatchObject({ last: NO_APP, error: NO_APP });
  });

  it('refuses a sealed secrets.json its secrets_key cannot open as the start does, when it connects Linear', async () => {
    const home = sealedHome();
    saveSecrets(home, { linear: { clientId: 'cid', clientSecret: '', webhookSecret: '', accessToken: `${WITNESS}-token` } }, `another-key-${'x'.repeat(32)}`);
    const message = await startRefusal(home);
    expect(message).toMatch(/^secrets\.json could not be decrypted/);
    const doctor = await doctorBoth(home, true);
    expect({ code: doctor.code, said: doctor.lines.includes(message!), jsonCode: doctor.jsonCode, error: doctor.error }).toEqual({ code: 1, said: true, jsonCode: 1, error: message });
  });

  // ORC-494: a file with the sealed format's mark but cut short, never Node's TypeError, which names no file.
  it.each([
    { cut: 'no salt', what: 'its salt', drop: (f: Record<string, unknown>) => ({ ...f, salt: undefined }) },
    { cut: 'no key', what: 'its key', drop: (f: Record<string, unknown>) => ({ ...f, key: undefined }) },
    { cut: 'a key box without tag nor data', what: 'its key', drop: (f: Record<string, unknown>) => ({ ...f, key: { iv: (f['key'] as { iv: string }).iv } }) },
  ])('refuses a sealed secrets.json with $cut as the start does, naming the file', async ({ what, drop }) => {
    const home = sealedHome();
    saveSecrets(home, { linear: { clientId: 'cid', clientSecret: '', webhookSecret: '', accessToken: `${WITNESS}-token` } }, files['secrets.key'] ?? '');
    const path = join(home, 'secrets.json');
    writeFileSync(path, JSON.stringify(drop(JSON.parse(readFileSync(path, 'utf8')) as Record<string, unknown>)));
    const message = await startRefusal(home);
    expect(message).toBe(`secrets.json is encrypted at rest but incomplete: ${what} is missing`);
    const doctor = await doctorBoth(home, true);
    expect({ code: doctor.code, said: doctor.lines.includes(message!), jsonCode: doctor.jsonCode, error: doctor.error }).toEqual({ code: 1, said: true, jsonCode: 1, error: message });
  });

  it('writes nothing to a secrets.json in clear it reads: the start encrypts it, not doctor', async () => {
    const home = sealedHome();
    const clear = JSON.stringify({ linear: { clientId: 'cid', clientSecret: '', webhookSecret: '', accessToken: `${WITNESS}-token` } });
    writeFileSync(join(home, 'secrets.json'), clear);
    await doctorBoth(home, true);
    expect(readFileSync(join(home, 'secrets.json'), 'utf8')).toBe(clear);
  });
});

// ORC-449: the daemon's environment the start refuses (sandboxRefusals), refused by doctor's host check with the start's message.
describe("the daemon's environment the start refuses, doctor's host refuses", () => {
  const started = async (env: NodeJS.ProcessEnv): Promise<string> => {
    const home = tempHome();
    saveInstance(home, { port: 4160, host: '127.0.0.1', relay: { kind: 'none' }, projects: [] });
    return startFactory({ home, log: () => {}, env }).then(
      async (app) => {
        await app.stop();
        return 'started';
      },
      (error: Error) => error.message,
    );
  };

  it('refuses an engine without FACTORY_RUNNER_IMAGE with the message of the start, the engine asked all the same', async () => {
    const env = { FACTORY_CONTAINER_CLI: 'docker' };
    const message = await started(env);
    expect(message).toBe('FACTORY_RUNNER_IMAGE is required with FACTORY_CONTAINER_CLI.');
    const asked = engine(DOCKER_INFO);
    const host = await checkHost(env, asked.exec);
    expect(host).toMatchObject({ engine: 'docker', cgroupV2: true, verdict: 'refused', reasons: [message] });
    expect(asked.calls).toHaveLength(1);
    const { code, lines } = await doctor([], [], { host });
    expect(code).toBe(1);
    expect(lines).toContain(`Host: refused — ${message}`);
  });

  it('refuses an engine neither docker nor podman with the message of the start, without asking it', async () => {
    const env = { FACTORY_CONTAINER_CLI: 'lxc', ...RUNNER };
    const message = await started(env);
    expect(message).toBe('FACTORY_CONTAINER_CLI=lxc: docker or podman expected.');
    const asked = engine(DOCKER_INFO);
    expect(await checkHost(env, asked.exec)).toEqual({ verdict: 'refused', reasons: [message] });
    expect(asked.calls).toEqual([]);
  });

  // ORC-450: refused by the start before anything opens, by doctor alike, in text as in --json.
  const refusedLikeTheStart = async (env: NodeJS.ProcessEnv, expected: string | RegExp) => {
    const message = await started(env);
    expect(message).toMatch(expected);
    const asked = engine(DOCKER_INFO);
    const host = await checkHost(env, asked.exec);
    expect(host).toMatchObject({ engine: 'docker', cgroupV2: true, verdict: 'refused', reasons: [message] });
    const text = await doctor([], [], { host });
    expect(text.code).toBe(1);
    expect(text.lines).toContain(`Host: refused — ${message}`);
    const json = await doctor([], [], { host, json: true });
    expect(json.code).toBe(1);
    expect(JSON.parse(json.text)).toMatchObject({ accepted: false, host: { verdict: 'refused', reasons: [message] } });
  };

  it('refuses a FACTORY_SANDBOX_* limit malformed with the message of the start (ORC-450)', async () => {
    // Each variable's message: sandbox-wiring.test.ts.
    await refusedLikeTheStart({ FACTORY_CONTAINER_CLI: 'docker', ...RUNNER, FACTORY_SANDBOX_PIDS: 'many' }, /^FACTORY_SANDBOX_PIDS=many: a whole number of processes expected/);
  });

  it('refuses a FACTORY_SANDBOX_MEMORY under 6m with the message of the start, giving the minimum (ORC-452)', async () => {
    await refusedLikeTheStart({ FACTORY_CONTAINER_CLI: 'docker', ...RUNNER, FACTORY_SANDBOX_MEMORY: '4m' }, /^FACTORY_SANDBOX_MEMORY=4m: at least 6m expected/);
  });

  it('refuses a daemon without a uid or a gid with the message of the start (ORC-450)', async () => {
    vi.spyOn(process, 'getuid').mockReturnValue(undefined as unknown as number);
    await refusedLikeTheStart({ FACTORY_CONTAINER_CLI: 'docker', ...RUNNER }, 'The sandboxes require a daemon on Linux (uid and gid).');
  });
});

describe('doctor --json on a refusal of the instance configuration (ORC-449)', () => {
  it('stays JSON, the refusal under error', async () => {
    const home = tempHome();
    writeFileSync(join(home, 'factory.yml'), 'port: nope\n');
    const lines: string[] = [];
    const code = await runDoctorCommand({ checkout: '/repo', home, env: {}, json: true, out: (line) => lines.push(line) });
    expect(code).toBe(1);
    expect(lines).toHaveLength(1);
    expect(JSON.parse(lines[0]!)).toMatchObject({ repoPath: '/repo', accepted: false, error: expect.stringMatching(/^invalid factory\.yml:\n- port/), visualProof: { available: false } });
  });

  it('refuses a factory.yml that still lists projects, saying how to rewrite it into repos, as the start refuses it (ORC-480)', async () => {
    const home = tempHome();
    writeFileSync(join(home, 'factory.yml'), 'projects:\n  - { id: app, repo_path: /repo, linear_team_key: APP }\n');
    const lines: string[] = [];
    expect(await runDoctorCommand({ checkout: '/repo', home, env: {}, json: true, out: (line) => lines.push(line), exec: originOn('acme/app') })).toBe(1);
    expect(JSON.parse(lines[0]!)).toMatchObject({ accepted: false, error: expect.stringMatching(/^invalid factory\.yml:\n- projects: replaced by repos \(ORC-480\), one entry per repository/) });
  });

  it("refuses knowledge.repo_path, saying how to rewrite the section, as the start refuses it (ORC-481)", async () => {
    const home = tempHome();
    writeFileSync(join(home, 'factory.yml'), 'knowledge:\n  repo_path: /home/moi/kb\n');
    const lines: string[] = [];
    expect(await runDoctorCommand({ checkout: '/repo', home, env: {}, json: true, out: (line) => lines.push(line), exec: originOn('acme/app') })).toBe(1);
    expect(JSON.parse(lines[0]!)).toMatchObject({ accepted: false, error: expect.stringMatching(/^invalid factory\.yml:\n- knowledge\.repo_path: no longer read \(ORC-481\).*`knowledge: \{ github: <owner>\/<name> \}`/) });
  });

  it('keeps the warnings said before the refusal, as the text says them', async () => {
    const home = tempHome();
    saveInstance(home, { port: 4160, host: '127.0.0.1', relay: { kind: 'smee', url: 'https://smee.io/abc' }, projects: [] });
    const lines: string[] = [];
    expect(await runDoctorCommand({ checkout: '/repo', home, env: { GH_APP_ID: '456' }, json: true, out: (line) => lines.push(line) })).toBe(1);
    expect(JSON.parse(lines.join('\n'))).toMatchObject({ error: expect.stringMatching(/^Incomplete GitHub App configuration/), startWarnings: [expect.stringContaining('smee')] });
  });

  it('stays JSON without the GitHub App', async () => {
    const lines: string[] = [];
    expect(await runDoctorCommand({ checkout: '/repo', home: tempHome(), env: {}, json: true, out: (line) => lines.push(line) })).toBe(1);
    expect(lines).toHaveLength(1);
    expect(JSON.parse(lines[0]!)).toMatchObject({ accepted: false, error: expect.stringContaining('GitHub App not configured') });
  });
});

describe('the host: the engine on cgroup v2, able to set the limits (ORC-208, criterion 1)', () => {
  it("asks the engine of FACTORY_CONTAINER_CLI, not the cgroups of doctor's own process", async () => {
    const dockerEngine = engine(DOCKER_INFO);
    expect(await checkHost({ FACTORY_CONTAINER_CLI: 'docker', ...RUNNER }, dockerEngine.exec)).toMatchObject({
      engine: 'docker',
      cgroupV2: true,
      controllers: ['cpu', 'memory', 'pids'],
      rootless: true,
      verdict: 'accepted',
    });
    expect(dockerEngine.calls).toEqual([['docker', 'info', '--format', '{{json .}}']]);
    const podmanEngine = engine(PODMAN_INFO);
    expect(await checkHost({ FACTORY_CONTAINER_CLI: 'podman', ...RUNNER }, podmanEngine.exec)).toMatchObject({
      engine: 'podman',
      cgroupV2: true,
      controllers: ['cpu', 'memory', 'pids'],
      rootless: true,
      verdict: 'accepted',
    });
    expect(podmanEngine.calls).toEqual([['podman', 'info', '--format', 'json']]);
  });

  it('refuses an engine on cgroups v1 or the hybrid layout', async () => {
    const host = await docker({ ...DOCKER_INFO, CgroupVersion: '1' });
    expect(host).toMatchObject({ cgroupV2: false, verdict: 'refused' });
    const result = await doctor([], [], { host });
    expect(result.code).toBe(1);
    expect(result.text).toContain('cgroup v2');
    expect(result.text).toContain('Result: refused');
    expect(await podman({ host: { ...PODMAN_INFO.host, cgroupVersion: 'v1' } })).toMatchObject({ cgroupV2: false, verdict: 'refused' });
  });

  it('refuses an engine that cannot set one of the process, memory and CPU limits, and names it', async () => {
    // Rootless Docker without `cpu` delegated to its user: the engine says it cannot apply a CPU quota.
    const noCpu = await docker({ ...DOCKER_INFO, CpuCfsQuota: false });
    expect(noCpu).toMatchObject({ verdict: 'refused', controllers: ['memory', 'pids'] });
    expect(noCpu.reasons.join(' ')).toContain('cpu');
    const noPids = await podman({ host: { ...PODMAN_INFO.host, cgroupControllers: ['cpu', 'memory'] } });
    expect(noPids.verdict).toBe('refused');
    expect(noPids.reasons.join(' ')).toContain('pids');
  });

  it('requires only the controllers of the limits set: one at none no longer needs its own (ORC-451)', async () => {
    const asked = (env: NodeJS.ProcessEnv, controllers: string[], host: object = {}) =>
      checkHost({ FACTORY_CONTAINER_CLI: 'podman', ...RUNNER, ...env }, engine({ host: { ...PODMAN_INFO.host, cgroupControllers: controllers, ...host } }).exec);
    // Rootless Podman without `cpu` delegated, the documented way out: FACTORY_SANDBOX_CPUS=none.
    const noCpu = await asked({ FACTORY_SANDBOX_CPUS: 'none' }, ['memory', 'pids']);
    expect(noCpu).toMatchObject({ verdict: 'accepted', controllers: ['memory', 'pids'] });
    expect(noCpu.reasons).toEqual(['rootless podman on cgroup v2, limits through memory, pids']);
    // The limits still set keep requiring theirs.
    const noCpuNoPids = await asked({ FACTORY_SANDBOX_CPUS: '0' }, ['memory']);
    expect(noCpuNoPids.verdict).toBe('refused');
    expect(noCpuNoPids.reasons.join(' ')).toContain('cannot limit through the pids controller(s)');
    expect(noCpuNoPids.reasons.join(' ')).not.toContain('cpu');
    expect((await asked({ FACTORY_SANDBOX_MEMORY: 'none', FACTORY_SANDBOX_PIDS: 'none' }, ['cpu'])).verdict).toBe('accepted');
    // No limit at all: no controller required, the other host checks stay.
    const unlimited = { FACTORY_SANDBOX_PIDS: 'none', FACTORY_SANDBOX_MEMORY: 'none', FACTORY_SANDBOX_CPUS: 'none' };
    expect(await asked(unlimited, [])).toMatchObject({ verdict: 'accepted', reasons: ['rootless podman on cgroup v2, no limit set (FACTORY_SANDBOX_*)'] });
    expect((await asked(unlimited, [], { cgroupManager: 'cgroupfs' })).verdict).toBe('refused');
    // A limit the start refuses: its controller stays required beside the refusal.
    const malformed = await asked({ FACTORY_SANDBOX_CPUS: 'lots' }, ['memory', 'pids']);
    expect(malformed.reasons).toHaveLength(2);
    expect(malformed.reasons[1]).toContain('cannot limit through the cpu controller(s)');
    // Another refusal of the start keeps the limits read: no controller of a limit at none.
    const noImage = await asked({ FACTORY_RUNNER_IMAGE: '', FACTORY_SANDBOX_CPUS: 'none' }, ['memory', 'pids']);
    expect(noImage.reasons).toEqual(['FACTORY_RUNNER_IMAGE is required with FACTORY_CONTAINER_CLI.']);
  });

  it("says a limit's refusal even when the start refuses for another reason first (ORC-455)", async () => {
    const asked = (env: NodeJS.ProcessEnv) =>
      checkHost({ FACTORY_CONTAINER_CLI: 'podman', ...RUNNER, ...env }, engine({ host: { ...PODMAN_INFO.host, cgroupControllers: ['memory', 'pids'] } }).exec);
    const noImage = await asked({ FACTORY_RUNNER_IMAGE: '', FACTORY_SANDBOX_CPUS: 'lots' });
    expect(noImage.verdict).toBe('refused');
    expect(noImage.reasons).toEqual([
      'FACTORY_RUNNER_IMAGE is required with FACTORY_CONTAINER_CLI.',
      expect.stringMatching(/^FACTORY_SANDBOX_CPUS=lots: a number of CPUs/),
      expect.stringContaining('cannot limit through the cpu controller(s)'),
    ]);
    vi.spyOn(process, 'getuid').mockReturnValue(undefined as unknown as number);
    try {
      const noUid = await asked({ FACTORY_SANDBOX_MEMORY: '4m' });
      expect(noUid.reasons.slice(0, 2)).toEqual([
        'The sandboxes require a daemon on Linux (uid and gid).',
        'FACTORY_SANDBOX_MEMORY=4m: at least 6m expected, or 0 / none for no limit.',
      ]);
    } finally {
      vi.restoreAllMocks();
    }
    const otherCli = await checkHost({ FACTORY_CONTAINER_CLI: 'lxc', ...RUNNER, FACTORY_SANDBOX_CPUS: 'lots' }, engine(PODMAN_INFO).exec);
    expect(otherCli.reasons).toEqual([expect.stringContaining('docker or podman expected'), expect.stringMatching(/^FACTORY_SANDBOX_CPUS=lots: /)]);
    // The limit is the start's own refusal: said once.
    const malformed = await asked({ FACTORY_SANDBOX_CPUS: 'lots' });
    expect(malformed.reasons.filter((r) => r.startsWith('FACTORY_SANDBOX_CPUS='))).toHaveLength(1);
  });

  it('refuses a rootless Podman on cgroupfs, which ignores the limits, even with every controller listed', async () => {
    const host = await podman({ host: { ...PODMAN_INFO.host, cgroupManager: 'cgroupfs' } });
    expect(host.verdict).toBe('refused');
    expect(host.reasons.join(' ')).toContain('cgroupfs');
    expect(host.reasons.join(' ')).toContain('loginctl enable-linger');
    // Rootful, cgroupfs sets the limits.
    expect((await podman({ host: { ...PODMAN_INFO.host, cgroupManager: 'cgroupfs', security: { rootless: false } } })).verdict).toBe('accepted');
  });

  it('refuses a rootless Docker off the systemd cgroup driver, which ignores the limits, whatever its flags', async () => {
    // No systemd user session: Docker's rootless docs, `Cgroup Driver: none`.
    const none = await docker({ ...DOCKER_INFO, CgroupDriver: 'none' });
    expect(none.verdict).toBe('refused');
    expect(none.reasons.join(' ')).toContain('none');
    expect(none.reasons.join(' ')).toContain('loginctl enable-linger');
    // A rootless Podman behind the Docker-compatible socket (compose's `docker` CLI): its cgroup manager in CgroupDriver.
    expect((await docker({ ...DOCKER_INFO, CgroupDriver: 'cgroupfs' })).verdict).toBe('refused');
    // Rootful, cgroupfs sets the limits.
    expect((await docker({ ...DOCKER_INFO, CgroupDriver: 'cgroupfs', SecurityOptions: ['name=seccomp,profile=builtin'] })).verdict).toBe('accepted');
  });

  it('on cgroups v1, says no cgroup v2 alone: no delegation advice that linger cannot fix', async () => {
    const host = await podman({ host: { ...PODMAN_INFO.host, cgroupVersion: 'v1', cgroupControllers: [], cgroupManager: 'cgroupfs' } });
    expect(host.verdict).toBe('refused');
    expect(host.reasons).toHaveLength(1);
    expect(host.reasons[0]).toContain('no cgroup v2');
  });

  it('refuses without an engine to ask, and names FACTORY_CONTAINER_CLI', async () => {
    const none = engine(DOCKER_INFO);
    const host = await checkHost({}, none.exec);
    expect(host.verdict).toBe('refused');
    expect(host.reasons.join(' ')).toContain('FACTORY_CONTAINER_CLI');
    expect(none.calls).toEqual([]);
    expect((await checkHost({ FACTORY_CONTAINER_CLI: 'lxc' }, none.exec)).reasons.join(' ')).toContain('docker or podman expected');
  });

  it("names an engine it cannot ask or read, and never tells what it did not read (no cgroupV2, no controllers)", async () => {
    const unreachable = await checkHost({ FACTORY_CONTAINER_CLI: 'docker', ...RUNNER }, engine({}, { code: 1, stderr: 'Cannot connect to the Docker daemon at unix:///var/run/docker.sock' }).exec);
    expect(unreachable.verdict).toBe('refused');
    expect(unreachable.reasons.join(' ')).toContain('Cannot connect to the Docker daemon');
    expect(unreachable).not.toHaveProperty('cgroupV2');
    expect(unreachable).not.toHaveProperty('controllers');
    const serverErrors = await docker({ ServerErrors: ['error during connect'] });
    expect(serverErrors.reasons.join(' ')).toContain('error during connect');
    expect(serverErrors).not.toHaveProperty('cgroupV2');
    // An answer without the cgroup version (an engine too old to report it) is unread, never cgroups v1.
    const unknown = await docker({ MemoryLimit: true });
    expect(unknown.verdict).toBe('refused');
    expect(unknown).not.toHaveProperty('cgroupV2');
    expect(unknown.reasons.join(' ')).not.toContain('cgroups v1');
    const garbled = await checkHost({ FACTORY_CONTAINER_CLI: 'podman', ...RUNNER }, async () => ({ stdout: 'not json', stderr: '', code: 0 }));
    expect(garbled.verdict).toBe('refused');
    expect(garbled).not.toHaveProperty('cgroupV2');
  });

  it('puts the host in the JSON report', async () => {
    const result = await doctor([], [], { json: true, host: await docker({ ...DOCKER_INFO, CgroupVersion: '1' }) });
    const report = JSON.parse(result.text) as { accepted: boolean; host: HostReport };
    expect(report.accepted).toBe(false);
    expect(report.host).toMatchObject({ engine: 'docker', cgroupV2: false, verdict: 'refused' });
  });
});

describe("the default branch's protection (ORC-208, criterion 2)", () => {
  const protection = (p: Partial<BranchProtection>): { fake: FakeOptions } => ({ fake: { protection: { branch: 'main', classic: false, rules: [], pullRequestRulesets: [], ...p } } });
  const pullRequest = (...bypass: string[]) => protection({ rules: ['pull_request'], pullRequestRulesets: bypass.map((b, i) => ({ id: i + 1, bypass: b })) });

  it('refuses a repository whose default branch has neither branch protection nor a ruleset that requires a pull request', async () => {
    const result = await doctor([], [], protection({}));
    expect(result.code).toBe(1);
    expect(result.text).toContain('main');
    expect(result.text).toContain('not protected');
    expect(result.text).toContain('Result: refused');
  });

  it('refuses rulesets that do not require a pull request: a direct push still lands', async () => {
    const result = await doctor([], [], protection({ rules: ['deletion', 'non_fast_forward'] }));
    expect(result.code).toBe(1);
    expect(result.text).toContain('pull_request');
  });

  it('accepts a ruleset that requires a pull request, and a classic protection, whose rules the App cannot read, saying so', async () => {
    const ruleset = await doctor([], [], pullRequest('never'));
    expect(ruleset.code).toBe(0);
    const classic = await doctor([], [], protection({ classic: true }));
    expect(classic.code).toBe(0);
    expect(classic.text).toContain('Administration');
  });

  it.each(['always', 'pull_requests_only', 'exempt'])("refuses a pull request ruleset the factory's App can bypass (%s), and names it", async (bypass) => {
    const result = await doctor([], [], pullRequest(bypass));
    expect(result.code).toBe(1);
    expect(result.text).toContain(`ruleset 1 (${bypass})`);
  });

  it('accepts when one pull request ruleset holds the App, though another lets it bypass', async () => {
    expect((await doctor([], [], pullRequest('always', 'never'))).code).toBe(0);
  });

  it('accepts a classic protection beside a pull request ruleset the App bypasses: that ruleset does not count, nor takes from it', async () => {
    const result = await doctor([], [], protection({ classic: true, rules: ['pull_request'], pullRequestRulesets: [{ id: 4, bypass: 'always' }] }));
    expect(result.code).toBe(0);
    expect(result.text).toContain('Administration');
  });

  it('fails closed when the protection cannot be read', async () => {
    const result = await doctor([], [], { fake: { failProtection: true } });
    expect(result.code).toBe(1);
    expect(result.text).toContain('Cannot read the protection of the default branch');
    expect(result.text).toContain("Result: refused — the default branch's protection cannot be read");
    expect(result.text).not.toContain('is not protected');
  });

  // GitHub returns a ruleset's bypass actors only to an account that can edit it (Administration write), which the App lacks.
  it('accepts a protection with a warning naming the manual check of the bypass actors, which it cannot read (ORC-428)', async () => {
    for (const options of [pullRequest('never'), protection({ classic: true })]) {
      const result = await doctor([], [], options);
      expect(result.code).toBe(0);
      const warning = result.lines.find((line) => line.startsWith('  Warning: bypass actors not read'));
      expect(warning).toBeDefined();
      expect(result.text).toContain('Check by hand what the warning under the default branch names.');
      for (const named of ['Administration', 'Repository admin', 'Organization admin', 'Deploy key', 'gh token', 'Do not allow bypassing the above settings', 'no agent holds such a credential']) {
        expect(warning).toContain(named);
      }
      const json = JSON.parse((await doctor([], [], { json: true, ...options })).text) as { branchProtection: { verdict: string; warnings: string[] } };
      expect(json.branchProtection).toMatchObject({ verdict: 'accepted', warnings: [warning?.trim()] });
    }
  });

  it('adds no bypass warning to a refused protection: the refusal already blocks', async () => {
    const result = await doctor([], [], pullRequest('always'));
    expect(result.code).toBe(1);
    expect(result.text).not.toContain('bypass actors not read');
    expect(result.text).not.toContain('Check by hand what the warning');
  });

  it('puts the protection in the JSON report', async () => {
    const result = await doctor([], [], { json: true, ...protection({ rules: ['deletion'] }) });
    const report = JSON.parse(result.text) as { accepted: boolean; branchProtection: { branch: string; verdict: string } };
    expect(report.accepted).toBe(false);
    expect(report.branchProtection).toMatchObject({ branch: 'main', verdict: 'refused' });
  });
});

describe("the GitHub App's installation permissions (ORC-439, ORC-441, ORC-443)", () => {
  /** How the warning about permissions above the manifest starts (ORC-443). */
  const EXCESS_WARNING = '  Warning: the App is installed with permissions the manifest does not ask for';

  it.each([
    ['administration', 'write', 'Administration'],
    ['administration', 'read', 'Administration'],
    // Organization rulesets: edited with the organization's Administration.
    ['organization_administration', 'write', 'Organization permissions → Administration'],
  ])('refuses an installation holding %s (%s), and says how to remove it', async (permission, level, named) => {
    const result = await doctor([], [], { fake: { permissions: { ...MANIFEST_PERMISSIONS, [permission]: level } } });
    expect(result.code).toBe(1);
    const line = result.lines.find((l) => l.startsWith('GitHub App installation: refused'));
    expect(line).toContain(`${permission} (${level})`);
    expect(line).toContain(named);
    for (const named of ['Permissions & events', 'Administration', 'No access', 'Installed GitHub Apps']) expect(line).toContain(named);
    expect(result.text).toContain('Result: refused — the GitHub App is installed with the Administration permission');
    const json = JSON.parse((await doctor([], [], { json: true, fake: { permissions: { [permission]: level } } })).text) as { accepted: boolean; installation: { verdict: string } };
    expect(json).toMatchObject({ accepted: false, installation: { verdict: 'refused', permissions: { [permission]: level } } });
  });

  it('accepts an installation holding what the manifest asks for, and no more, without a warning', async () => {
    const result = await doctor([], []);
    expect(result.code).toBe(0);
    expect(result.lines.some((l) => l.startsWith('  Warning: the App is installed'))).toBe(false);
    expect(result.text).toContain('GitHub App installation: accepted — installed without the Administration, Workflows or Actions (write) permission');
    const json = JSON.parse((await doctor([], [], { json: true })).text) as { installation: object };
    expect(json.installation).toEqual({ id: 42, permissions: MANIFEST_PERMISSIONS, verdict: 'accepted', reasons: ['installed without the Administration, Workflows or Actions (write) permission'] });
  });

  it('warns, never refuses, when the installation cannot be read (network, authentication), and tells it unchecked', async () => {
    const result = await doctor([], [], { fake: { failInstallation: 'network' } });
    expect(result.code).toBe(0);
    expect(result.text).toContain('GitHub App installation: unchecked');
    const warning = result.lines.find((l) => l.startsWith("  Warning: the App's installation permissions not read"));
    expect(warning).toContain('getaddrinfo ENOTFOUND api.github.com');
    expect(warning).toContain('Administration');
    expect(result.text).toContain('Result: accepted');
    expect(result.text).not.toContain('installed without the Administration, Workflows or Actions (write) permission');
    const json = JSON.parse((await doctor([], [], { json: true, fake: { failInstallation: 'network' } })).text) as { accepted: boolean; installation: { verdict: string; warnings: string[] } };
    expect(json).toMatchObject({ accepted: true, installation: { verdict: 'unchecked', warnings: [warning?.trim()] } });
  });

  it('refuses an answer it cannot read: never taken for an installation without Administration (ORC-273)', async () => {
    const result = await doctor([], [], { fake: { failInstallation: 'unreadable' } });
    expect(result.code).toBe(1);
    expect(result.text).toContain('GitHub App installation: refused — Cannot read the installation\'s permissions: GitHub API GET /repos/acme/app/installation: unreadable answer');
    expect(result.text).toContain("Result: refused — the GitHub App installation's permissions cannot be read");
  });

  // With Workflows, the App could push a workflow that exposes the secrets after doctor read the workflows (ORC-441).
  it.each(['write', 'read'])('refuses an installation holding workflows (%s), and says how to remove it', async (level) => {
    const result = await doctor([], [], { fake: { permissions: { ...MANIFEST_PERMISSIONS, workflows: level } } });
    expect(result.code).toBe(1);
    const line = result.lines.find((l) => l.startsWith('GitHub App installation: refused'));
    expect(line).toContain(`workflows (${level})`);
    for (const named of ['secrets', 'Permissions & events', 'Repository permissions → Workflows', 'No access', 'Installed GitHub Apps']) expect(line).toContain(named);
    expect(line).not.toContain('Administration');
    expect(result.text).toContain('Result: refused — the GitHub App is installed with the Workflows permission');
    const json = JSON.parse((await doctor([], [], { json: true, fake: { permissions: { workflows: level } } })).text) as { accepted: boolean; installation: { verdict: string } };
    expect(json).toMatchObject({ accepted: false, installation: { verdict: 'refused', permissions: { workflows: level } } });
  });

  it('refuses an installation holding both Administration and Workflows, and names both', async () => {
    const result = await doctor([], [], { fake: { permissions: { ...MANIFEST_PERMISSIONS, administration: 'write', workflows: 'write' } } });
    expect(result.code).toBe(1);
    const line = result.lines.find((l) => l.startsWith('GitHub App installation: refused'));
    for (const named of ['administration (write)', 'workflows (write)']) expect(line).toContain(named);
    expect(result.text).toContain('Result: refused — the GitHub App is installed with the Administration and Workflows permissions');
  });

  // With Actions at write, the daemon could dispatch a workflow with secrets on a branch it pushed (ORC-443).
  it('refuses an installation holding actions: write, and says to set it back to read-only (ORC-443)', async () => {
    const permissions = { ...MANIFEST_PERMISSIONS, actions: 'write' };
    const result = await doctor([], [], { fake: { permissions } });
    expect(result.code).toBe(1);
    const line = result.lines.find((l) => l.startsWith('GitHub App installation: refused'));
    expect(line).toContain('actions (write)');
    for (const named of ['dispatch', 'secrets', 'Repository permissions → Actions', 'Read-only', 'Installed GitHub Apps']) expect(line).toContain(named);
    expect(line).not.toContain('No access');
    expect(line).toContain('actions is Read-only');
    expect(result.text).toContain('Result: refused — the GitHub App is installed with the Actions (write) permission');
    const json = JSON.parse((await doctor([], [], { json: true, fake: { permissions } })).text) as { accepted: boolean; installation: object };
    expect(json).toMatchObject({ accepted: false, installation: { verdict: 'refused', permissions: { actions: 'write' } } });
    // Refused, not also warned.
    expect(json.installation).not.toHaveProperty('warnings');
  });

  it('warns about Organization Members above read', async () => {
    const result = await doctor([], [], { fake: { permissions: { ...MANIFEST_PERMISSIONS, members: 'write' } } });
    expect(result.lines.find((l) => l.startsWith(EXCESS_WARNING))).toContain('members (write, the manifest asks Read-only)');
  });

  it('refuses Actions and Workflows together, and names both', async () => {
    const result = await doctor([], [], { fake: { permissions: { ...MANIFEST_PERMISSIONS, actions: 'write', workflows: 'write' } } });
    expect(result.code).toBe(1);
    expect(result.text).toContain('Result: refused — the GitHub App is installed with the Workflows and Actions (write) permissions');
  });

  it.each([
    ['secrets', 'write'],
    ['environments', 'write'],
    ['repository_hooks', 'read'],
    // Above the manifest's level: as much in excess as a permission it leaves out.
    ['statuses', 'write'],
  ])('accepts an installation holding %s (%s), which the manifest does not ask for, with a warning naming it (ORC-443)', async (permission, level) => {
    const permissions = { ...MANIFEST_PERMISSIONS, [permission]: level };
    const result = await doctor([], [], { fake: { permissions } });
    expect(result.code).toBe(0);
    expect(result.text).toContain('GitHub App installation: accepted');
    const warning = result.lines.find((l) => l.startsWith(EXCESS_WARNING));
    expect(warning).toContain(`${permission} (${level}, `);
    for (const named of ['Permissions & events', 'docs/github-app-manifest.json', 'Installed GitHub Apps']) expect(warning).toContain(named);
    expect(result.text).toMatch(/Result: accepted — .*the one under the GitHub App installation/);
    const json = JSON.parse((await doctor([], [], { json: true, fake: { permissions } })).text) as { accepted: boolean };
    expect(json).toMatchObject({ accepted: true, installation: { verdict: 'accepted', warnings: [warning?.trim()] } });
  });

  it('names every permission in excess in one warning', async () => {
    const result = await doctor([], [], { fake: { permissions: { ...MANIFEST_PERMISSIONS, secrets: 'write', environments: 'read' } } });
    const warnings = result.lines.filter((l) => l.startsWith(EXCESS_WARNING));
    expect(warnings).toHaveLength(1);
    for (const named of ['secrets (write, ', 'environments (read, ']) expect(warnings[0]).toContain(named);
  });

  it('names the level each permission in excess goes back to', async () => {
    const result = await doctor([], [], { fake: { permissions: { ...MANIFEST_PERMISSIONS, statuses: 'write', secrets: 'write' } } });
    const warning = result.lines.find((l) => l.startsWith(EXCESS_WARNING));
    expect(warning).toContain('statuses (write, the manifest asks Read-only)');
    expect(warning).toContain('secrets (write, not in the manifest: No access)');
  });

  // docs/github.md asks for it when the dashboard is gated on an org or a team (ORC-399); above read, it warns.
  it('does not warn about a permission below the manifest, nor about Organization Members at read', async () => {
    const result = await doctor([], [], { fake: { permissions: { ...MANIFEST_PERMISSIONS, contents: 'read', members: 'read' } } });
    expect(result.code).toBe(0);
    expect(result.lines.some((l) => l.startsWith('  Warning: the App is installed'))).toBe(false);
  });

  it('keeps the warning of a permission in excess beside a refusal, without naming the refused one in it', async () => {
    const result = await doctor([], [], { fake: { permissions: { ...MANIFEST_PERMISSIONS, secrets: 'write', workflows: 'write' } } });
    expect(result.code).toBe(1);
    const warning = result.lines.find((l) => l.startsWith(EXCESS_WARNING));
    expect(warning).toContain('secrets (write, ');
    expect(warning).not.toContain('workflows');
  });

  it('tells the installation beside the other verdicts when the workflows cannot be read', async () => {
    const result = await doctor([], [], { fake: { failWorkflows: true, permissions: { administration: 'write' } } });
    expect(result.code).toBe(1);
    expect(result.text).toContain('GitHub App installation: refused');
  });
});

describe("the knowledge base's repository, which the daemon reads and pushes with the App's token (ORC-481)", () => {
  it('accepts it when the installation covers it with Contents in write, and says so', async () => {
    const result = await doctor([], [], { knowledge: 'acme/notes' });
    expect(result.code).toBe(0);
    expect(result.text).toContain("Knowledge base acme/notes: accepted — the App's installation covers it with Contents (write): the daemon clones it, pulls it and pushes its notes with its token");
    const json = JSON.parse((await doctor([], [], { json: true, knowledge: 'acme/notes' })).text) as { knowledge: object };
    expect(json.knowledge).toEqual({ github: 'acme/notes', installation: 42, verdict: 'accepted', reasons: [expect.stringContaining('Contents (write)')] });
  });

  it('refuses it when the installation reads it only, and says how to grant the push', async () => {
    const result = await doctor([], [], { knowledge: 'acme/notes', fake: { knowledge: { ...MANIFEST_PERMISSIONS, contents: 'read' } } });
    expect(result.code).toBe(1);
    const line = result.lines.find((l) => l.startsWith('Knowledge base acme/notes: refused'));
    for (const named of ['Contents (read)', 'Repository permissions → Contents', 'Read and write', 'Installed GitHub Apps']) expect(line).toContain(named);
    expect(result.text).toContain('Result: refused — the GitHub App cannot push to the knowledge base acme/notes');
  });

  it('refuses it when the App is not installed on it, and says to add it to the installation', async () => {
    const result = await doctor([], [], { knowledge: 'acme/notes', fake: { knowledge: new Error('GitHub API GET /repos/acme/notes/installation: 404 Not Found') } });
    expect(result.code).toBe(1);
    const line = result.lines.find((l) => l.startsWith('Knowledge base acme/notes: refused'));
    expect(line).toContain('404 Not Found');
    expect(line).toContain('Install the App on acme/notes');
  });

  it('says nothing of a knowledge base without one in factory.yml', async () => {
    const result = await doctor([], []);
    expect(result.text).not.toContain('Knowledge base');
    expect(JSON.parse((await doctor([], [], { json: true })).text)).not.toHaveProperty('knowledge');
  });

  it("keeps its verdict when the workflows cannot be read", async () => {
    const result = await doctor([], [], { knowledge: 'acme/notes', fake: { failWorkflows: true, knowledge: { contents: 'read' } } });
    expect(result.code).toBe(1);
    expect(result.text).toContain('Knowledge base acme/notes: refused');
  });
});

describe('the installation factory.yml pins (github.installation_id), which the daemon asks every token of (ORC-489)', () => {
  it('accepts the target and the knowledge base when the pinned installation covers both', async () => {
    const result = await doctor([], [], { knowledge: 'acme/notes', pinned: 42 });
    expect(result.code).toBe(0);
    expect(result.text).toContain('GitHub App installation: accepted');
    expect(result.text).toContain('Knowledge base acme/notes: accepted');
  });

  it('refuses a knowledge base another installation covers, naming it and how to fix it', async () => {
    const result = await doctor([], [], { knowledge: 'acme/notes', pinned: 42, fake: { knowledgeInstallationId: 77 } });
    expect(result.code).toBe(1);
    const line = result.lines.find((l) => l.startsWith('Knowledge base acme/notes: refused'));
    for (const named of ['installation 77 of the App covers acme/notes, not the pinned installation 42', 'add acme/notes to installation 42', 'Repository access', 'github.installation_id']) expect(line).toContain(named);
    expect(result.text).toContain('GitHub App installation: accepted');
    expect(result.text).toContain('Result: refused — the pinned GitHub App installation 42 does not cover the knowledge base acme/notes');
    const json = JSON.parse((await doctor([], [], { json: true, knowledge: 'acme/notes', pinned: 42, fake: { knowledgeInstallationId: 77 } })).text) as { knowledge: object };
    expect(json.knowledge).toMatchObject({ github: 'acme/notes', installation: 77, pinned: 42, verdict: 'refused' });
  });

  it('refuses a target repository another installation covers, naming it and how to fix it', async () => {
    const result = await doctor([], [], { pinned: 42, fake: { installationId: 77 } });
    expect(result.code).toBe(1);
    const line = result.lines.find((l) => l.startsWith('GitHub App installation: refused'));
    for (const named of ['installation 77 of the App covers acme/app, not the pinned installation 42', 'add acme/app to installation 42', 'github.installation_id']) expect(line).toContain(named);
    expect(result.text).toContain('Result: refused — the pinned GitHub App installation 42 does not cover acme/app.');
  });

  it("names the pin as the cause when its token cannot read the repository's workflows, as GitHub answers then", async () => {
    // The token of an installation that does not cover the repository: 422 on its request, so no workflow nor protection is read.
    const fake = { installationId: 77, failWorkflows: true, failProtection: true, permissions: { administration: 'write' } };
    const result = await doctor([], [], { pinned: 42, fake });
    expect(result.code).toBe(1);
    expect(result.lines.at(-1)).toBe('Result: refused — the pinned GitHub App installation 42 does not cover acme/app: its token cannot read the repository (Cannot read the workflows: 403 Resource not accessible).');
    // That installation's permissions are none of the daemon's: not judged.
    expect(result.text).not.toContain('Administration');
    const json = JSON.parse((await doctor([], [], { json: true, pinned: 42, fake })).text) as { error: string; installation: object };
    expect(json.error).toContain('the pinned GitHub App installation 42 does not cover acme/app');
    expect(json.installation).toEqual({ id: 77, pinned: 42, verdict: 'refused', reasons: [expect.stringContaining('installation 77 of the App covers acme/app')] });
  });

  it('compares nothing without a pin: any installation of the App is the one the daemon finds', async () => {
    const result = await doctor([], [], { knowledge: 'acme/notes', fake: { installationId: 77, knowledgeInstallationId: 78 } });
    expect(result.code).toBe(0);
    expect(result.text).not.toContain('pinned');
  });
});
