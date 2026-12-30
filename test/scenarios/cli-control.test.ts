import { spawnSync } from 'node:child_process';
import { mkdtempSync, statSync, writeFileSync } from 'node:fs';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import { nothingReached, runDryRunCommand, runStatusCommand, runStopCommand, type ControlDeps, dryRunWaitMs, delay } from '../../src/cli/control.js';
import type { DryRun } from '../../src/core/dry-run.js';
import { EventBus } from '../../src/server/live-feed.js';
import { newTicketState, type FactoryEvent } from '../../src/core/types.js';
import { createApp, type ServerDeps } from '../../src/server/app.js';
import { listenCliSocket } from '../../src/server/cli-socket.js';
import { RUN_LEASE_MS } from '../../src/store/types.js';
import { PRODUCT_NAME } from '../../src/product.js';
import { createHarness, heldRun } from '../helpers/harness.js';

type H = ReturnType<typeof createHarness>;

/** The two commands against the daemon's own API, in this process, as ORC-220's criterion 4 asks; what they submit, kept. */
function control(h: H, extra: Partial<ServerDeps> = {}) {
  const submitted: FactoryEvent[] = [];
  const app = createApp({
    store: h.store,
    bus: new EventBus(),
    clock: h.clock,
    submit: (e) => {
      submitted.push(e);
      return h.orch.accept(e);
    },
    isPaused: () => h.orch.isPaused(),
    linearWebhook: () => ({ status: 200 }),
    githubWebhook: async () => ({ status: 200 }),
    linearConnected: () => true,
    capacity: () => ({ dev: { used: 1, total: 3 }, questions: { used: 0, total: 2 } }),
    transcriptsDir: mkdtempSync(join(tmpdir(), 'factory-cli-')),
    ...extra,
  });
  const lines: string[] = [];
  const deps: ControlDeps = { api: 'http://127.0.0.1:4100', out: (l) => void lines.push(l), fetch: (url, init) => app.request(url, init) };
  return { ...deps, lines, app, submitted };
}

