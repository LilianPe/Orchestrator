import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { Hono } from 'hono';
import { describe, expect, it, vi } from 'vitest';
import { EventBus } from './live-feed.js';
import { FakeClock } from '../core/clock.js';
import { newTicketState, TRUSTED, type FactoryEvent, type TicketState } from '../core/types.js';
import { MemoryStore } from '../store/memory-store.js';
import type { ChangelogEntry, SecurityLog } from '../store/types.js';
import { MAIN_UNCHECKED } from '../core/maturity.js';
import { LABELS } from '../../test/helpers/store-suite.js';
import { pendingLabels } from '../core/attempt-labels.js';
import { AGENT_MCP_PATH, agentOnly, cliOnly, createApp, isAgentPath, type ServerDeps, type TakeOverDesk } from './app.js';
import { TAKEN_OVER } from '../core/block-cause.js';

/** GitHub as the dashboard's sign-in sees it (ORC-399): the code names who signs in, and `armand` alone is let in. */
const GITHUB: NonNullable<ServerDeps['githubLogin']> = {
  authorizeUrl: (state) => `https://github.test/login/oauth/authorize?state=${state}`,
  signIn: async (code) => ({ login: code, allowed: code === 'armand' }),
};
/** The `name=value` of a cookie a response sets, undefined when it sets none by that name. */
const cookieOf = (res: Response, name: string) => res.headers.getSetCookie().map((c) => c.split(';')[0]!).find((c) => c.startsWith(`${name}=`));
/** A page opened without a session, as a browser opens it: the redirect to GitHub, and the state cookie set with it. */
async function startSignIn(app: Hono) {
  const res = await app.request('/', { headers: { accept: 'text/html,application/xhtml+xml' } });
  return { res, state: new URL(res.headers.get('location') ?? 'http://none').searchParams.get('state') ?? '', stateCookie: cookieOf(res, '__Host-factory_oauth') ?? '' };
}
/** Signs `login` in as a browser does, through GitHub's callback; the callback's answer and the headers of a request signed in. */
async function signIn(app: Hono, login = 'armand') {
  const { state, stateCookie } = await startSignIn(app);
  const back = await app.request(`/auth/github/callback?code=${login}&state=${state}`, { headers: { cookie: stateCookie } });
  return { back, headers: { cookie: cookieOf(back, '__Host-factory_session') ?? '' } };
}
/** A JSON-RPC message to the factory MCP, as Claude Code sends it, by default with the run token of `setup`'s run. */
const mcpRequest = (body: unknown = { jsonrpc: '2.0', id: 1, method: 'ping' }, token = 'tok') => ({
  method: 'POST',
  headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json', accept: 'application/json, text/event-stream' },
  body: JSON.stringify(body),
});
/** factory-agent's routes, gone with it (ORC-192), the bare prefix and a path past the MCP's. */
const FACTORY_AGENT_PATHS = ['/agent', '/agent/issue/REL-1', '/agent/search?q=export', '/agent/kb/search?q=export', '/agent/ask', '/agent/mcp/extra'];

async function setup(extra: Partial<Pick<ServerDeps, 'githubLogin' | 'usageLimitedUntil' | 'perTicketTokens' | 'takeOver' | 'configProblems' | 'heldRows' | 'secrets' | 'seriousDefect' | 'replays' | 'knowledgeSearch' | 'disabledControls' | 'projects' | 'noEffect'>> & { clock?: FakeClock } = {}) {
  const store = new MemoryStore();
  const bus = new EventBus();
  const submitted: FactoryEvent[] = [];
  const transcriptsDir = mkdtempSync(join(tmpdir(), 'factory-tr-'));
  const webDir = mkdtempSync(join(tmpdir(), 'factory-web-'));
  writeFileSync(join(webDir, 'index.html'), '<h1>Factory</h1>');
  const linearWebhook = vi.fn(() => ({ status: 200 }));
  const githubWebhook = vi.fn(async () => ({ status: 401 }));
  const app = createApp({
    store, bus, clock: new FakeClock(10), submit: (e) => void submitted.push(e), isPaused: () => false, linearWebhook, githubWebhook,
    linearConnected: () => true, capacity: () => ({ dev: { used: 1, total: 3 }, questions: { used: 0, total: 2 } }),
    transcriptsDir, webDir, ...extra,
  });
  await store.putTicket(newTicketState('p', 'REL-1', 'Export', 'dev', 1));
  await store.putRun({
    id: 'r1', projectId: 'p', ticketId: 'REL-1', job: 'dev', queue: 'dev', status: 'running', claudeSessionId: 'c', linearSessionId: 'ls-1',
    startedAt: 1, costUsd: 0.5, turns: 2, lastText: '', token: 'tok', cwd: '/w',
  });
  return { app, store, bus, submitted, linearWebhook, githubWebhook, transcriptsDir, webDir };
}

