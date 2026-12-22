import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { FakeCheckRunner } from '../../src/adapters/checks/fake.js';
import { FakeForge } from '../../src/adapters/forge/fake.js';
import { FakePublisher } from '../../src/adapters/publisher/fake.js';
import { CachedRoleResolver } from '../../src/adapters/roles/cached.js';
import type { ProjectAuthz } from '../../src/adapters/roles/types.js';
import { FakeRunner } from '../../src/adapters/runner/fake.js';
import { FakeSandboxProvider } from '../../src/adapters/sandbox/fake.js';
import { SecretReader } from '../../src/adapters/secrets/reader.js';
import { openSecretSources, SECRET_SOURCE_KINDS } from '../../src/adapters/secrets/registry.js';
import type { SecretSource } from '../../src/adapters/secrets/types.js';
import { FakeTracker } from '../../src/adapters/tracker/fake.js';
import { FakeWorkspaces } from '../../src/adapters/workspace/fake.js';
import type { WorkspaceManager } from '../../src/adapters/workspace/types.js';
import type { Workflow } from '../../src/core/workflow.js';
import { parseRepoConfig, type RepoConfig } from '../../src/config/repo-config.js';
import { saveAgentOutput } from '../../src/core/agent-output.js';
import { EventBus } from '../../src/server/live-feed.js';
import { FakeClock } from '../../src/core/clock.js';
import { Daemon, type DaemonDeps, type ProjectRuntime } from '../../src/runtime/daemon.js';
import { queueCapacity, Scheduler } from '../../src/runtime/capacity.js';
import { TimerService } from '../../src/runtime/timers.js';
import { fantome } from '../../src/presets/fantome.js';
import { preset, presetWorkflow } from '../../src/presets/workflow.js';
import { Replays } from '../../src/ghost/delegate.js';
import type { Role } from '../../src/core/authz.js';
import type { EventPayloads, EventType, FactoryEvent, LogicalState, Taint } from '../../src/core/types.js';
import type { VisualShooter } from '../../src/adapters/browser/types.js';
import type { CleanVerifier, CleanVerifyRequest } from '../../src/core/clean-verify.js';
import type { Verifier } from '../../src/core/verify.js';
import type { EffectRetry } from '../../src/runtime/outbox.js';
import { recordWrite } from '../../src/adapters/tracker/linear/labels.js';
import { MemoryStore } from '../../src/store/memory-store.js';
import type { Store } from '../../src/store/types.js';
import type { Faults } from './faults.js';
import type { TestPreset } from './test-preset.js';
import { withTestEffects, workflowWith, workflowWithoutAiReview, type WorkflowOverrides } from './workflow-with.js';

export const packDir = join(import.meta.dirname, '../../packs/standard');

/**
 * `factory/default`'s workflow with `overrides` on top (`workflowWith`).
 * Without `aiReview`, `dev`'s end goes straight to Human Review, as before ORC-183, instead of starting the AI review's two
 * lenses, and `fix-ci`'s end starts no review either (ORC-184): what the scenarios of the other steps, the properties and the
 * recorded journals run on, their runs and moves counted without the review's. The review's own scenarios
 * (`test/scenarios/review.test.ts`), the review loop's property and the golden replay run the workflow as it ships.
 * Without `fullChain`, the delegation starts at `build`, what most scenarios test; with it, at the preset's entry, as it ships
 * (ORC-395): `intake`, the spec and its gate, `tests`, the red check and the freeze come first (`test/helpers/chain.ts`).
 */
export function loadTestWorkflow(overrides?: WorkflowOverrides, o: { aiReview?: boolean; fantome?: boolean; fullChain?: boolean; entry?: string; statuses?: Record<string, string> } = {}): Workflow {
  const entry = o.entry ?? (o.fullChain ? preset.entry : 'build');
  const settings = o.statuses ? { statuses: o.statuses } : {};
  // The fixes that go back through the review (ORC-184) keep their reply and leave the ticket where it is, as before (`withoutAiReview`).
  const base = o.fantome ? presetWorkflow(fantome, settings) : o.aiReview ? presetWorkflow(preset, settings, entry) : workflowWithoutAiReview(entry, settings);
  return workflowWith(overrides, base);
}