describe('factory status and factory stop (ORC-220)', () => {
  it('status shows a run under way: its ticket, its job, since when', async () => {
    const h = createHarness();
    const runId = await heldRun(h);
    await h.advance(5 * 60_000);
    const c = control(h);
    expect(await runStatusCommand(c, h.clock.now())).toBe(0);
    // Neither dev slots nor dollars (ORC-194, ORC-200).
    expect(c.lines[0]).toBe('Linear: connected · queue: 0 waiting');
    expect(c.lines).toContain('  REL-1  dev  Export CSV');
    expect(c.lines).toContain(`    run ${runId}: dev, for 5 min`);
    expect(c.lines.join('\n')).not.toMatch(/\$|slots|paused/);
  });

  it('status tells a lease expired that nothing took up yet, and a blocked ticket its reason', async () => {
    const h = createHarness();
    const runId = await heldRun(h);
    h.clock.advance(RUN_LEASE_MS + 1);
    const c = control(h);
    await runStatusCommand(c, h.clock.now());
    expect(c.lines.some((l) => l.includes(runId) && l.includes('lease expired'))).toBe(true);
    await runStopCommand(c, 'REL-1');
    await h.orch.drained();
    c.lines.length = 0;
    await runStatusCommand(c, h.clock.now());
    expect(c.lines).toContain('  REL-1  dev (blocked)  Export CSV');
    expect(c.lines).toContain('    Stopped on request');
  });

  it('stop goes to the project holding the ticket, not to a copy that only waited for its repo (ORC-316)', async () => {
    const copy = (projectId: string, patch: object) => ({ ...newTicketState(projectId, 'REL-1', 'T', 'dev', 1), ...patch });
    const tickets = [copy('api', { delegated: true, blocked: true, blockKind: 'pickup', awaitingRepo: ['api', 'web'] }), copy('web', { delegated: true })];
    const asked: string[] = [];
    const fetch = (url: string) => {
      asked.push(url);
      return Response.json(url.endsWith('/api/state') ? { tickets } : {});
    };
    expect(await runStopCommand({ api: 'http://d', out: () => {}, fetch }, 'REL-1')).toBe(0);
    expect(asked.at(-1)).toBe('http://d/api/tickets/web/REL-1/stop');
  });

  it('stop stops the run, one the daemon reattached to included', async () => {
    const h = createHarness();
    const runId = await heldRun(h);
    await h.restart({ mode: 'brutal' });
    const c = control(h);
    expect(await runStopCommand(c, 'REL-1')).toBe(0);
    expect(c.lines).toEqual(['Stop requested for REL-1.']);
    await h.orch.drained();
    expect((await h.store.getRun(runId))!.status).toBe('stopped');
    expect(await h.ticket()).toMatchObject({ blocked: true, blockReason: 'Stopped on request' });
    expect((await h.ticket()).activeRunId).toBeUndefined();
  });

  it('stop refuses a ticket the factory does not know', async () => {
    const c = control(createHarness());
    expect(await runStopCommand(c, 'REL-9')).toBe(1);
    expect(c.lines[0]).toContain('REL-9 unknown');
  });

  // ORC-399: off the loopback the daemon asks for a GitHub sign-in the CLI cannot give: each command says so, and never that
  // it took the command.
  it('says what to do when the daemon is down or asks for a GitHub sign-in, and never that it took the command', async () => {
    const lines: string[] = [];
    const deps = { api: 'http://127.0.0.1:1', out: (l: string) => void lines.push(l) };
    const down = async () => Promise.reject(new Error('fetch failed'));
    const signIn = async () => new Response('{"error":"sign in with GitHub first"}', { status: 401 });
    const SIGN_IN = 'Access refused by the daemon: off the loopback, it asks for a GitHub sign-in, which only the dashboard gives.';
    expect(await runStatusCommand({ ...deps, fetch: down })).toBe(1);
    expect(lines.at(-1)).toContain('factory up');
    expect(await runStopCommand({ ...deps, fetch: signIn }, 'REL-1')).toBe(1);
    expect(lines.at(-1)).toBe(SIGN_IN);
    expect(await runStopCommand({ ...deps, fetch: down }, 'REL-1')).toBe(1);
    expect(lines.at(-1)).toContain('factory up');
    expect(lines.join('\n')).not.toMatch(/Stop requested/);
  });
});