describe('server', () => {
  it('forwards raw webhooks with lower-cased headers', async () => {
    const { app, linearWebhook } = await setup();
    const res = await app.request('/webhooks/linear', { method: 'POST', body: '{"x":1}', headers: { 'Linear-Signature': 'abc' } });
    expect(res.status).toBe(200);
    expect(linearWebhook).toHaveBeenCalledWith('{"x":1}', expect.objectContaining({ 'linear-signature': 'abc' }));
  });

  it('forwards raw GitHub webhooks with lower-cased headers and answers their status (ORC-134)', async () => {
    const { app, githubWebhook } = await setup();
    const res = await app.request('/webhooks/github', { method: 'POST', body: '{"x":1}', headers: { 'X-Hub-Signature-256': 'sha256=00', 'X-GitHub-Event': 'push' } });
    expect(res.status).toBe(401);
    expect(githubWebhook).toHaveBeenCalledWith('{"x":1}', expect.objectContaining({ 'x-hub-signature-256': 'sha256=00', 'x-github-event': 'push' }));
  });

  it('serves until when the usage limit holds the launches, null when it holds none (ORC-340)', async () => {
    expect((await (await (await setup()).app.request('/api/state')).json()).usageLimitedUntil).toBeNull();
    const held = await setup({ usageLimitedUntil: async () => 301_000 });
    expect((await (await held.app.request('/api/state')).json()).usageLimitedUntil).toBe(301_000);
  });

  it('serves the controls factory.yml disables, none by default (ORC-381)', async () => {
    expect((await (await (await setup()).app.request('/api/state')).json()).disabledControls).toEqual([]);
    const off = await setup({ disabledControls: ['max_diff', 'budgets.per_ticket_tokens'] });
    expect((await (await off.app.request('/api/state')).json()).disabledControls).toEqual(['max_diff', 'budgets.per_ticket_tokens']);
  });

  it('serves state without run tokens', async () => {
    const { app } = await setup();
    const body = await (await app.request('/api/state')).json();
    expect(body.tickets).toHaveLength(1);
    expect(body.activeRuns[0].id).toBe('r1');
    expect(body.activeRuns[0].token).toBeUndefined();
    expect(body.capacity.dev).toEqual({ used: 1, total: 3 });
  });

  it('serves no cost of the day in dollars: nothing counts a day in dollars (ORC-194)', async () => {
    const body = await (await (await setup()).app.request('/api/state')).json();
    expect(body).not.toHaveProperty('costTodayUsd');
  });

  describe('the Flow (ORC-297)', () => {
    it('serves a blocked ticket in Needs you with its cause, a running run in Working with its step, duration and tokens', async () => {
      const { app, store } = await setup();
      const tokens = { input: 10, output: 20, cacheRead: 30, cacheCreation: 40 };
      await store.putRun({ ...(await store.getRun('r1'))!, id: 'r0', status: 'failure', token: 'tok0', tokens });
      await store.putTicket({ ...newTicketState('p', 'REL-1', 'Export', 'dev', 1), activeRunId: 'r1' });
      await store.putTicket({ ...newTicketState('p', 'REL-2', 'Import', 'dev', 1), blocked: true, blockReason: "Waiting for an answer to the agent's question." });
      const res = await app.request('/api/flow');
      expect(res.status).toBe(200);
      const body = await res.json();
      expect(body.needsYou.blocked).toEqual([{ cause: 'question', tickets: [expect.objectContaining({ ticketId: 'REL-2', title: 'Import', reason: "Waiting for an answer to the agent's question." })] }]);
      expect(body.working).toEqual([expect.objectContaining({ runId: 'r1', ticketId: 'REL-1', title: 'Export', step: 'dev', stoppable: true, durationMs: 9, tokens, attemptsWithoutTokens: 0 })]);
    });

    it('still answers when the measures of a ticket cannot be read: Needs you never goes dark, the error is logged', async () => {
      const { app, store, bus } = await setup();
      const logs: string[] = [];
      bus.subscribe((m) => {
        if (m.kind === 'log') logs.push(m.message);
      });
      vi.spyOn(store, 'measureFacts').mockRejectedValue(new Error('journal illisible'));
      await store.putTicket({ ...newTicketState('p', 'REL-2', 'Import', 'dev', 1), blocked: true, blockReason: 'Stopped on request' });
      const res = await app.request('/api/flow');
      expect(res.status).toBe(200);
      const body = await res.json();
      expect(body.working).toEqual([expect.objectContaining({ runId: 'r1', tokens: null })]);
      expect(body.needsYou.blocked).toHaveLength(1);
      expect(logs).toEqual([expect.stringContaining('journal illisible')]);
    });

    it('asks for the GitHub sign-in, as the other routes of the interface', async () => {
      const { app } = await setup({ githubLogin: GITHUB });
      expect((await app.request('/api/flow')).status).toBe(401);
    });

    it('serves no run token to the browser: not in the state, the Flow, the events nor the live stream', async () => {
      const { app, store, bus } = await setup();
      const TOKEN = 'CANARY-RUN-TOKEN';
      const run = (await store.getRun('r1'))!;
      await store.putRun({ ...run, token: TOKEN });
      await store.putRun({ ...run, id: 'r2', ticketId: 'REL-2', status: 'success', endedAt: 5, token: `${TOKEN}-2`, tokens: { input: 1, output: 1, cacheRead: 0, cacheCreation: 0 } });
      await store.putRun({ ...run, id: 'r3', ticketId: 'REL-3', status: 'failure', endedAt: 5, token: `${TOKEN}-3` });
      await store.putTicket({ ...newTicketState('p', 'REL-1', 'Export', 'dev', 1), activeRunId: 'r1' });
      await store.putTicket({ ...newTicketState('p', 'REL-2', 'Verif', 'human_review', 1), verifyingRunId: 'r2' });
      await store.putTicket({ ...newTicketState('p', 'REL-3', 'Bloqué', 'dev', 1), blocked: true, blockReason: 'The run dev failed.' });
      await store.recordEvent({ ...TRUSTED, id: 'e1', type: 'run.finished', at: 2, projectId: 'p', ticketId: 'REL-2', payload: { runId: 'r2', job: 'dev', outcome: 'success', costUsd: 0, turns: 1, lastText: '' } });

      for (const path of ['/api/state', '/api/flow', '/api/events/recent', '/api/journal', '/api/measures', '/api/overview', '/api/runs/r1', '/api/runs/r2']) {
        const res = await app.request(path);
        expect(res.status, path).toBe(200);
        expect(await res.text(), path).not.toContain(TOKEN);
      }
      const flow = await (await app.request('/api/flow')).json();
      // The runs are in what was served: the check above saw them.
      expect(flow.working.map((w: { runId: string }) => w.runId)).toEqual(['r1', 'r2']);
      expect(flow.working[0].token).toBeUndefined();

      const live = await app.request('/api/events');
      const reader = live.body!.getReader();
      bus.publish({ kind: 'ticket', ticket: (await store.getTicket('p', 'REL-1'))! });
      const { value } = await reader.read();
      const chunk = new TextDecoder().decode(value);
      expect(chunk).toContain('REL-1');
      expect(chunk).not.toContain(TOKEN);
      await reader.cancel();
    });
  });

  describe('the journal (ORC-496)', () => {
    it('serves the journal by ticket and step, headed by where each ticket is, its effects said, a replay\'s kept and not sent', async () => {
      const { app, store } = await setup({ noEffect: (projectId) => projectId === 'p' });
      const event = { ...TRUSTED, id: 'd', type: 'ticket.delegated', at: 2, projectId: 'p', ticketId: 'REL-1', payload: { linearSessionId: 'ls' } } as FactoryEvent;
      await store.appendInbox(event);
      await store.decide({
        event, workflow: { hash: 'h', definition: {} },
        decide: (t) => ({
          ticket: { ...(t ?? newTicketState('p', 'REL-1', 'Export', 'dev', 1)), blocked: true, blockKind: 'asked', blockReason: 'Which format, CSV or XLSX?', blockedJob: 'intake' },
          effects: [{ kind: 'start_run', job: 'intake' }, { kind: 'comment', body: 'Which format?' }],
          timers: [], clearTimers: false, at: 2,
        }),
      });
      const [start, comment] = await store.listEffects('p', 'REL-1');
      for (const [i, r] of [start!, comment!].entries()) {
        await store.recordEvent({ ...TRUSTED, id: `effect:${r.id}`, type: 'effect.done', at: 3 + i, projectId: 'p', ticketId: 'REL-1', payload: { effectId: r.id, kind: r.effect.kind, eventId: 'd', attempts: 1 } });
      }

      const res = await app.request('/api/journal');
      expect(res.status).toBe(200);
      const [ticket] = await res.json();
      expect(ticket).toMatchObject({ projectId: 'p', ticketId: 'REL-1', title: 'Export', status: { kind: 'blocked', step: 'intake', reason: 'Which format, CSV or XLSX?' } });
      expect(ticket.steps.map((s: { step: string | null; entries: { label: string }[] }) => [s.step, s.entries.map((e) => e.label)])).toEqual([
        [null, ['Delegated to the factory']],
        ['intake', ['intake started', 'kept (replay), not sent: comment']],
      ]);
    });
  });

  describe('the measures (ORC-223)', () => {
    it('serves each ticket with the cost, duration and review rounds of its runs, from the journal and the run records', async () => {
      const { app, store } = await setup();
      const tokens = { input: 10, output: 20, cacheRead: 30, cacheCreation: 40 };
      const run = (await store.getRun('r1'))!;
      await store.putRun({ ...run, id: 'r0', status: 'success', startedAt: 0, endedAt: 3, token: 'tok0', tokens, costUsd: 0.3, turns: 4, sessionRole: 'reviewer', job: 'review' });
      await store.putRun({ ...run, id: 'r1', sessionRole: 'implementer' });
      await store.recordEvent({ ...TRUSTED, id: 'd', type: 'ticket.delegated', at: 1, projectId: 'p', ticketId: 'REL-1', payload: { linearSessionId: 'ls-1' } });
      const res = await app.request('/api/measures');
      expect(res.status).toBe(200);
      const body = await res.json();
      expect(body.tickets).toEqual([
        expect.objectContaining({
          projectId: 'p', ticketId: 'REL-1', title: 'Export', logical: 'dev', blocked: false,
          measures: expect.objectContaining({ tokens, costUsd: 0.8, startedAt: 0, leadTimeMs: null, workMs: 3, reviewRounds: { ai: 1, human: 0 }, attempts: 2 }),
        }),
      ]);
      expect(body.tickets[0].measures.runs.map((r: { id: string; durationMs: number | null }) => [r.id, r.durationMs])).toEqual([['r0', 3], ['r1', null]]);
    });

    it("serves the share of the ticket's token budget its code runs spent, against factory.yml's cap (ORC-216)", async () => {
      const share = async (perTicketTokens?: number) => {
        const { app, store } = await setup(perTicketTokens ? { perTicketTokens } : {});
        await store.putRun({ ...(await store.getRun('r1'))!, status: 'success', tokens: { input: 100, output: 150, cacheRead: 9_000, cacheCreation: 0 } });
        return (await (await app.request('/api/measures')).json()).tickets[0].measures.usageLimitShare;
      };
      expect(await share(1_000)).toBe(0.25);
      expect(await share()).toBeNull();
    });

    it('serves a ticket whose measures cannot be read with null measures, the others still measured, and logs it', async () => {
      const { app, store, bus } = await setup();
      const logs: string[] = [];
      bus.subscribe((m) => {
        if (m.kind === 'log') logs.push(m.message);
      });
      await store.putTicket(newTicketState('p', 'REL-2', 'Import', 'todo', 2));
      const read = store.measureFacts.bind(store);
      vi.spyOn(store, 'measureFacts').mockImplementation((projectId, ticketId) => (ticketId === 'REL-2' ? Promise.reject(new Error('journal illisible')) : read(projectId, ticketId)));
      const body = await (await app.request('/api/measures')).json();
      const by = Object.fromEntries(body.tickets.map((t: { ticketId: string; measures: unknown }) => [t.ticketId, t.measures]));
      expect(by['REL-2']).toBeNull();
      expect(by['REL-1']).toMatchObject({ attempts: 1 });
      expect(logs).toEqual([expect.stringContaining('journal illisible')]);
    });

    it("serves a blocked ticket's cause from its typed kind, as the Flow classes it (ORC-345), and none for a ticket not blocked", async () => {
      const { app, store } = await setup();
      await store.putTicket({ ...newTicketState('p', 'REL-2', 'Import', 'dev', 2), blocked: true, blockKind: 'asked', blockReason: 'Something else entirely' });
      const body = await (await app.request('/api/measures')).json();
      const by = Object.fromEntries(body.tickets.map((t: { ticketId: string; blockCause: unknown }) => [t.ticketId, t.blockCause]));
      expect(by).toEqual({ 'REL-1': null, 'REL-2': 'question' });
    });

    it('serves the most recently updated tickets first, at most 50', async () => {
      const { app, store } = await setup();
      for (let i = 2; i <= 52; i++) await store.putTicket(newTicketState('p', `REL-${i}`, `T${i}`, 'todo', 100 + i));
      const body = await (await app.request('/api/measures')).json();
      expect(body.tickets).toHaveLength(50);
      expect(body.tickets[0].ticketId).toBe('REL-52');
      expect(body.tickets.map((t: { ticketId: string }) => t.ticketId)).not.toContain('REL-1');
    });

    it('asks for the GitHub sign-in, as the other routes of the interface', async () => {
      const { app } = await setup({ githubLogin: GITHUB });
      expect((await app.request('/api/measures')).status).toBe(401);
    });
  });

  describe('the overview (ORC-299)', () => {
    const DAY = 24 * 60 * 60 * 1000;

    it('serves the tickets merged in the period, their lead time, tokens and first try, and the delays of the human messages', async () => {
      const { app, store } = await setup();
      await store.putRun({ ...(await store.getRun('r1'))!, status: 'success', startedAt: 2, endedAt: 4, tokens: { input: 100, output: 50, cacheRead: 0, cacheCreation: 0 } });
      const delegated: FactoryEvent = { ...TRUSTED, id: 'd', type: 'ticket.delegated', at: 1, projectId: 'p', ticketId: 'REL-1', payload: { linearSessionId: 'ls-1' } };
      await store.appendInbox(delegated);
      await store.recordEvent(delegated);
      await store.markAcked('d', 3);
      await store.recordEvent({ ...TRUSTED, id: 'm', type: 'pr.merged', at: 7, projectId: 'p', ticketId: 'REL-1', payload: { number: 1, url: 'u', branch: 'b' } });
      const res = await app.request('/api/overview?since=0&until=100');
      expect(res.status).toBe(200);
      expect(await res.json()).toMatchObject({
        since: 0, until: 100, unmeasured: 0, delivered: 1, medianLeadTimeMs: 6, tokensPerMerged: { mean: 150, leftOut: 0 },
        firstTry: { yes: 1, of: 1 }, messages: { count: 1, medianSignOfLifeMs: 2 }, baseline: null,
      });
    });

    it('reads the last 90 days by default, and only the tickets updated since the period began: the others cannot have changed in it', async () => {
      const clock = new FakeClock(100 * DAY);
      const { app, store } = await setup({ clock });
      await store.putTicket(newTicketState('p', 'REL-1', 'Export', 'done', 10 * DAY - 1));
      await store.putTicket(newTicketState('p', 'REL-2', 'Import', 'done', 50 * DAY));
      const read = vi.spyOn(store, 'measureFacts');
      const body = await (await app.request('/api/overview')).json();
      expect(body).toMatchObject({ since: 10 * DAY, until: 100 * DAY });
      expect(read.mock.calls.map((c) => c[1])).toEqual(['REL-2']);
    });

    it('serves the baseline computed last facing the measures, each of its measures by name (ORC-230)', async () => {
      const { app, store } = await setup();
      const v = (value: number) => ({ value, over: 4, leftOut: 1, noSource: false });
      await store.putBaseline({ projectId: 'p', since: 0, until: 90 * DAY, computedAt: 5, measures: { delivered: v(3), first_try: v(0.5) } }, false);
      expect((await (await app.request('/api/overview?since=0&until=100')).json()).baseline).toEqual({
        projectId: 'p', since: 0, until: 90 * DAY, computedAt: 5,
        measures: { delivered: { value: 3, over: 4, leftOut: 1, noSource: false }, first_try: { value: 0.5, over: 4, leftOut: 1, noSource: false } },
      });
    });

    it('counts a ticket whose measures cannot be read as unmeasured, and logs it', async () => {
      const { app, store, bus } = await setup();
      const logs: string[] = [];
      bus.subscribe((m) => {
        if (m.kind === 'log') logs.push(m.message);
      });
      vi.spyOn(store, 'measureFacts').mockRejectedValue(new Error('journal illisible'));
      expect(await (await app.request('/api/overview?since=0&until=100')).json()).toMatchObject({ unmeasured: 1, delivered: 0 });
      expect(logs).toEqual([expect.stringContaining('journal illisible')]);
    });

    it('refuses a period that is not one, and asks for the GitHub sign-in as the other routes of the interface', async () => {
      expect((await (await setup()).app.request('/api/overview?since=100&until=10')).status).toBe(400);
      expect((await (await setup({ githubLogin: GITHUB })).app.request('/api/overview')).status).toBe(401);
    });
  });

  describe('the audit sheets of the reviewed PRs and the miss rate of the AI reviewers (ORC-229)', () => {
    const pr = { number: 3, url: 'https://gh/pr/3', branch: 'factory/rel-1' };
    const event = (id: string, type: FactoryEvent['type'], at: number, payload: object): FactoryEvent => ({ ...TRUSTED, id, type, at, projectId: 'p', ticketId: 'REL-1', payload }) as FactoryEvent;
    const reviewedPr = async (store: MemoryStore) => {
      await store.putTicket({ ...newTicketState('p', 'REL-1', 'Export', 'human_review', 20), prNumber: 3, prUrl: pr.url });
      await store.recordEvent(event('o', 'pr.opened', 2, pr));
      await store.recordEvent(event('rh', 'pr.reviewed', 5, { ...pr, kind: 'review', author: 'lilian-gh', body: 'no header', state: 'CHANGES_REQUESTED' }));
      await store.putFindings({ projectId: 'p', ticketId: 'REL-1', sha: 'abc', lens: 'correctness', runId: 'rv1', at: 4, findings: [{ file: 'a.ts', line: 2, severity: 'blocking', explanation: 'off by one', suggestion: '' }] });
    };
    const post = (app: Awaited<ReturnType<typeof setup>>['app'], body: unknown, headers: Record<string, string> = {}) =>
      app.request('/api/audit/p/REL-1/defects', { method: 'POST', body: JSON.stringify(body), headers: { 'content-type': 'application/json', ...headers } });

    it('lists the PRs a human reviewed, and serves the sheet of one: its task, the agent path, its result, read-only', async () => {
      const { app, store } = await setup();
      await reviewedPr(store);
      await store.putTicket({ ...newTicketState('p', 'REL-2', 'Import', 'dev', 30), prNumber: 4 });
      await store.recordEvent({ ...event('o2', 'pr.opened', 3, { ...pr, number: 4 }), ticketId: 'REL-2' });
      const list = await (await app.request('/api/audit')).json();
      expect(list).toEqual({ sheets: [{ projectId: 'p', ticketId: 'REL-1', title: 'Export', logical: 'human_review', prUrl: pr.url, mergedAt: null }] });
      const sheet = await (await app.request('/api/audit/p/REL-1')).json();
      expect(sheet).toMatchObject({
        definition: null,
        task: { title: 'Export', spec: null },
        path: { findings: [{ id: 'rv1:correctness:0', file: 'a.ts', severity: 'blocking' }] },
        result: { prs: [{ number: 3, state: 'open' }], reviews: [{ author: 'lilian-gh', state: 'changes_requested' }] },
        defects: [],
      });
      expect(JSON.stringify(sheet)).not.toContain('"token"');
      expect((await app.request('/api/audit/p/REL-9')).status).toBe(404);
      // A ticket whose facts cannot be read leaves the list, the others are still served.
      const facts = store.measureFacts.bind(store);
      const read = vi.spyOn(store, 'measureFacts').mockImplementation((projectId, ticketId) => (ticketId === 'REL-1' ? Promise.reject(new Error('journal illisible')) : facts(projectId, ticketId)));
      expect((await (await app.request('/api/audit')).json()).sheets).toEqual([]);
      expect(read.mock.calls.map((c) => c[1]).sort()).toEqual(['REL-1', 'REL-2']);
      read.mockRestore();
      expect((await (await setup({ githubLogin: GITHUB })).app.request('/api/audit/p/REL-1')).status).toBe(401);
    });

    it('takes a defect found in human review, linked to an AI finding of the ticket or not, with its operator and the definition in force', async () => {
      const { app, store } = await setup({ seriousDefect: 'loses data' });
      await reviewedPr(store);
      const linked = await post(app, { prNumber: 3, description: 'header row missing', level: 'serious', category: 'data', findingId: 'rv1:correctness:0', file: 'a.ts', line: 2 });
      expect(linked.status).toBe(200);
      expect((await post(app, { prNumber: 3, description: 'no empty-list case', level: 'important', category: 'wrong_behavior' })).status).toBe(200);
      // Both in the same millisecond: in no order between them.
      const kept = await store.ticketDefects('p', 'REL-1');
      expect(kept).toHaveLength(2);
      expect(kept).toEqual(expect.arrayContaining([
        { id: expect.any(String), projectId: 'p', ticketId: 'REL-1', prNumber: 3, description: 'header row missing', findingId: 'rv1:correctness:0', file: 'a.ts', line: 2, level: 'serious', category: 'data', definition: 'loses data', enteredBy: 'dashboard:local', at: 10 },
        { id: expect.any(String), projectId: 'p', ticketId: 'REL-1', prNumber: 3, description: 'no empty-list case', findingId: null, level: 'important', category: 'wrong_behavior', definition: 'loses data', enteredBy: 'dashboard:local', at: 10 },
      ]));
      expect((await (await app.request('/api/audit/p/REL-1')).json()).defects).toHaveLength(2);
    });

    it('refuses a defect on an unknown ticket, a PR not of the ticket, a finding not of the ticket, or an empty description; and one from another origin', async () => {
      const { app, store } = await setup();
      await reviewedPr(store);
      const ok = { level: 'serious', category: 'security' };
      expect((await app.request('/api/audit/p/REL-9/defects', { method: 'POST', body: JSON.stringify({ prNumber: 3, description: 'x', ...ok }) })).status).toBe(404);
      for (const bad of [
        { prNumber: 4, description: 'x', ...ok },
        { prNumber: 3, description: 'x', findingId: 'other:correctness:0', ...ok },
        { prNumber: 3, description: '  ', ...ok },
        { prNumber: 3, ...ok },
        'not json',
        // ORC-378: a level and a category, each from its closed list.
        { prNumber: 3, description: 'x', category: 'security' },
        { prNumber: 3, description: 'x', level: 'serious' },
        { prNumber: 3, description: 'x', level: 'minor', category: 'security' },
        { prNumber: 3, description: 'x', level: 'serious', category: 'performance' },
        { prNumber: 3, description: 'x', level: 'serious', category: null },
      ]) {
        expect((await post(app, bad)).status, JSON.stringify(bad)).toBe(400);
      }
      // The refusal names the field at fault.
      expect((await (await post(app, { prNumber: 3, description: 'x', line: 2.5, ...ok })).json()).error).toContain('line');
      expect((await (await post(app, { prNumber: 3, description: 'x', level: 'serious', category: 'performance' })).json()).error).toContain('category');
      expect((await post(app, { prNumber: 3, description: 'x', ...ok }, { origin: 'https://evil.test' })).status).toBe(403);
      expect(await store.ticketDefects('p', 'REL-1')).toEqual([]);
    });

    it('counts nothing on the overview while no definition of a serious defect is set, and says why (ORC-153)', async () => {
      const { app, store } = await setup();
      await reviewedPr(store);
      expect((await post(app, { prNumber: 3, description: 'no empty-list case', level: 'serious', category: 'data' })).status).toBe(200);
      const o = await (await app.request('/api/overview?since=0&until=100')).json();
      expect(o.aiReviewMisses).toEqual({ counted: false, why: expect.stringContaining('audit.serious_defect') });
    });

    it('gives the miss rate on the overview once the definition is set, over the defects entered under it', async () => {
      const { app, store } = await setup({ seriousDefect: 'loses data' });
      await reviewedPr(store);
      await post(app, { prNumber: 3, description: 'header row missing', level: 'serious', category: 'data', findingId: 'rv1:correctness:0' });
      await post(app, { prNumber: 3, description: 'no empty-list case', level: 'serious', category: 'wrong_behavior' });
      await post(app, { prNumber: 3, description: 'typo in a log line', level: 'important', category: 'wrong_behavior' });
      const o = await (await app.request('/api/overview?since=0&until=100')).json();
      expect(o.aiReviewMisses).toEqual({
        counted: true, definition: 'loses data', defects: 3, missed: 2, rate: 2 / 3, leftOut: 0,
        levels: [
          {
            level: 'serious', defects: 2, missed: 1, rate: 0.5,
            categories: [{ category: 'data', defects: 1, missed: 0, rate: 0 }, { category: 'wrong_behavior', defects: 1, missed: 1, rate: 1 }],
          },
          { level: 'important', defects: 1, missed: 1, rate: 1, categories: [{ category: 'wrong_behavior', defects: 1, missed: 1, rate: 1 }] },
        ],
      });
    });
  });

  describe('the maturity cards (ORC-410)', () => {
    const points = [
      { key: 'stack', title: 'Stack', value: 'TypeScript (package.json)' },
      { key: 'main', title: 'main', value: 'not checked yet: the dry run decides' },
    ];
    const approve = (app: Awaited<ReturnType<typeof setup>>['app'], path: string, headers: Record<string, string> = {}, value = path.includes('/main/') ? points[1]!.value : points[0]!.value) =>
      app.request(path, { method: 'POST', body: JSON.stringify({ value }), headers: { 'content-type': 'application/json', ...headers } });

    it('lists the cards of every project, and stores the approval of one with its operator, shown when read again', async () => {
      const { app, store } = await setup();
      await store.putMaturityCards('p', points, 4);
      await store.putMaturityCards('q', [points[0]!], 5);
      expect(await (await app.request('/api/maturity')).json()).toEqual({
        cards: [
          { projectId: 'p', ...points[0], detectedAt: 4 },
          { projectId: 'p', ...points[1], detectedAt: 4 },
          { projectId: 'q', ...points[0], detectedAt: 5 },
        ],
      });
      const res = await approve(app, '/api/maturity/p/stack/approve');
      expect(res.status).toBe(200);
      expect((await res.json()).card).toEqual({ projectId: 'p', ...points[0], detectedAt: 4, approvedBy: 'dashboard:local', approvedAt: 10 });
      const cards = (await (await app.request('/api/maturity')).json()).cards;
      expect(cards.map((c: { approvedBy?: string }) => c.approvedBy)).toEqual(['dashboard:local', undefined, undefined]);
    });

    it('says when a card was approved already, by someone else: that first approval stands (ORC-454)', async () => {
      const { app, store } = await setup();
      await store.putMaturityCards('p', points, 4);
      await store.approveMaturityCard('p', 'stack', points[0]!.value, 'github:armand', 7);
      const res = await approve(app, '/api/maturity/p/stack/approve');
      expect(res.status).toBe(200);
      expect(await res.json()).toEqual({ ok: true, already: true, card: { projectId: 'p', ...points[0], detectedAt: 4, approvedBy: 'github:armand', approvedAt: 7 } });
      expect((await (await approve(app, '/api/maturity/p/stack/approve')).json()).already).toBe(true);
    });

    it('refuses an unknown card, one from another origin, and asks for the GitHub sign-in as the other routes', async () => {
      const { app, store } = await setup();
      await store.putMaturityCards('p', points, 4);
      expect((await approve(app, '/api/maturity/p/nope/approve')).status).toBe(404);
      expect((await approve(app, '/api/maturity/q/stack/approve')).status).toBe(404);
      expect((await approve(app, '/api/maturity/p/stack/approve', { origin: 'https://evil.test' })).status).toBe(403);
      // The value shown is no longer the one stored (init ran again meanwhile): nothing approved, the page reads it again.
      expect((await approve(app, '/api/maturity/p/stack/approve', {}, 'Python (uv)')).status).toBe(409);
      expect((await app.request('/api/maturity/p/stack/approve', { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{}' })).status).toBe(400);
      expect((await store.maturityCards('p')).every((c) => c.approvedBy === undefined)).toBe(true);
      const signedOut = (await setup({ githubLogin: GITHUB })).app;
      expect((await signedOut.request('/api/maturity')).status).toBe(401);
      expect((await approve(signedOut, '/api/maturity/p/stack/approve')).status).toBe(401);
    });

    it('neither lists nor approves the cards of a project no longer in the configuration (ORC-454)', async () => {
      let reads = 0;
      const { app, store } = await setup({ projects: () => (reads++, ['p']) });
      await store.putMaturityCards('p', points, 4);
      await store.putMaturityCards('gone', [points[0]!], 5);
      const cards = (await (await app.request('/api/maturity')).json()).cards;
      expect(cards.map((c: { projectId: string }) => c.projectId)).toEqual(['p', 'p']);
      expect(reads).toBe(1);
      const res = await approve(app, '/api/maturity/gone/stack/approve');
      expect(res.status).toBe(404);
      expect((await res.json()).error).toContain('gone');
      expect((await store.maturityCards('gone'))[0]!.approvedBy).toBeUndefined();
    });

    it('records whoever signed in with GitHub as github:<login>', async () => {
      const { app, store } = await setup({ githubLogin: GITHUB });
      await store.putMaturityCards('p', points, 4);
      const { headers } = await signIn(app);
      const res = await approve(app, '/api/maturity/p/main/approve', headers);
      expect((await res.json()).card.approvedBy).toBe('github:armand');
    });

    it('refuses the main card while it says not checked yet: 409, nothing approved (ORC-437)', async () => {
      const { app, store } = await setup();
      await store.putMaturityCards('p', [{ key: 'main', title: 'main green or red', value: MAIN_UNCHECKED }], 4);
      const res = await approve(app, '/api/maturity/p/main/approve', {}, MAIN_UNCHECKED);
      expect(res.status).toBe(409);
      expect((await res.json()).error).toContain('factory dry-run p');
      expect((await store.maturityCards('p'))[0]!.approvedBy).toBeUndefined();
    });
  });

  describe('the changelog (ORC-197)', () => {
    const DAY = 24 * 60 * 60 * 1000;
    const entry = (id: string, at: number): ChangelogEntry => ({
      id, projectId: 'p', ticketId: id.split(':')[0]!, title: 'Export CSV', summary: 'Audits export to CSV.', prNumber: 3, prUrl: 'https://gh/pr/3', paths: [], visualProof: { status: 'not_applicable' }, at,
    });

    it('lists the entries of the period asked, the last 7 days by default, the most recent first, read-only', async () => {
      const clock = new FakeClock(30 * DAY);
      const { app, store } = await setup({ clock });
      for (const e of [entry('REL-1:1:1', 10 * DAY), entry('REL-2:1:1', 25 * DAY), entry('REL-3:1:1', 29 * DAY)]) await store.appendChangelog(e);
      expect(await (await app.request('/api/changelog')).json()).toEqual({ since: 23 * DAY, until: 30 * DAY, entries: [entry('REL-3:1:1', 29 * DAY), entry('REL-2:1:1', 25 * DAY)] });
      const all = await (await app.request(`/api/changelog?since=0&until=${30 * DAY}`)).json();
      expect(all.entries.map((e: ChangelogEntry) => e.ticketId)).toEqual(['REL-3', 'REL-2', 'REL-1']);
      expect((await app.request('/api/changelog?since=x')).status).toBe(400);
      await store.appendChangelog({ ...entry('OPS-1:1:1', 29 * DAY), projectId: 'ops' });
      expect((await (await app.request('/api/changelog?project=ops')).json()).entries.map((e: ChangelogEntry) => e.ticketId)).toEqual(['OPS-1']);
      // Nothing writes it from outside: the after_merge step alone appends to it.
      for (const method of ['POST', 'PUT', 'DELETE']) expect((await app.request('/api/changelog', { method })).status).not.toBe(200);
      expect((await (await setup({ githubLogin: GITHUB })).app.request('/api/changelog')).status).toBe(401);
    });
  });

  describe('the security log and the Pareto of the block causes (ORC-300)', () => {
    const DAY = 24 * 60 * 60 * 1000;
    const log = (runId: string, ticketId: string, at: number): SecurityLog => ({
      runId, projectId: 'p', ticketId, at: at + 100,
      egress: [
        { at, method: 'GET', host: 'registry.npmjs.org', ok: true, up: 1, down: 1 },
        { at: at + 1, method: 'POST', host: 'evil.example', ok: false, up: 0, down: 0 },
        { at: at + 1, method: 'CONNECT', host: 'ghp_s3cret:x@evil', ok: false, up: 0, down: 0 },
      ],
      refusals: [
        { at: at + 2, tool: 'Bash', rule: 'push' },
        { at: at + 3, tool: 'Bash', rule: 'push' },
        { at: at + 4, tool: 'Bash', rule: 'force-push' },
      ],
      skipped: { egress: 0, refusals: 1 },
    });

    it("lists a run's refusals and refused hosts, counted per rule, without a command nor a path", async () => {
      const { app, store } = await setup();
      await store.putSecurityLog(log('r1', 'REL-1', 1_000));
      const res = await app.request('/api/security/runs/r1');
      expect(res.status).toBe(200);
      const text = await res.text();
      for (const hidden of ['s3cret', 'git push', '/upload', '/pkg', 'not allowed']) expect(text).not.toContain(hidden);
      expect(JSON.parse(text)).toMatchObject({
        runId: 'r1', ticketId: 'REL-1',
        rules: [{ rule: 'push', refusals: 2 }, { rule: 'force-push', refusals: 1 }],
        hosts: [{ host: 'evil.example', requests: 1, refused: 1 }, { host: 'registry.npmjs.org', requests: 1, refused: 0 }, { host: '(not a host name)', requests: 1, refused: 1 }],
        skipped: { egress: 0, refusals: 1 },
      });
      expect((await app.request('/api/security/runs/nope')).status).toBe(404);
    });

    it('counts hosts, rules and runs over the period asked, the last 7 days by default', async () => {
      const clock = new FakeClock(30 * DAY);
      const { app, store } = await setup({ clock });
      await store.putSecurityLog(log('old', 'REL-1', 10 * DAY));
      await store.putSecurityLog(log('recent', 'REL-2', 25 * DAY));
      const body = await (await app.request('/api/security')).json();
      expect(body).toMatchObject({ since: 23 * DAY, until: 30 * DAY });
      expect(body.runs).toEqual([{ runId: 'recent', projectId: 'p', ticketId: 'REL-2', requests: 3, refused: 2, refusals: 3 }]);
      expect(body.runsLeftOut).toBe(0);
      expect(body.rules).toEqual([{ rule: 'push', refusals: 2 }, { rule: 'force-push', refusals: 1 }]);
      const both = await (await app.request(`/api/security?since=${5 * DAY}&until=${30 * DAY}`)).json();
      expect(both.runs.map((r: { runId: string }) => r.runId)).toEqual(['old', 'recent']);
      expect(both.hosts).toEqual([{ host: 'evil.example', requests: 2, refused: 2 }, { host: 'registry.npmjs.org', requests: 2, refused: 0 }, { host: '(not a host name)', requests: 2, refused: 2 }]);
      expect(JSON.stringify(both)).not.toContain('s3cret');
    });

    it('serves the 50 most refused runs of the period, and how many it leaves out', async () => {
      const { app, store } = await setup();
      for (let i = 0; i < 52; i++) await store.putSecurityLog({ ...log(`r${String(i).padStart(2, '0')}`, 'REL-1', 1), refusals: [] });
      const body = await (await app.request('/api/security?since=0&until=10')).json();
      expect(body.runs).toHaveLength(50);
      expect(body.runs[0].runId).toBe('r00');
      expect(body.runsLeftOut).toBe(2);
    });

    it('refuses a period that is not one', async () => {
      const { app } = await setup();
      for (const q of ['since=abc', 'since=10&until=5', 'until=1.5', 'since=-1']) {
        expect((await app.request(`/api/security?${q}`)).status, q).toBe(400);
        expect((await app.request(`/api/blocks?${q}`)).status, q).toBe(400);
      }
    });

    it('sorts the causes of the tickets moved into Blocked over the period by frequency', async () => {
      const clock = new FakeClock(30 * DAY);
      const { app, store } = await setup({ clock });
      let n = 0;
      const blockAt = async (ticketId: string, at: number, patch: Partial<TicketState>) => {
        const event = { ...TRUSTED, id: `e${++n}`, type: 'ticket.delegated', at, projectId: 'p', ticketId, payload: { linearSessionId: 'ls' } } as FactoryEvent;
        await store.appendInbox(event);
        await store.decide({
          event, workflow: { hash: 'h', definition: {} },
          decide: (t) => ({ ticket: { ...(t ?? newTicketState('p', ticketId, 'T', 'dev', 1)), ...patch }, effects: [], timers: [], clearTimers: false, at }),
        });
      };
      const red = { blocked: true, blockKind: 'red' as const, blockReason: 'red' };
      const clear = { blocked: false, blockKind: undefined, blockReason: undefined };
      await blockAt('REL-1', 10 * DAY, { blocked: true, blockKind: 'loop', blockReason: 'loop' });
      await blockAt('REL-1', 11 * DAY, clear);
      await blockAt('REL-1', 24 * DAY, red);
      await blockAt('REL-1', 25 * DAY, clear);
      await blockAt('REL-1', 26 * DAY, red);
      await blockAt('REL-2', 27 * DAY, { blocked: true, blockKind: 'budget', blockReason: 'tokens' });
      await blockAt('REL-3', 28 * DAY, red);

      const body = await (await app.request('/api/blocks')).json();
      expect(body).toEqual({
        since: 23 * DAY,
        until: 30 * DAY,
        total: 4,
        causes: [
          { cause: 'red', count: 3, share: 0.75, cumulative: 0.75 },
          { cause: 'limit', count: 1, share: 0.25, cumulative: 1 },
        ],
      });
      const all = await (await app.request(`/api/blocks?since=0&until=${30 * DAY}`)).json();
      expect(all.causes.map((c: { cause: string; count: number }) => [c.cause, c.count])).toEqual([['red', 3], ['limit', 1], ['loop', 1]]);
    });

    it('asks for the GitHub sign-in, as the other routes of the interface', async () => {
      const { app } = await setup({ githubLogin: GITHUB });
      for (const path of ['/api/security', '/api/security/runs/r1', '/api/blocks']) expect((await app.request(path)).status, path).toBe(401);
    });
  });

  describe('the run detail (ORC-298)', () => {
    const DAY = 24 * 60 * 60 * 1000;
    const ended = async (store: MemoryStore, endedAt: number) => {
      const run = (await store.getRun('r1'))!;
      await store.putRun({ ...run, status: 'success', endedAt, lastText: 'AGENT-CLAIM: merged at the first try', tokens: { input: 1, output: 2, cacheRead: 3, cacheCreation: 4 } });
    };

    it('serves a finished run: its timeline, decisions, gates, findings, checks, cost per step and its transcript as lines', async () => {
      const { app, store, transcriptsDir } = await setup();
      await ended(store, 5);
      await store.recordEvent({ ...TRUSTED, id: 'd', type: 'ticket.delegated', at: 1, projectId: 'p', ticketId: 'REL-1', actor: 'u-lilian', payload: { linearSessionId: 'ls-1' } });
      await store.recordEvent({ ...TRUSTED, id: 'f', type: 'run.finished', at: 5, projectId: 'p', ticketId: 'REL-1', payload: { runId: 'r1', job: 'dev', outcome: 'success', costUsd: 0.5, turns: 2, lastText: 'AGENT-CLAIM: merged at the first try', attempt: 'succeeded' } });
      await store.recordEvent({ ...TRUSTED, id: 'v', type: 'verify.passed', at: 6, projectId: 'p', ticketId: 'REL-1', payload: { runId: 'r1', job: 'dev', commands: ['npm test'] } });
      writeFileSync(join(transcriptsDir, 'r1.jsonl'), [
        JSON.stringify({ type: 'assistant', message: { content: [{ type: 'text', text: 'Reading the code.' }, { type: 'tool_use', name: 'Bash', input: { command: 'npm test' } }] } }),
        JSON.stringify({ type: 'result', subtype: 'success', num_turns: 2, total_cost_usd: 0.5, result: 'Done' }),
        '{"type":"res',
      ].join('\n'));
      const res = await app.request('/api/runs/r1');
      expect(res.status).toBe(200);
      const body = await res.json();
      expect(body.run).toMatchObject({ id: 'r1', ticketId: 'REL-1', job: 'dev', status: 'success', outcome: 'succeeded', durationMs: 4 });
      expect(body.timeline.map((e: { id: string; ofRun: boolean }) => [e.id, e.ofRun])).toEqual([['d', false], ['f', true], ['v', true]]);
      expect(body.decisions).toEqual([expect.objectContaining({ id: 'd', who: 'u-lilian', channel: 'linear' })]);
      expect(body.checks).toEqual([expect.objectContaining({ check: 'verify', result: 'passed', names: ['npm test'] })]);
      expect(body.steps).toEqual([expect.objectContaining({ job: 'dev', attempts: 1, turns: 2, tokens: { input: 1, output: 2, cacheRead: 3, cacheCreation: 4 } })]);
      expect(body).toMatchObject({ gates: [], findings: [] });
      expect(body.transcript).toEqual({
        status: 'kept',
        lines: [
          { kind: 'text', text: 'Reading the code.' },
          { kind: 'tool', name: 'Bash', input: 'npm test' },
          { kind: 'result', isError: false, costUsd: 0.5, turns: 2, text: 'Done' },
        ],
      });
      // The agent's last text is not the factory's to serve: only its transcript says what it wrote.
      expect(JSON.stringify(body)).not.toContain('AGENT-CLAIM');
    });

    it('says a transcript purged at 30 days instead of failing, and one never written as such, on the simulated clock', async () => {
      const clock = new FakeClock(10);
      const { app, store } = await setup({ clock });
      await ended(store, 10);
      clock.advance(30 * DAY - 1);
      let res = await app.request('/api/runs/r1');
      expect(res.status).toBe(200);
      expect((await res.json()).transcript).toEqual({ status: 'none' });
      clock.advance(1);
      res = await app.request('/api/runs/r1');
      expect(res.status).toBe(200);
      expect((await res.json()).transcript).toEqual({ status: 'purged' });
    });

    it('answers 404 for a run it does not know', async () => {
      const { app } = await setup();
      expect((await app.request('/api/runs/nope')).status).toBe(404);
    });
  });

  it('serves the labels of a run with those still null and the tickets that will fill them (ORC-226)', async () => {
    const { app, store } = await setup();
    const run = (await store.getRun('r1'))!;
    await store.putRun({ ...run, id: 'r2', token: 'tok2', labels: LABELS });
    const body = await (await app.request('/api/state')).json();
    const labelled = body.activeRuns.find((r: { id: string }) => r.id === 'r2');
    expect(labelled.labels).toEqual({ ...LABELS, pending: pendingLabels(LABELS) });
    expect(labelled.labels.pending.image).toEqual(['ORC-204']);
    expect(labelled.labels.pending).not.toHaveProperty('factoryCommit');
  });

  it("submits a ticket's stop; the global pause and resume are gone (ORC-200)", async () => {
    const { app, submitted } = await setup();
    await app.request('/api/tickets/p/REL-1/stop', { method: 'POST' });
    for (const path of ['/api/control/pause', '/api/control/resume']) expect((await app.request(path, { method: 'POST' })).status, path).toBe(404);
    expect(submitted.map((e) => [e.type, e.projectId, e.ticketId])).toEqual([['control.stop', 'p', 'REL-1']]);
    // A stop is checked on the matrix (ORC-301): its author, and the role the dashboard's guard gives, journaled with it.
    expect(submitted[0]).toMatchObject({ actor: 'dashboard:local', roles: ['operator'] });
  });

  describe("a run's inspection (ORC-301)", () => {
    const atWork = async (store: MemoryStore) => store.putTicket({ ...newTicketState('p', 'REL-1', 'Export', 'dev', 1), activeRunId: 'r1' });

    it('pauses or stops that run alone: the stop names it, its author and the role the guard gives are journaled with it', async () => {
      const { app, store, submitted } = await setup();
      await atWork(store);
      expect((await app.request('/api/runs/r1/pause', { method: 'POST' })).status).toBe(200);
      expect((await app.request('/api/runs/r1/stop', { method: 'POST' })).status).toBe(200);
      expect(submitted).toEqual([
        expect.objectContaining({ type: 'control.stop', projectId: 'p', ticketId: 'REL-1', actor: 'dashboard:local', roles: ['operator'], payload: { runId: 'r1', pause: true } }),
        expect.objectContaining({ type: 'control.stop', projectId: 'p', ticketId: 'REL-1', actor: 'dashboard:local', roles: ['operator'], payload: { runId: 'r1' } }),
      ]);
      expect(new Set(submitted.map((e) => e.id)).size).toBe(2);
    });

    // ORC-399, criterion 3: the actor is the GitHub login signed in, as for the webhooks, with the role the guard gives.
    it('journals the pauses, stops, take-overs and defects of whoever signed in with GitHub as github:<login>, an operator', async () => {
      const { app, store, submitted } = await setup({ githubLogin: GITHUB, takeOver: { attach: async () => undefined, keepBundle: async () => '/b.bundle' } });
      await atWork(store);
      const { headers } = await signIn(app);
      expect((await app.request('/api/runs/r1/pause', { method: 'POST' })).status).toBe(401);
      for (const path of ['/api/runs/r1/pause', '/api/runs/r1/stop', '/api/runs/r1/take-over', '/api/tickets/p/REL-1/stop']) {
        expect((await app.request(path, { method: 'POST', headers })).status, path).toBe(200);
      }
      expect(submitted.map((e) => [e.type, e.actor, e.roles])).toEqual(Array(4).fill(['control.stop', 'github:armand', ['operator']]));
      expect(submitted[0]!.payload).toEqual({ runId: 'r1', pause: true });
      await store.putTicket({ ...newTicketState('p', 'REL-1', 'Export', 'dev', 1), prNumber: 3 });
      await store.recordEvent({ ...TRUSTED, id: 'o', type: 'pr.opened', at: 2, projectId: 'p', ticketId: 'REL-1', payload: { number: 3, url: 'https://gh/pr/3', branch: 'factory/rel-1' } } as FactoryEvent);
      const defect = await app.request('/api/audit/p/REL-1/defects', { method: 'POST', headers, body: JSON.stringify({ prNumber: 3, description: 'header row missing', level: 'serious', category: 'data' }) });
      expect(defect.status).toBe(200);
      expect((await defect.json()).defect.enteredBy).toBe('github:armand');
    });

    it('takes no name from a header on the loopback: the author is local, whatever Basic header or cookie comes', async () => {
      const { app, store, submitted } = await setup();
      await atWork(store);
      await app.request('/api/runs/r1/stop', { method: 'POST', headers: { authorization: `Basic ${Buffer.from('lilian:x').toString('base64')}`, cookie: '__Host-factory_session=lilian.9999999999999.x' } });
      expect(submitted.map((e) => e.actor)).toEqual(['dashboard:local']);
    });

    it("answers 404 for an unknown run, 409 for a run that is not its ticket's at work (ended, a check), and submits nothing", async () => {
      const { app, store, submitted } = await setup();
      await store.putRun({ ...(await store.getRun('r1'))!, id: 'r0', status: 'success', endedAt: 5, token: 'tok0' });
      expect((await app.request('/api/runs/nope/stop', { method: 'POST' })).status).toBe(404);
      const ended = await app.request('/api/runs/r0/pause', { method: 'POST' });
      expect(ended.status).toBe(409);
      expect(await ended.json()).toEqual({ error: "run r0 is not the ticket's run at work" });
      // Still running, but the ticket's check, not its agent run.
      await store.putTicket({ ...newTicketState('p', 'REL-1', 'Export', 'dev', 1), verifyingRunId: 'r1' });
      expect((await app.request('/api/runs/r1/stop', { method: 'POST' })).status).toBe(409);
      expect(submitted).toEqual([]);
    });

    it('refuses a pause or a stop from another origin', async () => {
      const { app, store, submitted } = await setup();
      await atWork(store);
      const res = await app.request('http://localhost/api/runs/r1/stop', { method: 'POST', headers: { origin: 'https://evil.test' } });
      expect(res.status).toBe(403);
      expect(submitted).toEqual([]);
    });
  });

  describe('a human takes over a run (ORC-234)', () => {
    const atWork = async (store: MemoryStore) => store.putTicket({ ...newTicketState('p', 'REL-1', 'Export', 'dev', 1), activeRunId: 'r1' });
    const takenOver = async (store: MemoryStore) => store.putTicket({ ...newTicketState('p', 'REL-1', 'Export', 'dev', 1), blocked: true, blockKind: 'taken_over', blockReason: TAKEN_OVER });
    const desk = (): TakeOverDesk & { kept: { projectId: string; ticketId: string; bytes: number }[] } => {
      const kept: { projectId: string; ticketId: string; bytes: number }[] = [];
      return {
        kept,
        attach: async (projectId, ticketId) => (projectId === 'p' && ticketId === 'REL-1' ? { command: ['docker', 'exec', '-it', 'c1', 'sh'], env: { DOCKER_HOST: 'unix:///run/user/1000/docker.sock' } } : undefined),
        keepBundle: async (projectId, ticketId, bytes) => (kept.push({ projectId, ticketId, bytes: bytes.byteLength }), `/runs/take-over-${projectId}-${ticketId}/1.bundle`),
      };
    };

    it('takes over that run alone: the stop names it and asks the take-over, its author and the role the guard gives journaled with it', async () => {
      const { app, store, submitted } = await setup({ takeOver: desk() });
      await atWork(store);
      expect((await app.request('/api/runs/r1/take-over', { method: 'POST' })).status).toBe(200);
      expect(submitted).toEqual([expect.objectContaining({ type: 'control.stop', projectId: 'p', ticketId: 'REL-1', actor: 'dashboard:local', roles: ['operator'], payload: { runId: 'r1', takeOver: true } })]);
    });

    it('refuses a take-over without sandboxes: never a shell on the server', async () => {
      const { app, store, submitted } = await setup();
      await atWork(store);
      const res = await app.request('/api/runs/r1/take-over', { method: 'POST' });
      expect(res.status).toBe(409);
      expect((await res.json()).error).toMatch(/sandbox/);
      expect(submitted).toEqual([]);
    });

    it("answers 409 for a run that is not its ticket's at work, and refuses another origin", async () => {
      const { app, store, submitted } = await setup({ takeOver: desk() });
      expect((await app.request('/api/runs/r1/take-over', { method: 'POST' })).status).toBe(409);
      await atWork(store);
      expect((await app.request('http://localhost/api/runs/r1/take-over', { method: 'POST', headers: { origin: 'https://evil.test' } })).status).toBe(403);
      expect(submitted).toEqual([]);
    });

    it("gives the command that opens a shell in the take-over's container, for a ticket taken over only", async () => {
      const { app, store } = await setup({ takeOver: desk() });
      expect((await app.request('/api/tickets/p/REL-1/take-over')).status).toBe(409);
      await takenOver(store);
      const res = await app.request('/api/tickets/p/REL-1/take-over');
      expect(res.status).toBe(200);
      expect(await res.json()).toEqual({ command: ['docker', 'exec', '-it', 'c1', 'sh'], env: { DOCKER_HOST: 'unix:///run/user/1000/docker.sock' } });
    });

    it('keeps a bundle handed back and submits it, journaled with its author: the factory checks it before any push', async () => {
      const d = desk();
      const { app, store, submitted } = await setup({ takeOver: d });
      await takenOver(store);
      const res = await app.request('/api/tickets/p/REL-1/take-over/bundle', { method: 'POST', body: new Uint8Array([1, 2, 3]) });
      expect(res.status).toBe(200);
      expect(d.kept).toEqual([{ projectId: 'p', ticketId: 'REL-1', bytes: 3 }]);
      expect(submitted).toEqual([expect.objectContaining({ type: 'control.bundle', projectId: 'p', ticketId: 'REL-1', actor: 'dashboard:local', roles: ['operator'], payload: { file: '/runs/take-over-p-REL-1/1.bundle' } })]);
    });

    it('takes no bundle for a ticket not taken over, nor an empty one, nor without sandboxes', async () => {
      const d = desk();
      const { app, store, submitted } = await setup({ takeOver: d });
      expect((await app.request('/api/tickets/p/REL-1/take-over/bundle', { method: 'POST', body: new Uint8Array([1]) })).status).toBe(409);
      await takenOver(store);
      expect((await app.request('/api/tickets/p/REL-1/take-over/bundle', { method: 'POST', body: new Uint8Array() })).status).toBe(400);
      const none = await setup();
      await takenOver(none.store);
      expect((await none.app.request('/api/tickets/p/REL-1/take-over/bundle', { method: 'POST', body: new Uint8Array([1]) })).status).toBe(409);
      expect([...submitted, ...none.submitted]).toEqual([]);
      expect(d.kept).toEqual([]);
    });
  });

  it("answers 404 on factory-agent's API, with or without the run token, behind the GitHub sign-in or not: the MCP is all that is left (ORC-192)", async () => {
    const open = await setup();
    const guarded = await setup({ githubLogin: GITHUB });
    const token = { authorization: 'Bearer tok' };
    for (const path of FACTORY_AGENT_PATHS) {
      for (const [app, init, how] of [[open.app, { headers: token }, 'token'], [open.app, {}, 'no token'], [guarded.app, { method: 'POST', headers: token }, 'sign-in']] as const) {
        expect((await app.request(path, init)).status, `${path} ${how}`).toBe(404);
      }
    }
    expect([...open.submitted, ...guarded.submitted]).toEqual([]);
  });

  it('the agent listener serves the factory MCP, with its run token, and nothing else (ORC-204)', async () => {
    const { app } = await setup({ githubLogin: GITHUB });
    const get = (path: string) => agentOnly(app)(new Request(`http://172.17.0.1:4101${path}`, { headers: { authorization: 'Bearer tok' } }));
    for (const path of ['/api/state', '/', '/webhooks/linear', '/agent/../api/state', '/agent%2F..%2Fapi/state', ...FACTORY_AGENT_PATHS]) {
      expect((await get(path)).status, path).toBe(404);
    }
  });

  it('returns a transcript and serves the UI', async () => {
    const { app, transcriptsDir } = await setup();
    writeFileSync(join(transcriptsDir, 'r1.jsonl'), '{"type":"system"}\n{"type":"result"}\n');
    expect(await (await app.request('/api/runs/r1/transcript')).json()).toEqual([{ type: 'system' }, { type: 'result' }]);
    expect(await (await app.request('/')).text()).toContain('Factory');
    expect(await (await app.request('/some/route')).text()).toContain('Factory');
  });

  it('does not serve files outside webDir', async () => {
    const { app, webDir } = await setup();
    writeFileSync(join(webDir, '..', 'factory-secret.txt'), 'TOPSECRET');
    for (const path of ['/%2e%2e/factory-secret.txt', '/..%2ffactory-secret.txt', '/../factory-secret.txt']) {
      const res = await app.request(path);
      expect(await res.text()).not.toContain('TOPSECRET');
    }
  });

  it('returns 404 on a malformed URI without throwing', async () => {
    const { app } = await setup();
    const res = await app.request('/%E0%A4%A');
    expect(res.status).toBe(404);
  });

  it('skips a truncated last transcript line', async () => {
    const { app, transcriptsDir } = await setup();
    writeFileSync(join(transcriptsDir, 'r2.jsonl'), '{"type":"system"}\n{"type":"res');
    const res = await app.request('/api/runs/r2/transcript');
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual([{ type: 'system' }]);
  });

  describe('factory MCP (ORC-288)', () => {
    const output = { status: 'done', summary: 'Export ajouté', tests_added: ['export.test.ts'], why: 'demandé', assumptions: [], risks: [], untested: [], review_hints: [] };
    const rpc = (app: Awaited<ReturnType<typeof setup>>['app'], body: unknown, token = 'tok') => agentOnly(app)(new Request('http://172.17.0.1:4101/agent/mcp', mcpRequest(body, token)));
    const call = async (app: Awaited<ReturnType<typeof setup>>['app'], name: string, args: unknown) =>
      (await (await rpc(app, { jsonrpc: '2.0', id: 3, method: 'tools/call', params: { name, arguments: args } })).json()).result;

    it('initializes, echoing a known protocol version, and acknowledges the initialized notification', async () => {
      const { app } = await setup();
      const res = await (await rpc(app, { jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'claude-code', version: '2' } } })).json();
      expect(res).toMatchObject({ jsonrpc: '2.0', id: 1, result: { protocolVersion: '2025-06-18', capabilities: { tools: {} }, serverInfo: { name: 'factory' } } });
      const unknown = await (await rpc(app, { jsonrpc: '2.0', id: 2, method: 'initialize', params: { protocolVersion: '1999-01-01' } })).json();
      expect(unknown.result.protocolVersion).toBe('2025-11-25');
      const note = await rpc(app, { jsonrpc: '2.0', method: 'notifications/initialized' });
      expect(note.status).toBe(202);
      expect(await note.text()).toBe('');
      expect(await (await rpc(app, { jsonrpc: '2.0', id: 4, method: 'ping' })).json()).toEqual({ jsonrpc: '2.0', id: 4, result: {} });
    });

    it('answers any method but POST with 405 Allow: POST, never the UI', async () => {
      const { app } = await setup();
      for (const method of ['GET', 'DELETE']) {
        const res = await agentOnly(app)(new Request('http://172.17.0.1:4101/agent/mcp', { method, headers: { authorization: 'Bearer tok' } }));
        expect(res.status).toBe(405);
        expect(res.headers.get('allow')).toBe('POST');
      }
    });

    it('lists exactly submit_result, with the output JSON Schema, and kb_search: no ask (ORC-400)', async () => {
      const { app } = await setup();
      const { tools } = (await (await rpc(app, { jsonrpc: '2.0', id: 1, method: 'tools/list' })).json()).result;
      expect(tools.map((t: { name: string }) => t.name)).toEqual(['submit_result', 'kb_search']);
      expect(tools[0].inputSchema).toMatchObject({ type: 'object', required: expect.arrayContaining(['status', 'summary', 'review_hints']), additionalProperties: false });
      expect(tools[1].inputSchema).toMatchObject({ type: 'object', required: ['query'] });
    });

    it('kb_search answers with the notes the server searched, the runner reading no repository (ORC-232)', async () => {
      const queries: string[] = [];
      const { app } = await setup({
        knowledgeSearch: async (q) => {
          queries.push(q);
          return [{ file: 'notes/scores.md', line: 4, text: 'Les agrégats se calculent côté serveur.' }];
        },
      });
      expect(await call(app, 'kb_search', { query: 'agrégats serveur' })).toEqual({ content: [{ type: 'text', text: 'notes/scores.md:4: Les agrégats se calculent côté serveur.' }] });
      expect(queries).toEqual(['agrégats serveur']);
      expect((await call(app, 'kb_search', {})).isError).toBe(true);
    });

    it('kb_search says when nothing matches, and when the factory has no knowledge base', async () => {
      expect((await call((await setup({ knowledgeSearch: async () => [] })).app, 'kb_search', { query: 'xyzzy' })).content[0].text).toBe('No note matches.');
      const none = await call((await setup()).app, 'kb_search', { query: 'scores' });
      expect(none.content[0].text).toBe('This factory has no knowledge base.');
      expect(none.isError).toBeUndefined();
      const broken = await call((await setup({ knowledgeSearch: async () => Promise.reject(new Error('EISDIR: notes/old.md')) })).app, 'kb_search', { query: 'scores' });
      expect(broken).toEqual({ content: [{ type: 'text', text: 'Knowledge base search failed: EISDIR: notes/old.md' }], isError: true });
    });

    it("kb_search of a replayed ticket's run searches the knowledge base at its start, none with --memory off (ORC-376)", async () => {
      const issue = { identifier: 'REL-1', title: 'Export, as it was', description: '', url: '', stateName: '', stateType: 'unstarted', labels: [], teamKey: 'REL', priority: 0, createdAt: 0 };
      const searched: (string | undefined)[] = [];
      const knowledgeSearch = async (_q: string, repo?: string) => (searched.push(repo), [{ file: 'notes/csv.md', line: 1, text: repo ? 'CSV, then' : 'CSV, learned from its PR' }]);
      const then = await setup({ replays: { of: async () => ({ clone: '/ghost/g1/REL-1/repo', knowledge: '/ghost/g1/REL-1/knowledge', issue }) }, knowledgeSearch });
      // Never the knowledge base of now, which may hold a note learned from the ticket's own PR.
      expect((await call(then.app, 'kb_search', { query: 'export' })).content[0].text).toBe('notes/csv.md:1: CSV, then');
      expect(searched).toEqual(['/ghost/g1/REL-1/knowledge']);
      const off = await setup({ replays: { of: async () => ({ clone: '/ghost/g1/REL-1/repo', issue }) }, knowledgeSearch });
      expect((await call(off.app, 'kb_search', { query: 'export' })).content[0].text).toBe('No note matches.');
      expect(searched).toEqual(['/ghost/g1/REL-1/knowledge']);
    });

    it('submit_result stores a valid output for the run of the token, the last one winning', async () => {
      const { app, store } = await setup();
      expect(await call(app, 'submit_result', { ...output, summary: 'premier' })).toEqual({ content: [{ type: 'text', text: 'Result recorded.' }] });
      await call(app, 'submit_result', output);
      expect(JSON.parse((await store.getMeta('agent-output:r1'))!)).toEqual(output);
    });

    it('submit_result refuses an invalid output, naming the fields, and stores nothing', async () => {
      const { app, store } = await setup();
      const res = await call(app, 'submit_result', { ...output, status: 'blocked', summary: '' });
      expect(res.isError).toBe(true);
      expect(res.content[0].text).toContain('summary');
      expect(res.content[0].text).toContain('question');
      expect(await store.getMeta('agent-output:r1')).toBeUndefined();
    });

    it('answers 401 without a valid run token, -32601 on an unknown method, -32602 on an unknown tool', async () => {
      const { app } = await setup();
      expect((await rpc(app, { jsonrpc: '2.0', id: 1, method: 'tools/list' }, 'nope')).status).toBe(401);
      const unknown = await (await rpc(app, { jsonrpc: '2.0', id: 7, method: 'server/discover' })).json();
      expect(unknown).toMatchObject({ jsonrpc: '2.0', id: 7, error: { code: -32601 } });
      const tool = await (await rpc(app, { jsonrpc: '2.0', id: 8, method: 'tools/call', params: { name: 'rm', arguments: {} } })).json();
      expect(tool.error.code).toBe(-32602);
      // No ask (ORC-400): a question ends the run with a blocked submit_result.
      const ask = await (await rpc(app, { jsonrpc: '2.0', id: 9, method: 'tools/call', params: { name: 'ask', arguments: { text: 'Quelle base ?' } } })).json();
      expect(ask.error).toMatchObject({ code: -32602, message: 'Unknown tool: ask' });
    });
  });

  // ORC-399: off the loopback, one account per person, through the factory's GitHub App; the shared password is gone.
  describe('GitHub sign-in (non-loopback host)', () => {
    // Criterion 1 (ORC-222's criterion 2): a visitor not signed in is refused.
    it('refuses a visitor not signed in: 401 on the API, the diagnosis and /oauth/start; a page sends them to GitHub', async () => {
      const { app, submitted } = await setup({ githubLogin: GITHUB });
      for (const path of ['/api/state', '/', '/oauth/start', '/api/runs/r1/transcript', '/api/runs/r1', '/tickets/REL-1/diagnosis']) {
        const res = await app.request(path);
        expect(res.status, path).toBe(401);
        expect(res.headers.get('www-authenticate'), path).toBeNull();
      }
      expect((await app.request('/api/tickets/p/REL-1/stop', { method: 'POST' })).status).toBe(401);
      // A browser opening a page: GitHub's authorization of the App, its state kept in a cookie of this site alone.
      const { res, state, stateCookie } = await startSignIn(app);
      expect(res.status).toBe(302);
      expect(res.headers.get('location')).toBe(`https://github.test/login/oauth/authorize?state=${state}`);
      expect(state).toMatch(/^[0-9a-f]{32}$/);
      expect(stateCookie).toBe(`__Host-factory_oauth=${state}`);
      expect(res.headers.getSetCookie()[0]).toMatch(/; Max-Age=600; Path=\/; HttpOnly; Secure; SameSite=Lax$/);
      expect(submitted).toEqual([]);
    });

    it('signs in a person of the list: a signed session cookie, HttpOnly, Secure and SameSite, then the dashboard answers', async () => {
      const clock = new FakeClock(10);
      const { app } = await setup({ githubLogin: GITHUB, clock });
      const { back, headers } = await signIn(app);
      expect(back.status).toBe(302);
      expect(back.headers.get('location')).toBe('/');
      const session = back.headers.getSetCookie().find((c) => c.startsWith('__Host-factory_session='))!;
      expect(session).toMatch(/^__Host-factory_session=armand\.\d+\.[\w-]+; Max-Age=43200; Path=\/; HttpOnly; Secure; SameSite=Lax$/);
      // The state is spent with the callback.
      expect(back.headers.getSetCookie()).toContainEqual(expect.stringMatching(/^__Host-factory_oauth=; Max-Age=0/));
      expect((await app.request('/api/state', { headers })).status).toBe(200);
      expect((await app.request('/', { headers })).status).toBe(200);
      // A session that is forged, changed, or past its 12 hours is refused.
      const [, expires, mac] = headers.cookie.split('=')[1]!.split('.');
      expect((await app.request('/api/state', { headers: { cookie: `__Host-factory_session=lilianpe.${expires}.${mac}` } })).status).toBe(401);
      expect((await app.request('/api/state', { headers: { cookie: '__Host-factory_session=armand.9999999999999.forged' } })).status).toBe(401);
      clock.advance(12 * 3_600_000);
      expect((await app.request('/api/state', { headers })).status).toBe(401);
    });

    // Criterion 2: GitHub says who it is; the list, org or team of factory.yml decides whether they come in.
    it('refuses after the GitHub sign-in a person outside the list, org or team: 403, no session, logged', async () => {
      const { app, bus } = await setup({ githubLogin: GITHUB });
      const logs: string[] = [];
      bus.subscribe((m) => void (m.kind === 'log' && logs.push(m.message)));
      const { back, headers } = await signIn(app, 'mallory');
      expect(back.status).toBe(403);
      expect(await back.text()).toContain('mallory is not allowed');
      expect(headers.cookie).toBe('');
      expect(logs).toEqual(["GitHub sign-in refused to the dashboard: mallory is not in its list, org or team (factory.yml dashboard; an org or a team also needs the App's Members: read permission and its installation there)"]);
    });

    it('refuses a callback whose state is not the one this browser was given: no code is exchanged', async () => {
      const signInSpy = vi.fn(GITHUB.signIn);
      const { app } = await setup({ githubLogin: { ...GITHUB, signIn: signInSpy } });
      const { state, stateCookie } = await startSignIn(app);
      // No state cookie, another state cookie, or this browser's cookie with a forged state.
      for (const [cookie, given] of [[undefined, state], ['__Host-factory_oauth=another', state], [stateCookie, 'forged']] as const) {
        const res = await app.request(`/auth/github/callback?code=armand&state=${given}`, { headers: cookie ? { cookie } : {} });
        expect(res.status).toBe(400);
        expect(cookieOf(res, '__Host-factory_session')).toBeUndefined();
      }
      expect(signInSpy).not.toHaveBeenCalled();
    });

    it('answers 502 when GitHub fails the sign-in, and signs no one in', async () => {
      const { app } = await setup({ githubLogin: { ...GITHUB, signIn: async () => Promise.reject(new Error('GitHub OAuth refused: bad_verification_code')) } });
      const { back, headers } = await signIn(app);
      expect(back.status).toBe(502);
      expect(await back.text()).toContain('bad_verification_code');
      expect(headers.cookie).toBe('');
    });

    it('leaves the webhooks, the OAuth callbacks and the run-token agent API open', async () => {
      const { app } = await setup({ githubLogin: GITHUB });
      expect((await app.request('/webhooks/linear', { method: 'POST', body: '{}' })).status).toBe(200);
      // Its own signature guards it: the answer is the ingestion's, never the sign-in's.
      expect((await app.request('/webhooks/github', { method: 'POST', body: '{}' })).status).toBe(401);
      expect((await app.request('/oauth/callback?code=x&state=y')).status).not.toBe(401);
      expect((await app.request('/auth/github/callback?code=x&state=y')).status).toBe(400);
      expect((await app.request('/agent/mcp', mcpRequest())).status).toBe(200);
    });

    it('has no GitHub callback on the loopback, where nobody signs in: the path is a page of the interface, and no session is set', async () => {
      const { app } = await setup();
      const res = await app.request('/auth/github/callback?code=armand&state=s');
      expect(cookieOf(res, '__Host-factory_session')).toBeUndefined();
      expect(await res.text()).toBe('<h1>Factory</h1>');
      expect((await app.request('/', { headers: { accept: 'text/html' } })).status).toBe(200);
    });

    // ORC-222: what the sign-in does not guard is guarded by a signature (the webhooks, each tested in bootstrap.test.ts), an OAuth
    // state (Linear's callback, GitHub's sign-in callback), or the run token. A route added open outside these fails here before it ships.
    it('leaves no other route open: a new inbound route needs its own guard', async () => {
      const { app } = await setup({ githubLogin: GITHUB });
      const open: string[] = [];
      for (const { method, path } of app.routes) {
        // `/agent` passes the sign-in: the MCP answers 401 without its run token to POST and 405 otherwise (its ALL routes are
        // probed with GET), every other path 404 (ORC-192). A route added there fails here.
        const agent = isAgentPath(path);
        const m = method !== 'ALL' ? method : agent ? 'GET' : 'POST';
        const res = await app.request(path.replace(/:[^/]+|\*/g, 'x'), { method: m, body: m === 'GET' ? undefined : '{}' });
        const expected = path !== AGENT_MCP_PATH ? 404 : m === 'POST' ? 401 : 405;
        const refused = res.status === 401 && (await res.clone().json().catch(() => ({}))).error === 'sign in with GitHub first';
        const guarded = agent ? !refused && res.status === expected : refused;
        if (!guarded) open.push(`${m} ${path}`);
      }
      // The CLI's routes are walked here too: over HTTP they ask for the sign-in like any other. Only the socket's listener
      // (`cliOnly`, below) lets them in without one, and it is no route of this app: nothing from the Internet reaches it.
      expect([...new Set(open)].sort()).toEqual(['GET /auth/github/callback', 'GET /health', 'GET /oauth/callback', 'POST /webhooks/github', 'POST /webhooks/linear']);
    });

    // ORC-405, criterion 3: open, so that a monitor reaches it without a session; the state alone, nothing of a ticket or the configuration.
    it('answers /health without a session, with the state alone: no ticket, no configuration problem', async () => {
      const { app } = await setup({ githubLogin: GITHUB, configProblems: ['factory.yml: project api, repo acme/secret-api: no workflow'] });
      const res = await app.request('/health');
      expect(res.status).toBe(503);
      expect(await res.json()).toEqual({ ok: false, store: 'ok', takingTickets: false });
      // The HEAD an uptime monitor sends gets the same status.
      expect((await app.request('/health', { method: 'HEAD' })).status).toBe(503);
    });
  });

  // ORC-405: `factory status|stop|pause|resume` on the server of an exposed daemon, through the Unix socket in FACTORY_HOME,
  // which its file mode guards; the actor is `cli:<host>`, checked on the ORC-186 matrix as an operator.
  describe("the CLI's socket listener", () => {
    // Criterion 1: the CLI's commands, without a GitHub session.
    it("serves the CLI's commands without a session, journaled as cli:<host>, an operator; nothing else", async () => {
      const { app, submitted } = await setup({ githubLogin: GITHUB });
      const viaSocket = cliOnly(app, 'srv-1');
      const ask = (path: string, method = 'GET') => viaSocket(new Request(`http://localhost${path}`, { method }));
      expect((await ask('/api/state')).status).toBe(200);
      expect((await ask('/api/tickets/p/REL-1/stop', 'POST')).status).toBe(200);
      expect(submitted.map((e) => [e.type, e.actor, e.roles])).toEqual([['control.stop', 'cli:srv-1', ['operator']]]);
      // The CLI's routes alone: the dashboard, a run's controls, the diagnosis and the rest are not reached this way.
      for (const [path, method] of [['/', 'GET'], ['/api/runs/r1', 'GET'], ['/api/runs/r1/stop', 'POST'], ['/api/runs/r1/take-over', 'POST'], ['/tickets/REL-1/diagnosis', 'GET'], ['/health', 'GET'], ['/api/state', 'POST'], ['/api/control/pause', 'POST'], ['/api/control/resume', 'POST']]) {
        expect((await ask(path!, method)).status, `${method} ${path}`).toBe(404);
      }
      expect(submitted).toHaveLength(1);
    });

    // Criterion 2: the same routes over HTTP still ask for the sign-in, whatever a request claims.
    it('leaves the same routes behind the sign-in over HTTP, whatever header a request carries', async () => {
      const { app, submitted } = await setup({ githubLogin: GITHUB });
      const claims = { 'x-forwarded-for': '127.0.0.1', host: 'localhost', 'user-agent': 'factory-cli', cookie: 'cli=1' };
      expect((await app.request('/api/state', { headers: claims })).status).toBe(401);
      expect((await app.request('/api/tickets/p/REL-1/stop', { method: 'POST', headers: claims })).status).toBe(401);
      expect(submitted).toEqual([]);
    });

    it('answers on the loopback daemon too, under any Host the client sends, with the same actor', async () => {
      const { app, submitted } = await setup();
      const res = await cliOnly(app, 'srv-1')(new Request('http://factory.sock/api/tickets/p/REL-1/stop', { method: 'POST' }));
      expect(res.status).toBe(200);
      expect(submitted.map((e) => e.actor)).toEqual(['cli:srv-1']);
    });
  });

  describe('CSRF', () => {
    it('rejects a mutating API call from another origin', async () => {
      const { app, submitted } = await setup();
      const res = await app.request('/api/tickets/p/REL-1/stop', { method: 'POST', headers: { origin: 'https://evil.example' } });
      expect(res.status).toBe(403);
      const stop = await app.request('/api/tickets/p/REL-1/stop', { method: 'POST', headers: { origin: 'null' } });
      expect(stop.status).toBe(403);
      expect(submitted).toEqual([]);
    });

    it('accepts same-origin and Origin-less calls', async () => {
      const { app, submitted } = await setup();
      expect((await app.request('http://localhost:4100/api/tickets/p/REL-1/stop', { method: 'POST', headers: { origin: 'http://localhost:4100' } })).status).toBe(200);
      expect((await app.request('/api/tickets/p/REL-1/stop', { method: 'POST' })).status).toBe(200);
      expect(submitted).toHaveLength(2);
    });
  });

  describe("behind the host's TLS reverse proxy (ORC-221)", () => {
    // What a proxy that keeps the Host sends on: the public name, its own X-Forwarded-*, on plain HTTP.
    const PUBLIC = 'factory.example.com';
    const proxied = (headers: Record<string, string> = {}) => ({ host: PUBLIC, 'x-forwarded-proto': 'https', 'x-forwarded-for': '203.0.113.7', 'x-forwarded-host': PUBLIC, ...headers });
    /** A write of the interface's through the proxy, signed in: each test changes the headers it is about. */
    const stop = async (url: string, headers: Record<string, string>) => {
      const { app, submitted } = await setup({ githubLogin: GITHUB });
      const session = await signIn(app);
      return { status: (await app.request(`${url}/api/tickets/p/REL-1/stop`, { method: 'POST', headers: proxied({ ...session.headers, ...headers }) })).status, submitted };
    };

    it('takes the webhooks under the public name, on plain HTTP, the headers passed on as they came', async () => {
      const { app, linearWebhook, githubWebhook } = await setup({ githubLogin: GITHUB });
      expect((await app.request(`http://${PUBLIC}/webhooks/linear`, { method: 'POST', body: '{}', headers: proxied() })).status).toBe(200);
      await app.request(`http://${PUBLIC}/webhooks/github`, { method: 'POST', body: '{}', headers: proxied({ 'x-hub-signature-256': 'sha256=00' }) });
      expect(githubWebhook).toHaveBeenCalledWith('{}', expect.objectContaining({ 'x-hub-signature-256': 'sha256=00', 'x-forwarded-proto': 'https' }));
      expect(linearWebhook).toHaveBeenCalledTimes(1);
    });

    it("serves the interface's writes from the public HTTPS origin: the scheme never counts, only the name", async () => {
      const { status, submitted } = await stop(`http://${PUBLIC}`, { origin: `https://${PUBLIC}` });
      expect(status).toBe(200);
      expect(submitted).toHaveLength(1);
    });

    it('trusts no X-Forwarded-Host: a forged one does not let another origin write', async () => {
      const { status, submitted } = await stop(`http://${PUBLIC}`, { origin: 'https://evil.example', 'x-forwarded-host': 'evil.example' });
      expect(status).toBe(403);
      expect(submitted).toEqual([]);
    });

    it("refuses the interface's writes behind a proxy that rewrites the Host: it must pass the public name on", async () => {
      const { status, submitted } = await stop('http://127.0.0.1:4100', { host: '127.0.0.1:4100', origin: `https://${PUBLIC}` });
      expect(status).toBe(403);
      expect(submitted).toEqual([]);
    });
  });

  describe('a foreign Host is refused: DNS rebinding (ORC-349)', () => {
    // A page of evil.example rebound to 127.0.0.1 sends Host and Origin of its own name: equal, so the Origin check passes.
    const as = (host: string, init: RequestInit = {}) => ({ ...init, headers: { ...(init.headers as Record<string, string>), host } });

    it('refuses the interface, its reads and its writes, under a name that is not the loopback or the public URL', async () => {
      const { app, submitted } = await setup();
      expect((await app.request('/api/state', as('evil.example:4100'))).status).toBe(403);
      expect((await app.request('/', as('evil.example'))).status).toBe(403);
      const stop = await app.request('/api/tickets/p/REL-1/stop', as('evil.example:4100', { method: 'POST', headers: { origin: 'http://evil.example:4100' } }));
      expect(stop.status).toBe(403);
      expect(submitted).toEqual([]);
    });

    it('answers under the loopback names alone, not a tunnel that brings the public URL here', async () => {
      const { app } = await setup();
      for (const host of ['localhost:4100', '127.0.0.1:4100', '127.0.1.1:4100', '[::1]:4100', 'LOCALHOST']) expect((await app.request('/api/state', as(host))).status, host).toBe(200);
      for (const host of ['factory.example.com', '127.0.0.1.evil.example', 'localhost.evil.example:4100', '127.0.0.1x']) expect((await app.request('/api/state', as(host))).status, host).toBe(403);
    });

    it('leaves the webhooks and the run-token agent API to their own guards, and the interface off the loopback to the GitHub sign-in', async () => {
      const { app } = await setup();
      expect((await app.request('/webhooks/linear', as('relay.example', { method: 'POST', body: '{}' }))).status).toBe(200);
      expect((await app.request('/agent/mcp', as('host.containers.internal:4101', mcpRequest()))).status).toBe(200);
      const guarded = await setup({ githubLogin: GITHUB });
      const { headers } = await signIn(guarded.app);
      expect((await guarded.app.request('/api/state', as('192.168.1.20:4100', { headers }))).status).toBe(200);
    });
  });
});

describe('the health check and the diagnosis of a ticket (ORC-350)', () => {
  it('serves /health: 200 while it takes tickets, 503 when the configuration is invalid or the store does not answer, the state alone (ORC-405)', async () => {
    const ok = await setup();
    const res = await ok.app.request('/health');
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ ok: true, store: 'ok', takingTickets: true });

    // The reasons are the diagnosis' and the start's log, behind the sign-in: /health is open (ORC-405).
    const invalid = await setup({ configProblems: ['publication impossible: it needs the sandboxes and the GitHub App'] });
    const refused = await invalid.app.request('/health');
    expect(refused.status).toBe(503);
    expect(await refused.json()).toEqual({ ok: false, store: 'ok', takingTickets: false });

    const down = await setup();
    down.store.getMeta = async () => {
      throw new Error('connect ECONNREFUSED postgres://factory:pw@db');
    };
    const lost = await down.app.request('/health');
    expect(lost.status).toBe(503);
    const body = await lost.json();
    expect(body).toMatchObject({ ok: false, store: 'unreachable' });
    expect(JSON.stringify(body)).not.toContain('pw');
  });

  it('serves the diagnosis of a ticket with what holds the whole factory, 404 for a ticket it knows nothing of, 409 when two projects track it', async () => {
    const { app, store } = await setup({
      configProblems: ['no Claude token'],
      heldRows: (id) => (id === 'REL-1' ? [{ projectId: 'p', eventId: 'e1', type: 'ticket.delegated', error: 'token tok-123 refused', attempts: 3, behind: 0 }] : []),
      secrets: () => ['tok-123'],
    });
    const res = await app.request('/tickets/REL-1/diagnosis');
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body).toMatchObject({
      projectId: 'p',
      ticketId: 'REL-1',
      heldRow: { error: 'token [masked] refused' },
      factory: { takingTickets: false, configProblems: ['no Claude token'], paused: false, usageLimitedUntil: null },
    });
    expect(body.reasons).toContain('the factory launches no run, its configuration is invalid: no Claude token');
    expect(JSON.stringify(body)).not.toContain('tok-123');
    // The run's token stays out, as in /api/state.
    expect(body.run).toMatchObject({ id: 'r1', job: 'dev' });
    expect(body.run.token).toBeUndefined();

    expect((await app.request('/tickets/REL-404/diagnosis')).status).toBe(404);
    await store.putTicket(newTicketState('q', 'REL-1', 'Export', 'todo', 1));
    const twice = await app.request('/tickets/REL-1/diagnosis');
    expect(twice.status).toBe(409);
    expect(await twice.json()).toEqual({ error: 'REL-1 is tracked in several projects: ask with ?project=', projects: ['p', 'q'] });
    expect((await app.request('/tickets/REL-1/diagnosis?project=q')).status).toBe(200);
  });
});