/** `.factory/config.yml` with the repository's test command, the one the red check runs (ORC-391). */
export const withTestCommand =
  (command = 'npm test --') =>
  async (): Promise<RepoConfig> =>
    parseRepoConfig(`commands:\n  test: ${JSON.stringify(command)}\n`);

/**
 * A move from Human Review back to In Progress starts `dev-feedback`, as the pack did before ORC-190: a start a human makes at
 * will, for the scenarios about what such a start reads or waits behind (a test effect since ORC-392). Over `o` (a test preset's), if given.
 */
export function withMoveBack(o: WorkflowOverrides = {}): WorkflowOverrides {
  return { ...o, effects: { ...o.effects, 'status.changed': { to: 'dev', effects: [{ kind: 'start_run', job: 'dev-feedback', input: 'feedback' }] } } };
}

/** REL-1 delegated, its dev run held by the runner: it stays `running` until released. */
export async function heldRun(h: ReturnType<typeof createHarness>): Promise<string> {
  h.tracker.addIssue({ identifier: 'REL-1', title: 'Export CSV' });
  h.runner.enqueue({ hold: true });
  await h.send('ticket.delegated', { linearSessionId: 'ls-1' });
  return (await h.ticket()).activeRunId!;
}

/**
 * The database of one harness (ORC-228). `connect` opens a store on it, read on the harness's
 * simulated clock (leases, backoffs, due rows), as a process does at its start: once when the
 * harness is created, then at each `restart`, always on the same database.
 */
export type HarnessDatabase = (now: () => number) => Store;

/** A MemoryStore: a single store, which every life of the harness reconnects to. */
function memoryDatabase(): HarnessDatabase {
  let store: MemoryStore | undefined;
  return (now) => (store ??= new MemoryStore(now));
}

let createDatabase: () => HarnessDatabase = memoryDatabase;

/**
 * Where the harnesses created from now on keep their state: a MemoryStore each by
 * default, a Postgres database each in the `scenarios-pg` project (test/helpers/pg-harness.ts).
 */
export function useHarnessDatabases(create: () => HarnessDatabase): void {
  createDatabase = create;
}

/**
 * A store as one process sees it: `kill()` is that process dying (`kill -9`). From then on none of
 * its calls reaches the database and none of their results comes back: a call not started never
 * starts; one under way runs to its end in the database, but its caller never hears of it. That is
 * a commit sent just before the death: a transaction cut before its commit, rolled back, is what a
 * really killed process gives (ORC-163, `crash-after-decision.ts`, and the `decide.after` fault of
 * `faults.ts`, which throws inside the transaction as it kills). The process's timers and pending
 * promises are left as they are, frozen on the store.
 *
 * `gate` puts an adapter of the same process behind the same death (ORC-163): once killed, the
 * process calls nothing outside any more (no comment, no activity, no run), and a call under way
 * that acted never answers.
 */
export function mortal(store: Store): { store: Store; kill(): void; gate<T extends object>(target: T): T; settled(): Promise<void> } {
  let dead = false;
  const never = new Promise<never>(() => {});
  /** The store calls under way: `settled` waits for them. */
  const inflight = new Set<Promise<unknown>>();
  const proxy = new Proxy(store, {
    get(target, prop, receiver) {
      const value: unknown = Reflect.get(target, prop, receiver);
      if (typeof value !== 'function') return value;
      return (...args: unknown[]) => {
        if (dead) return never;
        // A wrapper that throws or answers synchronously is handled like any store call.
        const call = Promise.resolve().then(() => (value as (...a: unknown[]) => unknown).apply(target, args));
        const done = call.then(
          () => void inflight.delete(done),
          () => void inflight.delete(done),
        );
        inflight.add(done);
        return call.then(
          (v) => (dead ? never : v),
          (err: unknown) => (dead ? never : Promise.reject(err)),
        );
      };
    },
  });
  /** A call of the live process, as it answers (synchronously or not); nothing once it is dead. */
  const call = (f: (...a: unknown[]) => unknown, self: unknown, args: unknown[]): unknown => {
    if (dead) return never;
    let result: unknown;
    try {
      result = f.apply(self, args);
    } catch (err) {
      if (dead) return never;
      throw err;
    }
    if (dead) return never;
    if (result instanceof Promise) {
      return result.then(
        (v: unknown) => (dead ? never : v),
        (err: unknown) => (dead ? never : Promise.reject(err)),
      );
    }
    return result;
  };
  const gate = <T extends object>(target: T): T =>
    new Proxy(target, {
      apply: (t, self, args: unknown[]) => call(t as (...a: unknown[]) => unknown, self, args),
      get(t, prop) {
        // Read at each call: a test that replaces an adapter's method (`h.tracker.moveTo = …`) is seen.
        const value: unknown = Reflect.get(t, prop, t);
        if (typeof value !== 'function') return value;
        return (...args: unknown[]) => call(value as (...a: unknown[]) => unknown, t, args);
      },
    });
  const settled = async (): Promise<void> => {
    while (inflight.size > 0) await Promise.all(inflight);
  };
  return { store: proxy, kill: () => void (dead = true), gate, settled };
}