/** ORC-409: `factory dry-run <project>` asks the daemon to run the dry run, and prints it once recorded. */
describe('factory dry-run', () => {
  const FINGERPRINT = { setup: 'a'.repeat(64), image: 'factory/runner:test', lockfiles: {}, config: null, hash: 'b'.repeat(64) };
  const dryRun = (ok: boolean): DryRun => ({
    id: 'dry-1', projectId: 'p', sha: 'c'.repeat(40), target: 'main', ok, fingerprint: FINGERPRINT, commands: ['npm test'], startedAt: 0, endedAt: 1,
    breaks: ok ? [] : [{ kind: 'dependency', step: 'setup', command: 'npm ci', detail: 'a dependency is missing: No matching version found for left-pad@9.9.9', output: 'npm error code ETARGET\nnpm error notarget' }],
  });

  it('runs it through the daemon, which records it, and prints it green', async () => {
    const h = createHarness({ sandboxed: true, dryRunner: async (req) => ({ ...dryRun(true), id: req.runId }) });
    const c = control(h, { dryRun: (id) => h.orch.dryRun(id) });
    expect(await runDryRunCommand(c, 'p')).toBe(0);
    expect(c.lines.at(-1)).toBe(`Dry run of p on ${'c'.repeat(12)}: green (npm test).`);
    expect(await h.store.lastDryRun('p')).toMatchObject({ ok: true });
  });

  it('prints the warnings of the dry run under its verdict (ORC-532)', async () => {
    const h = createHarness();
    const c = control(h, { dryRun: async () => ({ ...dryRun(true), warnings: ['Warning: Node'] }) });
    expect(await runDryRunCommand(c, 'p')).toBe(0);
    expect(c.lines.slice(1)).toEqual([`Dry run of p on ${'c'.repeat(12)}: green (npm test).`, 'Warning: Node']);
  });

  it('red, it prints each break with its cause and what the command printed, and fails', async () => {
    const h = createHarness();
    const c = control(h, { dryRun: async () => dryRun(false) });
    expect(await runDryRunCommand(c, 'p')).toBe(1);
    expect(c.lines.slice(1)).toEqual([
      `Dry run of p on ${'c'.repeat(12)}: red (npm test).`,
      '  dependency, setup `npm ci`: a dependency is missing: No matching version found for left-pad@9.9.9',
      '    | npm error code ETARGET',
      '    | npm error notarget',
      expect.stringContaining('The tickets of p are refused while its dry run is red'),
    ]);
  });

  it('a setup that declares setup_secrets (ORC-461) is red, the secrets named: 1', async () => {
    const h = createHarness();
    const secret: DryRun = { ...dryRun(false), commands: [], breaks: [{ kind: 'secret', step: 'config', command: '.factory/config.yml', detail: '.factory/config.yml declares setup_secrets (NPM_TOKEN) for its setup, and verify does not run such a setup', output: '' }] };
    const c = control(h, { dryRun: async () => secret });
    expect(await runDryRunCommand(c, 'p')).toBe(1);
    expect(c.lines.slice(1)).toEqual([
      `Dry run of p on ${'c'.repeat(12)}: red.`,
      '  secret, config `.factory/config.yml`: .factory/config.yml declares setup_secrets (NPM_TOKEN) for its setup, and verify does not run such a setup',
      expect.stringContaining('The tickets of p are refused while its dry run is red'),
    ]);
  });

  describe('on a commit or a branch (ORC-524)', () => {
    const asked = (run: DryRun) => {
      const calls: unknown[] = [];
      const c = control(createHarness(), { dryRun: async (id, at) => (calls.push([id, at]), run) });
      return { c, calls };
    };
    const NOT_GATING = 'The tickets of p are not affected: only the dry run of the default branch gates them.';

    it('--sha: the commit goes to the daemon, and the output names it', async () => {
      const { c, calls } = asked({ ...dryRun(true), target: 'commit' });
      expect(await runDryRunCommand(c, 'p', { sha: 'c'.repeat(40) })).toBe(0);
      expect(calls).toEqual([['p', { sha: 'c'.repeat(40) }]]);
      expect(c.lines.slice(1)).toEqual([`Dry run of p on commit ${'c'.repeat(12)}: green (npm test).`, NOT_GATING]);
    });

    it('--branch: the output names the branch and the commit, and a red one refuses no ticket', async () => {
      const { c, calls } = asked({ ...dryRun(false), target: 'commit', branch: 'feat/x' });
      expect(await runDryRunCommand(c, 'p', { branch: 'feat/x' })).toBe(1);
      expect(calls).toEqual([['p', { branch: 'feat/x' }]]);
      expect(c.lines[1]).toBe(`Dry run of p on branch feat/x (${'c'.repeat(12)}): red (npm test).`);
      expect(c.lines.at(-1)).toBe(NOT_GATING);
      expect(c.lines.join('\n')).not.toContain('are refused');
    });

    it.each([
      [{ sha: 'abc1234' }, 'a full commit sha expected'],
      [{ sha: 'main' }, 'a full commit sha expected'],
      [{ branch: '-x' }, 'a branch name expected'],
      [{ branch: 'a:b' }, 'a branch name expected'],
      [{ branch: '' }, 'a branch name expected'],
      [{ sha: 'c'.repeat(40), branch: 'feat/x' }, 'a commit or a branch, not both'],
    ])('the route refuses %o before any dry run: 1', async (at, why) => {
      const { c, calls } = asked(dryRun(true));
      expect(await runDryRunCommand(c, 'p', at)).toBe(1);
      expect(c.lines.at(-1)).toBe(`No dry run recorded (400): ${why}.`);
      expect(calls).toEqual([]);
    });

    it('a daemon older than the CLI, which ran the default branch instead, is said: 1', async () => {
      const { c } = asked(dryRun(true));
      expect(await runDryRunCommand(c, 'p', { branch: 'feat/x' })).toBe(1);
      expect(c.lines.at(-1)).toBe('The daemon ran the dry run of the default branch instead, and recorded it (green): restart it, then run this again.');
    });

    it('no control character of what the code printed reaches the terminal', async () => {
      const { c } = asked({ ...dryRun(false), target: 'commit', commands: ['npm test\r\u001b[2K'], breaks: [{ kind: 'failure', step: 'command', command: 'npm test', detail: 'bell\u0007', output: '\u001b]52;c;eHg=\u0007\u009b31mFAIL\ta\rDry run of p: green.' }] });
      await runDryRunCommand(c, 'p', { sha: 'c'.repeat(40) });
      // eslint-disable-next-line no-control-regex -- what must not reach the terminal.
      expect(c.lines.join('\n')).not.toMatch(/[\u0000-\u0008\u000B-\u001F\u007F-\u009F]/);
      expect(c.lines).toContain('    | ]52;c;eHg=31mFAIL\ta');
      expect(c.lines).toContain('    | Dry run of p: green.');
    });

    it('a refusal quoting the output is printed without its control characters', async () => {
      const c = control(createHarness(), { dryRun: async () => Promise.reject(new Error('npm ci: \u001b]52;c;eHg=\u0007 ECONNREFUSED')) });
      expect(await runDryRunCommand(c, 'p', { branch: 'feat/x' })).toBe(1);
      expect(c.lines.at(-1)).toBe('No dry run recorded (409): npm ci: ]52;c;eHg= ECONNREFUSED.');
    });

    it('the route refuses a query it does not know, never running the default branch in its place', async () => {
      const { c, calls } = asked(dryRun(true));
      expect((await c.app.request('/api/projects/p/dry-run?brnach=x', { method: 'POST' })).status).toBe(400);
      expect(calls).toEqual([]);
    });
  });

  it('one that cannot run records nothing, and says why', async () => {
    const h = createHarness();
    const c = control(h, { dryRun: (id) => h.orch.dryRun(id) });
    expect(await runDryRunCommand(c, 'p')).toBe(1);
    expect(c.lines.at(-1)).toMatch(/^No dry run recorded \(409\): a dry run runs in the sandboxes: FACTORY_CONTAINER_CLI/);
    expect(await h.store.lastDryRun('p')).toBeUndefined();
  });

  it('over HTTP, without fetch, which gives up on an answer after 5 minutes', async () => {
    const server = createServer((req, res) => {
      expect([req.method, req.url]).toEqual(['POST', '/api/projects/p/dry-run']);
      res.setHeader('content-type', 'application/json');
      res.end(JSON.stringify(dryRun(true)));
    });
    await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
    const fetchSpy = vi.spyOn(globalThis, 'fetch');
    try {
      const lines: string[] = [];
      expect(await runDryRunCommand({ api: `http://127.0.0.1:${(server.address() as AddressInfo).port}`, out: (l) => void lines.push(l) }, 'p')).toBe(0);
      expect(lines.at(-1)).toContain('green');
      expect(fetchSpy).not.toHaveBeenCalled();
    } finally {
      fetchSpy.mockRestore();
      await new Promise((r) => server.close(r));
    }
  });

  it.skipIf(process.platform === 'win32')("goes through the daemon's Unix socket too", async () => {
    const h = createHarness();
    const { app, lines, ...http } = control(h, { dryRun: async () => dryRun(true) });
    const socket = join(mkdtempSync(join(tmpdir(), 'factory-home-')), 'cli', 'factory.sock');
    const server = (await listenCliSocket(app, socket, { host: 'srv-1', log: () => {} }))!;
    try {
      expect(await runDryRunCommand({ ...http, fetch: () => expect.unreachable(), socket }, 'p')).toBe(0);
      expect(lines.at(-1)).toContain('green');
    } finally {
      await new Promise((r) => server.close(r));
    }
  });
});