/** The harnesses made in this file, once it asked for it (`trackHarnesses`): their shutdown. */
let tracked: Set<() => Promise<void>> | undefined;

/**
 * For the tests that share one database and empty it between them (ORC-290): without it, the background
 * work of the previous test's harness (a run that finishes) wrote its `attempt:id-1:finished` into the next
 * test's inbox, and finished a run of the same id there. From now on, each harness of this file is
 * recorded; the function returned, for `afterEach`, shuts each one down as `restart()` does (every run
 * stopped, nothing left to do), waits for its store calls under way, then kills it: nothing it started
 * reaches the database after that. Opt-in, so that the other files keep no harness alive.
 */
export function trackHarnesses(): () => Promise<void> {
  const mine = (tracked ??= new Set());
  return async () => {
    const stops = [...mine];
    mine.clear();
    await Promise.all(stops.map((stop) => stop()));
  };
}

export function createHarness(
  opts: {
    /** What the test changes of `factory/default`'s workflow (`workflowWith`). */
    workflow?: WorkflowOverrides;
    /** `concurrency` of factory.yml (ORC-203). */
    concurrency?: number;
    preset?: TestPreset;
    verify?: Verifier;
    /** The clean check itself; by default its verdict comes from `checks`. */
    cleanVerify?: CleanVerifier;
    /** The dry run itself (ORC-408); by default the real one, which a scenario without a forge cannot run. */
    dryRunner?: DaemonDeps['dryRunner'];
    /** The daemon's git env for a private forge (ORC-442). */
    gitAuth?: DaemonDeps['gitAuth'];
    /** The default branch's head and the files of the dry run's fingerprint there (ORC-409): given, a delegated ticket waits for the dry run. */
    dryRunFiles?: DaemonDeps['dryRunFiles'];
    /** An instance without the GitHub App or the sandboxes: it cannot publish (ORC-125). */
    noPublisher?: boolean;
    /** `false`: a daemon without sandboxes and without a stand-in for `verify` (`DaemonDeps.verify`). */
    hostChecks?: boolean;
    /**
     * A store to run on instead of the harness's own database (the Postgres schema a SIGKILLed child
     * left). It keeps its own clock: `advance` then moves no lease or backoff of it.
     */
    store?: Store;
    /** Wraps each store opened on the database (one that fails on purpose), whatever the database. */
    wrapStore?: (store: Store) => Store;
    /** Lease of a claimed outbox row (ORC-149); the orchestrator's default otherwise. */
    effectLeaseMs?: number;
    /** Retries of an inbox row whose processing throws (ORC-149); the orchestrator's default otherwise. */
    processRetry?: { attempts: number; baseMs: number };
    /** Retries of an effect that throws (ORC-150); default one attempt: a failed effect dies at once and blocks its ticket. */
    effectRetry?: EffectRetry;
    /**
     * The project's designations (ORC-186): given, the orchestrator resolves the roles of human events
     * through the harness's tracker (team members) and forge (repo permissions), and checks the matrix.
     */
    authz?: Partial<Pick<ProjectAuthz, 'maintainers' | 'validators' | 'githubLogins'>>;
    /**
     * The fault planned along the chain, and the ledger of the visible calls (ORC-163): each life of
     * the harness gets its store and its tracker and runner wrapped by it (`faults.ts`).
     */
    faults?: Faults;
    /** The simulated clock, for a process that must go on from a time another one reached (the chaos daemon). */
    clock?: FakeClock;
    /** `required_labels` of the project's entry (ORC-509). */
    requiredLabels?: string[];
    /** `required_merge_labels` of the project's entry (ORC-510). */
    requiredMergeLabels?: string[];
    /** More projects of the same Linear team as `p` (ORC-291), like it. */
    extraProjects?: string[];
    /** More projects of the same Linear team as `p` that replay closed tickets (ORC-497): without effects, never routed by Linear. */
    replayProjects?: string[];
    /** One reconciliation of a project (ORC-185), run by the `reconcile` effect of its timer. */
    reconcile?: (project: ProjectRuntime) => Promise<void>;
    /** Runs in `sandboxes` (ORC-204), the ticket's session dirs in a temporary dir; on the host otherwise. */
    sandboxed?: boolean;
    commandTimeoutMs?: DaemonDeps['commandTimeoutMs'];
    fullReadPaths?: DaemonDeps['fullReadPaths'];
    /** What the runner gets of the repository (ORC-211), from the config the launch read. */
    repoVariables?: DaemonDeps['repoVariables'];
    /** The sources the setup reads besides `env`, always open as in production (ORC-308). */
    secretSources?: Record<string, SecretSource>;
    /** The daemon's environment the `env` source reads (ORC-308): empty by default, so an `env:` secret fails its setup. */
    secretEnv?: NodeJS.ProcessEnv;
    /** `.factory/config.yml` as the launch reads it on the default branch (ORC-209 C); the socle by default. */
    repoConfig?: DaemonDeps['repoConfig'];
    /** Real git workspaces on the project's `mirror` (ORC-479) in place of the fake ones, which `workspaces` then is not. */
    git?: { workspaces: WorkspaceManager; mirror: string };
    /** `budgets.per_ticket_tokens` and `budgets.on_usage_limit` of factory.yml (ORC-340, ORC-216). */
    perTicketTokens?: number;
    onUsageLimit?: 'wait';
    /** `acknowledge` of factory.yml (ORC-380): a comment by default. */
    acknowledge?: DaemonDeps['acknowledge'];
    /** `spec` of factory.yml (ORC-382): where a version of the spec is published, `SPEC_PUBLICATION` by default. */
    specPublication?: DaemonDeps['specPublication'];
    /** Why the configuration lets no ticket reach its end (ORC-350): no launch while any. */
    configProblems?: readonly string[];
    /** The policy in front of every text it publishes (ORC-214); without a secret scan by default. */
    outputPolicy?: DaemonDeps['outputPolicy'];
    /** The browser of the visual proof (ORC-176), with sandboxes; its captures kept in a temporary dir. */
    visualShooter?: VisualShooter;
    /** The start recipes of the knowledge base (ORC-386). */
    previewRecipes?: DaemonDeps['previewRecipes'];
    /** The fingerprint of the files that decide how the application starts (ORC-406); none by default. */
    startFingerprint?: DaemonDeps['startFingerprint'];
    /** `dev`'s end starts the AI review, as the pack ships it (ORC-183); off by default: `loadTestWorkflow`. */
    aiReview?: boolean;
    /** The delegation starts at the preset's entry, `intake`, as it ships (ORC-395); at `build` by default: `loadTestWorkflow`. */
    fullChain?: boolean;
    /** Another step the delegation starts at, over `fullChain`: a chain with no spec before it (ORC-517). */
    entry?: string;
    /** `statuses` of factory.yml (ORC-382): the Linear status each step shows; ORC-170's by default. */
    statuses?: Record<string, string>;
    /** Another pack than the standard one (a copy a test changed, ORC-236): its skills and settings. */
    packDir?: string;
    /** Where the runs' transcripts are, as a test writes them: the answer agent reads the session at work there (ORC-182). */
    transcriptsDir?: string;
    /** The project without effects (ORC-231), its effects kept in a temporary dir (`keptEffectsDir`): or `{ keptEffectsDir: false }`, nowhere. */
    noEffect?: boolean | { keptEffectsDir: false };
    /** The `factory/fantome` preset's workflow (ORC-231), driven by its steps, and no effects, as the preset always has none. */
    fantome?: boolean;
    /**
     * The replay of closed tickets (ORC-376): each life delegates the replays of the store's `ghost_*` tables kept under `dir` to the
     * project, as the daemon does (`delegateReplays`), the start of each ticket made at `startTime`. Its runs have sandboxes when
     * `sandboxed` (above) says so.
     */
    replays?: { dir: string; startTime: number };
  } = {},
) {
  if (opts.workflow !== undefined && opts.preset) throw new Error('createHarness: pass workflow or preset, not both');
  const pack = opts.packDir ?? packDir;
  const workflow = loadTestWorkflow(opts.workflow ?? opts.preset?.workflow, { aiReview: opts.aiReview, fantome: opts.fantome, fullChain: opts.fullChain, entry: opts.entry, statuses: opts.statuses });
  const clock = opts.clock ?? new FakeClock(Date.UTC(2026, 9, 10, 9, 0));
  const given = opts.store;
  const database: HarnessDatabase = given ? () => given : createDatabase();
  const tracker = new FakeTracker(Object.values(workflow.states));
  const forge = new FakeForge();
  const runner = new FakeRunner(clock);
  const workspaces = new FakeWorkspaces();
  /** What the daemon prepares worktrees with: the fake, or a test's real git (`git`). */
  const workspacesInUse: WorkspaceManager = opts.git?.workspaces ?? workspaces;
  const checks = new FakeCheckRunner(opts.verify);
  const sandboxes = new FakeSandboxProvider();
  const secrets = new SecretReader({ ...openSecretSources(undefined, SECRET_SOURCE_KINDS, opts.secretEnv ?? {}), ...opts.secretSources });
  const publisher = new FakePublisher(forge);
  const sessionsDir = opts.sandboxed ? mkdtempSync(join(tmpdir(), 'factory-sessions-')) : undefined;
  const runsDir = opts.sandboxed ? mkdtempSync(join(tmpdir(), 'factory-runs-')) : undefined;
  const visualProof = opts.visualShooter && { shooter: opts.visualShooter, artifactsDir: mkdtempSync(join(tmpdir(), 'factory-artifacts-')) };
  /** The orchestrator's log lines, every life of it. */
  const logs: { level: string; message: string }[] = [];
  if (opts.fantome) opts.noEffect ??= true;
  const keptEffectsDir = opts.noEffect === true ? mkdtempSync(join(tmpdir(), 'factory-kept-')) : undefined;
  const project: ProjectRuntime = {
    id: 'p', mirror: opts.git?.mirror ?? '/repo', github: 'acme/app', teamKey: 'REL', workflow,
    ...(opts.noEffect ? { effects: 'none' as const } : {}),
    ...(opts.fantome ? { replay: true as const } : {}),
    ...(opts.requiredLabels ? { requiredLabels: opts.requiredLabels } : {}),
    ...(opts.requiredMergeLabels ? { requiredMergeLabels: opts.requiredMergeLabels } : {}),
  };
  const authz = opts.authz && { teamKey: 'REL', github: 'acme/app', maintainers: [], validators: [], githubLogins: {}, ...opts.authz };
  /** One life of the process: its store and its adapters, all of them silent once it is killed. */
  const connect = () => {
    // The effects a test's workflow adds to its decisions (ORC-392): none without them.
    let store = withTestEffects(database(() => clock.now()));
    if (opts.wrapStore) store = opts.wrapStore(store);
    let kill = () => {};
    const view = opts.faults?.life(() => kill());
    const life = mortal(view ? view.store(store) : store);
    kill = life.kill;
    const outside = {
      tracker: life.gate(view ? view.tracker(tracker) : tracker),
      runner: life.gate(view ? view.runner(runner) : runner),
      forge: life.gate(forge),
      forgeWriter: life.gate(forge),
      // The visual proof's captures, on the fake forge's `factory/artifacts` (ORC-407).
      captureHost: life.gate(forge),
      ...(opts.noPublisher ? {} : { publisher: life.gate(publisher) }),
      workspaces: life.gate(workspacesInUse),
      ...(opts.hostChecks === false ? {} : { verify: life.gate(checks.run) }),
      originUrl: async () => '/origin',
      // The clean check is proved by itself (clean-verify.test.ts, the isolation suite): a scenario decides its verdict through the same fake.
      // A human's push (ORC-159) is checked on the commit pushed, not on the worktree.
      cleanVerify: opts.cleanVerify ?? (async (req: CleanVerifyRequest) => ({ ...(req.commands.length ? await life.gate(checks.run)(req.worktree, [...req.commands], undefined, {}) : { ok: true, failures: [] }), sha: req.head ?? (await workspacesInUse.head(req.worktree)) ?? 'head', tree: 'clean-tree' })),
      // The proxy's journal of a run (ORC-296) beside its refusals log: a test writes both.
      ...(sessionsDir ? { sandboxes: life.gate(sandboxes), sessionsDir, runsDir, runnerImage: 'factory/runner:test', egressJournal: (id: string) => join(runsDir!, id, 'egress.jsonl') } : {}),
      ...(opts.dryRunner ? { dryRunner: opts.dryRunner } : {}),
      gitAuth: opts.gitAuth,
      ...(opts.dryRunFiles ? { dryRunFiles: opts.dryRunFiles } : {}),
      ...(visualProof ? { visualProof } : {}),
      ...(opts.previewRecipes ? { previewRecipes: opts.previewRecipes } : {}),
      ...(opts.startFingerprint ? { startFingerprint: opts.startFingerprint } : {}),
      ...(keptEffectsDir ? { keptEffectsDir } : {}),
      ...(opts.transcriptsDir ? { transcriptsDir: opts.transcriptsDir } : {}),
    };
    // As the daemon's (ORC-376): the replays of the store this life reads, delegated through the orchestrator it builds.
    const replays = opts.replays && new Replays({
      store: life.store, tracker: outside.tracker, projects: [project.id], dir: opts.replays.dir, sandboxes: !!opts.sandboxed,
      accept: (e): Promise<boolean> => orch.accept(e), now: () => clock.now(), log: (level, message) => void logs.push({ level, message }), startTime: async () => opts.replays!.startTime,
    });
    return { ...life, outside: { ...outside, ...(replays ? { replays } : {}) } };
  };
  let life = connect();
  // The fake build does what its skill says: it ends on a `submit_result` (ORC-136), on the store of the living process.
  runner.submit = (runId, output) => saveAgentOutput(life.store, runId, output);
  let n = 0;
  // The bus of the process alive now, which a dashboard reads (ORC-301): each life has its own, as a process does.
  let bus: EventBus;
  const build = ({ store, outside, gate }: ReturnType<typeof connect>) => new Daemon({
    store,
    clock,
    bus: (() => {
      bus = new EventBus();
      bus.subscribe((m) => void (m.kind === 'log' && logs.push({ level: m.level, message: m.message })));
      return bus;
    })(),
    scheduler: new Scheduler(store, queueCapacity(opts.concurrency)),
    ...outside,
    projects: [
      project,
      ...(opts.extraProjects ?? []).map((id) => ({ ...project, id, mirror: `/${id}`, github: `acme/${id}` })),
      ...(opts.replayProjects ?? []).map((id) => ({ ...project, id, mirror: `/${id}`, github: `acme/${id}`, effects: 'none' as const, replay: true as const })),
    ],
    packDir: pack,
    agentEnv: (r) => ({ FACTORY_RUN_TOKEN: r.token }),
    newId: () => `id-${++n}`,
    activityIntervalMs: 0,
    inboxRetry: { attempts: 3, baseMs: 1 },
    effectLeaseMs: opts.effectLeaseMs,
    processRetry: opts.processRetry,
    effectRetry: opts.effectRetry ?? { attempts: 1, baseMs: 1, capMs: 1 },
    // Each life resolves roles through its own adapters and keeps its own cache, as a process does.
    reconcile: opts.reconcile,
    // As the daemon records the factory's own label writes (ORC-346).
    labelsWritten: (projectId, ticketId, written) => recordWrite(store, projectId, ticketId, written),
    fullReadPaths: opts.fullReadPaths,
    ...(opts.commandTimeoutMs ? { commandTimeoutMs: opts.commandTimeoutMs } : {}),
    repoVariables: opts.repoVariables,
    readSecrets: (refs) => secrets.read(refs),
    repoConfig: opts.repoConfig,
    perTicketTokens: opts.perTicketTokens,
    onUsageLimit: opts.onUsageLimit,
    acknowledge: opts.acknowledge,
    specPublication: opts.specPublication,
    configProblems: opts.configProblems,
    outputPolicy: opts.outputPolicy,
    roles: authz && new CachedRoleResolver({ projects: (id) => (id === 'p' ? authz : undefined), team: gate(tracker), repo: outside.forge, now: () => clock.now() }),
  });
  let orch = build(life);
  // Holds nothing between ticks (ORC-161): the timers live in the store, a restart loses none.
  const timerService = (store: Store) => new TimerService(store, clock, () => orch.wake());
  let timers = timerService(life.store);
  let seq = 0;
  // The process alive at the end of the test, read then: a restart replaces it.
  tracked?.add(async () => {
    orch.stopAll();
    await Promise.all([orch.drained(), timers.stop()]);
    await life.settled();
    life.kill();
  });

  /**
   * `signed`: the event's signed actor and taint, as the Linear ingestion stamps them (ORC-160); and its roles, as the daemon's
   * resolver stamps them (ORC-186), for a harness without `authz`, which resolves none.
   */
  async function send<T extends EventType>(type: T, payload: EventPayloads[T], ticketId = 'REL-1', signed: { actor?: string; taint?: Taint; roles?: readonly Role[] } = {}): Promise<void> {
    if (type === 'status.changed') showStatus(ticketId, (payload as EventPayloads['status.changed']).to);
    await orch.accept({ id: `t-${++seq}`, type, at: clock.now(), projectId: 'p', ticketId, ...signed, payload } as FactoryEvent);
    await orch.drained();
  }

  /** As in Linear, whose webhook follows the change: the fake issue shows the status a `status.changed` tells. */
  function showStatus(ticketId: string, to: LogicalState | null): void {
    const issue = tracker.issues.get(ticketId);
    const name = to && project.workflow.states[to];
    if (issue && name) issue.stateName = name;
  }

  /**
   * Moves the simulated clock: the runs' duration caps, the timers due in the database (fired
   * through the inbox, ORC-161), and the leases and backoffs of the outbox and the queue, which the
   * store reads on the same clock.
   */
  async function advance(ms: number): Promise<void> {
    clock.advance(ms);
    runner.tick();
    await timers.tick();
    // The heartbeat, as the daemon's would by then: the leases of the attempts (ORC-220).
    await orch.supervise();
    // The worker's poll, as the daemon's loop would by then: rows held by a backoff or a lease go again.
    await orch.poll();
    await orch.drained();
  }

  /**
   * Another process over the same database, as `factory up` does on restart. `clean` (default): a
   * graceful shutdown first. `brutal`: the process dies as under `kill -9` (`mortal`): no stop, no
   * drain, no cleanup. Its claims stay in the database until their lease expires on the simulated
   * clock (`advance`); what it held in memory is gone.
   */
  async function restart({ mode = 'clean' }: { mode?: 'clean' | 'brutal' } = {}): Promise<void> {
    if (mode === 'clean') {
      orch.stopAll();
      await Promise.all([orch.drained(), timers.stop()]);
    } else {
      life.kill();
    }
    life = connect();
    orch = build(life);
    timers = timerService(life.store);
    await orch.recover();
    await orch.replayInbox();
    await orch.drained();
  }

  /** Another daemon over the same database, alive beside this one (ORC-344): its own connection, its own memory, the same runner and engine. */
  function another(): Daemon {
    return build(connect());
  }

  return {
    clock, tracker, forge, runner, workspaces, checks, sandboxes, secrets, publisher, sessionsDir, runsDir, logs,
    send, advance, restart, another, project,
    /** The project's authorization, when the harness resolves roles (`authz`). */
    authz,
    /** One pass of the daemon's delegation of the replayed tickets (ORC-376), and what it started. */
    async delegateReplays(): Promise<void> {
      await life.outside.replays?.delegate();
      await orch.drained();
    },
    get orch() {
      return orch;
    },
    get bus() {
      return bus;
    },
    /** The store of the process alive now; a brutal restart leaves the dead one's frozen. */
    get store() {
      return life.store;
    },
    ticket: async (id = 'REL-1') => (await life.store.getTicket('p', id))!,
  };
}