// ORC-405: an exposed daemon asks every HTTP request for a GitHub sign-in (ORC-399); on its server, the CLI goes through the
// Unix socket in FACTORY_HOME instead, which the file's mode guards.
describe.skipIf(process.platform === 'win32')("the CLI through the daemon's Unix socket (ORC-405)", () => {
  /** An exposed daemon's app, with its socket in a fresh FACTORY_HOME; every HTTP request refused as the sign-in refuses it. */
  async function exposed() {
    const h = createHarness();
    const { app, submitted, lines, ...http } = control(h, { githubLogin: { authorizeUrl: () => 'https://github.test/authorize', signIn: async (login) => ({ login, allowed: false }) } });
    const socket = join(mkdtempSync(join(tmpdir(), 'factory-home-')), 'cli', 'factory.sock');
    const server = await listenCliSocket(app, socket, { host: 'srv-1', log: () => {} });
    return { h, app, server: server!, socket, submitted, lines, deps: { ...http, socket } };
  }
  const close = (s: Server) => new Promise((r) => s.close(r));

  // Criterion 1: status and stop work on the server of an exposed daemon, without a GitHub sign-in.
  it('runs status and stop on an exposed daemon, without a GitHub sign-in, as cli:<host>', async () => {
    const { h, server, submitted, lines, deps } = await exposed();
    try {
      await heldRun(h);
      expect(await runStatusCommand(deps, h.clock.now())).toBe(0);
      expect(lines).toContain('  REL-1  dev  Export CSV');
      expect(await runStopCommand(deps, 'REL-1')).toBe(0);
      expect(lines.at(-1)).toBe('Stop requested for REL-1.');
      await h.orch.drained();
      // Checked on the matrix as an operator (ORC-186), and decided: the ticket is stopped.
      expect(submitted.map((e) => [e.type, e.actor, e.roles])).toEqual([['control.stop', 'cli:srv-1', ['operator']]]);
      expect(await h.ticket()).toMatchObject({ blocked: true, blockReason: 'Stopped on request' });
    } finally {
      await close(server);
    }
  });

  it("is the factory user's alone: mode 0600 in a folder 0700, and gone once the daemon closes it", async () => {
    const { server, socket } = await exposed();
    const st = statSync(socket);
    expect(st.isSocket()).toBe(true);
    expect(st.mode & 0o777).toBe(0o600);
    expect(statSync(dirname(socket)).mode & 0o777).toBe(0o700);
    expect(st.uid).toBe(process.getuid!());
    await close(server);
    expect(() => statSync(socket)).toThrow(/ENOENT/);
  });

  it("leaves another daemon's socket, never a file that is not a socket, and binds anew over what a daemon killed left", async () => {
    const first = await exposed();
    const logs: string[] = [];
    const log = (l: string) => void logs.push(l);
    // A second daemon on the same FACTORY_HOME: the first keeps its socket, and the CLI still reaches it.
    expect(await listenCliSocket(first.app, first.socket, { host: 'srv-2', log })).toBeUndefined();
    await heldRun(first.h);
    expect(await runStopCommand(first.deps, 'REL-1')).toBe(0);
    expect(first.submitted.map((e) => e.actor)).toEqual(['cli:srv-1']);
    const notASocket = join(mkdtempSync(join(tmpdir(), 'factory-home-')), 'factory.sock');
    writeFileSync(notASocket, 'kept');
    expect(await listenCliSocket(first.app, notASocket, { host: 'srv-1', log })).toBeUndefined();
    expect(logs).toEqual([
      `CLI socket: ${first.socket} is held by another daemon: the CLI goes through HTTP on the loopback`,
      `CLI socket: ${notASocket} is not a socket, left as it is: the CLI goes through HTTP on the loopback`,
    ]);
    // What a kill -9 leaves: the socket file, nothing listening on it (a child killed with its server open).
    const stale = join(mkdtempSync(join(tmpdir(), 'factory-home-')), 'factory.sock');
    spawnSync(process.execPath, ['-e', `require('node:net').createServer().listen(${JSON.stringify(stale)}, () => process.kill(process.pid, 'SIGKILL'))`], { stdio: 'ignore' });
    expect(statSync(stale).isSocket()).toBe(true);
    const again = await listenCliSocket(first.app, stale, { host: 'srv-3', log });
    expect(again).toBeDefined();
    expect(await runStopCommand({ ...first.deps, socket: stale }, 'REL-1')).toBe(0);
    expect(first.submitted.map((e) => e.actor)).toEqual(['cli:srv-1', 'cli:srv-3']);
    await close(again!);
    await close(first.server);
  });

  // Without the socket (a client machine, a daemon not started), today's HTTP on the loopback.
  it('falls back to HTTP on the loopback when there is no socket, or nothing listens on it', async () => {
    const { server, socket, lines, deps } = await exposed();
    await close(server);
    const asked: string[] = [];
    const http = async (url: string) => {
      asked.push(url);
      return new Response('{"error":"sign in with GitHub first"}', { status: 401 });
    };
    expect(await runStatusCommand({ ...deps, fetch: http })).toBe(1);
    expect(asked).toEqual(['http://127.0.0.1:4100/api/state']);
    expect(lines.at(-1)).toBe(`Access refused by the daemon: off the loopback, it asks for a GitHub sign-in, which only the dashboard gives. On the server, the CLI goes through ${socket}: run it there as the factory's user (over SSH from elsewhere).`);
    writeFileSync(socket, '');
    expect(await runStatusCommand({ ...deps, fetch: http })).toBe(1);
    expect(asked).toHaveLength(2);
  });

  // A FACTORY_HOME deep enough to put its socket past the OS's limit (108 bytes on Linux): EINVAL, ENAMETOOLONG on macOS.
  it('falls back to HTTP on the loopback when the socket path is too long to connect to (ORC-431)', async () => {
    const c = control(createHarness());
    const asked: string[] = [];
    const tooLong = join(tmpdir(), 'x'.repeat(200), 'factory.sock');
    expect(await runStatusCommand({ ...c, socket: tooLong, fetch: (url, init) => (asked.push(url), c.fetch!(url, init)) })).toBe(0);
    expect(asked).toEqual(['http://127.0.0.1:4100/api/state']);
    expect(c.lines[0]).toBe('Linear: connected · queue: 0 waiting');
  });
});

/**
 * A daemon that takes the request and never ends its answer (ORC-434), on the loopback or on a Unix socket: silent, or as
 * `answer` starts it; and the lines of the CLI's commands against it, which wait 0.2 s.
 */
async function mute(o: { socket?: string; answer?: (res: import('node:http').ServerResponse, req: import('node:http').IncomingMessage) => void } = {}) {
  const server = createServer((req, res) => o.answer?.(res, req));
  await new Promise<void>((r) => (o.socket ? server.listen(o.socket, r) : server.listen(0, '127.0.0.1', r)));
  const lines: string[] = [];
  const api = o.socket ? 'http://127.0.0.1:1' : `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  const close = () => {
    server.closeAllConnections();
    return new Promise((r) => server.close(r));
  };
  return { deps: { api, out: (l: string) => void lines.push(l), timeoutMs: 200 }, lines, close };
}

const STUCK = 'it may be stuck, check its log or restart it';

// ORC-529: a dry run of long commands must not be given up on by the CLI.
it("the CLI's wait for a dry run follows the instance's limit, never under two hours", () => {
  expect(delay(dryRunWaitMs(20 * 60_000))).toBe('160 min');
  expect(delay(dryRunWaitMs())).toBe('2 h');
  expect(dryRunWaitMs()).toBe(2 * 60 * 60_000);
  expect(dryRunWaitMs(60_000)).toBe(2 * 60 * 60_000);
  expect(dryRunWaitMs(60 * 60_000)).toBe(8 * 60 * 60_000);
});

// ORC-434: a daemon that no longer answers does not hold the CLI forever.
describe('the CLI against a daemon that does not answer (ORC-434)', () => {
  it('status gives up over HTTP after its delay, and says so', async () => {
    const daemon = await mute();
    try {
      expect(await runStatusCommand(daemon.deps)).toBe(1);
      expect(daemon.lines).toEqual([`${PRODUCT_NAME} did not answer on ${daemon.deps.api} within 0.2 s: ${STUCK}.`]);
    } finally {
      await daemon.close();
    }
  });

  it('dry-run gives up too over HTTP, on its own client', async () => {
    const daemon = await mute();
    try {
      expect(await runDryRunCommand(daemon.deps, 'p')).toBe(1);
      // Never a restart, which would lose a dry run that only takes long.
      expect(daemon.lines.at(-1)).toBe(`${PRODUCT_NAME} did not answer on ${daemon.deps.api} within 0.2 s: the dry run may still be under way, and recorded once it ends.`);
    } finally {
      await daemon.close();
    }
  });

  it.skipIf(process.platform === 'win32')('stop gives up through the Unix socket, never falls back to HTTP, and says the command may have been taken', async () => {
    const socket = join(mkdtempSync(join(tmpdir(), 'factory-home-')), 'factory.sock');
    // The state answered, the stop never.
    const state = JSON.stringify({ linearConnected: true, queue: [], activeRuns: [], tickets: [{ projectId: 'p', ticketId: 'REL-1', logical: 'dev', title: 'Export CSV' }] });
    const daemon = await mute({ socket, answer: (res, req) => req.method === 'GET' && res.writeHead(200, { 'content-type': 'application/json' }).end(state) });
    try {
      expect(await runStopCommand({ ...daemon.deps, socket, fetch: () => expect.unreachable() }, 'REL-1')).toBe(1);
      expect(daemon.lines).toEqual([`${PRODUCT_NAME} did not answer through ${socket} within 0.2 s: ${STUCK}; the command may have been taken, check with \`factory status\`.`]);
    } finally {
      await daemon.close();
    }
  });

  it('a daemon that sends its headers and then stalls is given up on all the same', async () => {
    const daemon = await mute({
      answer: (res) => {
        res.writeHead(200, { 'content-type': 'application/json' });
        res.write('{"ok"');
      },
    });
    try {
      expect(await runDryRunCommand(daemon.deps, 'p')).toBe(1);
      expect(daemon.lines.at(-1)).toContain('within 0.2 s');
      // And through `fetch`, which status takes.
      expect(await runStatusCommand(daemon.deps)).toBe(1);
      expect(daemon.lines.at(-1)).toBe(`${PRODUCT_NAME} did not answer on ${daemon.deps.api} within 0.2 s: ${STUCK}.`);
    } finally {
      await daemon.close();
    }
  });
});

// ORC-434: only a socket the CLI could not connect to falls back to HTTP; the same code from a later call may come once the
// daemon took the command, which HTTP would then send a second time.
describe('which socket errors fall back to HTTP (ORC-434)', () => {
  it.each([
    ['EINVAL', 'connect', true],
    ['ENAMETOOLONG', 'connect', true],
    ['ENOENT', 'connect', true],
    ['EINVAL', 'write', false],
    ['ENAMETOOLONG', 'read', false],
    ['ECONNRESET', 'read', false],
  ])('%s from %s: %s', (code, syscall, fallsBack) => {
    expect(nothingReached(Object.assign(new Error(`${syscall} ${code}`), { code, syscall }))).toBe(fallsBack);
  });
});
