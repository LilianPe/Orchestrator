import { request, type RequestOptions } from 'node:http';
import { PRODUCT_NAME } from '../product.js';
import { dryRunVerdict, type DryRun, type DryRunAt } from '../core/dry-run.js';
import type { RunRecord } from '../store/types.js';
import { holds } from '../core/routing.js';
import type { TicketState } from '../core/types.js';

/** The daemon's API, as `factory status`, `stop` and `dry-run` reach it. */
export interface ControlDeps {
  api: string;
  /**
   * The daemon's Unix socket in FACTORY_HOME (ORC-405), taken first when it is there: on the server, the CLI needs no GitHub
   * sign-in. Absent, or nothing listening on it: HTTP on `api`.
   */
  socket?: string;
  out: (line: string) => void;
  /** The global `fetch`, for `api`; a test hands the server's own. */
  fetch?: (url: string, init?: RequestInit) => Promise<Response> | Response;
  /** How long a command waits for the daemon's answer (ORC-434): `ANSWER_TIMEOUT_MS`, `dryRunWaitMs` for a dry run. */
  timeoutMs?: number;
  /** The instance's limit of a command (ORC-529), which a dry run's wait follows. */
  commandTimeoutMs?: number;
}

/** The wait for the daemon's answer, past which the CLI gives up (ORC-434): it answers its commands at once. */
export const ANSWER_TIMEOUT_MS = 60_000;
/**
 * The wait for a dry run's (ORC-409), which the daemon answers once the run is recorded: each command of its setup, then of its
 * checks, under `verify`'s cap (and its last minute); no cap on the whole, so a wide one: eight times the command limit
 * (ORC-529), past seven commands at their cap, never under two hours.
 */
export const dryRunWaitMs = (commandTimeoutMs = 0): number => Math.max(2 * 60 * 60_000, 8 * commandTimeoutMs);

/**
 * Whether a socket's error came before any byte was sent, so HTTP may be tried instead without sending a command twice: one of
 * `connect`'s, whatever its code (ORC-434). No socket (ENOENT), a dead one (ECONNREFUSED), one this user may not open (EACCES), a
 * path past the OS's limit (EINVAL on Linux, ENAMETOOLONG on macOS, ORC-431); the same codes from a later call may come once the
 * daemon took the command.
 */
export const nothingReached = (err: unknown): boolean => (err as NodeJS.ErrnoException).syscall === 'connect';

/**
 * A request of the CLI's (its commands carry no body) with node's own client, which never gives up on a slow answer but at the
 * request's `signal` (ORC-434): through the daemon's Unix socket, rejected when nothing listens there; or over HTTP, where `fetch`
 * gives up after 5 minutes, before a dry run ends (ORC-409).
 */
function nodeRequest(to: RequestOptions, init: RequestInit): Promise<Response> {
  return new Promise((resolve, reject) => {
    const req = request({ ...to, method: init.method ?? 'GET', signal: init.signal ?? undefined }, (res) => {
      const chunks: Buffer[] = [];
      res.on('data', (c: Buffer) => chunks.push(c));
      res.on('end', () => resolve(new Response(Buffer.concat(chunks), { status: res.statusCode ?? 500, headers: { 'content-type': res.headers['content-type'] ?? 'text/plain' } })));
      res.on('error', reject);
    });
    req.on('error', reject);
    req.end();
  });
}

const viaSocket = (socketPath: string, path: string, init: RequestInit) => nodeRequest({ socketPath, path, headers: { host: 'localhost' } }, init);

/** `fetch`'s stand-in for a slow answer over HTTP. */
const slowFetch = (url: string, init: RequestInit = {}) => {
  const u = new URL(url);
  return nodeRequest({ host: u.hostname, port: u.port, path: `${u.pathname}${u.search}` }, init);
};

/** What `/api/state` answers and these commands read. */
interface State {
  linearConnected: boolean;
  queue: unknown[];
  tickets: (TicketState & { title: string })[];
  activeRuns: Omit<RunRecord, 'token'>[];
}

const minutes = (ms: number) => Math.max(0, Math.round(ms / 60_000));

/** A delay as the CLI tells it: in hours, minutes or seconds. */
export const delay = (ms: number) => (ms >= 3_600_000 && ms % 3_600_000 === 0 ? `${ms / 3_600_000} h` : ms >= 60_000 ? `${ms / 60_000} min` : `${ms / 1000} s`);

/** A run in one line: what it runs, since when, and whether the heartbeat still holds it (ORC-220). */
function runLine(run: Omit<RunRecord, 'token'>, now: number): string {
  const lease = run.leaseUntil !== undefined && run.leaseUntil < now ? ', lease expired' : '';
  return `    run ${run.id}: ${run.job}, for ${minutes(now - run.startedAt)} min${lease}`;
}

function formatStatus(s: State, now: number): string[] {
  const lines = [
    // Neither the dev slots nor a cost in dollars (ORC-200): the MVP counts tokens, per ticket.
    `Linear: ${s.linearConnected ? 'connected' : 'not connected'} · queue: ${s.queue.length} waiting`,
  ];
  for (const t of s.tickets) {
    lines.push(`  ${t.ticketId}  ${t.logical}${t.blocked ? ' (blocked)' : ''}${t.verifyingRunId ? ' (check running)' : ''}  ${t.title}`);
    if (t.blocked && t.blockReason) lines.push(`    ${t.blockReason}`);
    for (const run of s.activeRuns) if (run.projectId === t.projectId && run.ticketId === t.ticketId) lines.push(runLine(run, now));
  }
  return lines;
}

/**
 * The daemon's answer to `path`, through its socket when it listens there (ORC-405), else over HTTP; or undefined, the
 * reason told: a daemon that does not answer, or one that asks over HTTP for a GitHub sign-in (ORC-399), which the CLI
 * cannot give: it sends no credential.
 */
async function ask(d: ControlDeps, path: string, init: RequestInit = {}, o: { slow?: boolean } = {}): Promise<Response | undefined> {
  // One delay for the whole command, socket and HTTP together, the answer's body included (ORC-434).
  const timeoutMs = d.timeoutMs ?? (o.slow ? dryRunWaitMs(d.commandTimeoutMs) : ANSWER_TIMEOUT_MS);
  const signal = AbortSignal.timeout(timeoutMs);
  // Only the timer's own abort: an error that merely comes at its end keeps its meaning (a fallback to HTTP, say).
  const expired = (err: unknown) => signal.aborted && (err === signal.reason || (err as Error).cause === signal.reason);
  const taken = init.method === 'POST' ? 'the command may have been taken, check with `factory status`' : '';
  const timedOut = (where: string) => {
    // A dry run has no cap of its own: a long one is no stuck daemon, and a restart would lose it.
    const why = o.slow ? 'the dry run may still be under way, and recorded once it ends' : `it may be stuck, check its log or restart it${taken && `; ${taken}`}`;
    d.out(`${PRODUCT_NAME} did not answer ${where} within ${delay(timeoutMs)}: ${why}.`);
    return undefined;
  };
  if (d.socket) {
    try {
      return await viaSocket(d.socket, path, { ...init, signal });
    } catch (err) {
      if (expired(err)) return timedOut(`through ${d.socket}`);
      // A socket a daemon killed left, or one this user may not open: HTTP, as without one. Any later error may come after
      // the daemon took the command: never sent twice.
      if (!nothingReached(err)) {
        d.out(`${PRODUCT_NAME} did not answer through ${d.socket} (${(err as Error).message})${taken && `: ${taken}`}.`);
        return undefined;
      }
    }
  }
  let res: Response;
  try {
    const url = `${d.api}${path}`;
    const send = d.fetch ?? (o.slow && url.startsWith('http:') ? slowFetch : fetch);
    const answer = await send(url, { ...init, signal });
    // Read whole here, under the same delay: a body that stalls after its headers ends as a silent daemon does.
    const body = await answer.arrayBuffer();
    res = new Response(body.byteLength ? body : null, { status: answer.status, headers: answer.headers });
  } catch (err) {
    if (expired(err)) return timedOut(`on ${d.api}`);
    d.out(`${PRODUCT_NAME} does not answer on ${d.api} (${(err as Error).message}): run \`factory up\`, or check the port and FACTORY_HOME.`);
    return undefined;
  }
  if (res.status !== 401) return res;
  const onServer = d.socket ? ` On the server, the CLI goes through ${d.socket}: run it there as the factory's user (over SSH from elsewhere).` : '';
  d.out(`Access refused by the daemon: off the loopback, it asks for a GitHub sign-in, which only the dashboard gives.${onServer}`);
  return undefined;
}

/** The state; or undefined, the reason told. */
async function readState(d: ControlDeps): Promise<State | undefined> {
  const res = await ask(d, '/api/state');
  if (res && !res.ok) d.out(`The daemon answers ${res.status} on /api/state.`);
  return res?.ok ? ((await res.json()) as State) : undefined;
}

export async function runStatusCommand(d: ControlDeps, now: number = Date.now()): Promise<number> {
  const s = await readState(d);
  if (!s) return 1;
  for (const line of formatStatus(s, now)) d.out(line);
  return 0;
}

/** Asks for the stop of a ticket's work: `control.stop`, decided as any stop, whatever process started its run. */
export async function runStopCommand(d: ControlDeps, ticketId: string): Promise<number> {
  const s = await readState(d);
  if (!s) return 1;
  // A copy per project (ORC-316): the work is under the one holding the ticket.
  const copies = s.tickets.filter((x) => x.ticketId === ticketId);
  const t = copies.find(holds) ?? copies[0];
  if (!t) {
    d.out(`Ticket ${ticketId} unknown to ${PRODUCT_NAME}.`);
    return 1;
  }
  const res = await ask(d, `/api/tickets/${t.projectId}/${ticketId}/stop`, { method: 'POST' });
  if (!res) return 1;
  if (!res.ok) {
    d.out(`The daemon refuses to stop ${ticketId} (${res.status}).`);
    return 1;
  }
  d.out(`Stop requested for ${ticketId}.`);
  return 0;
}

// eslint-disable-next-line no-control-regex -- every control character but the tab and the line feed: C0, DEL and C1.
const CONTROL = /[\u0000-\u0008\u000B-\u001F\u007F-\u009F]/g;

/**
 * `factory dry-run <project>` (ORC-409): the daemon runs the dry run of the project's default branch and records it, as a delegated
 * ticket's launch does, and the CLI prints it once recorded: green, or red, with each break, its step, command, cause and an
 * excerpt of what the command printed: a setup that declares `setup_secrets` among them (ORC-461). 0 unless red.
 * `at`: a commit or a branch's head instead (ORC-524), which leaves the project's tickets as they were.
 */
export async function runDryRunCommand(d: ControlDeps, projectId: string, at: DryRunAt = {}): Promise<number> {
  d.out(`Dry run of ${projectId} under way: its setup and commands in the sandbox, as verify runs them (minutes)…`);
  const query = new URLSearchParams(Object.entries(at).filter(([, v]) => v !== undefined)).toString();
  const res = await ask(d, `/api/projects/${encodeURIComponent(projectId)}/dry-run${query && `?${query}`}`, { method: 'POST' }, { slow: true });
  if (!res) return 1;
  // What code that may not be reviewed printed (ORC-524): no control character of it reaches the terminal, and none of its
  // line breaks starts a line that would read as one of the CLI's.
  const out = (line: string) => d.out(line.replace(/[\r\n]+/g, ' ').replace(CONTROL, ''));
  if (!res.ok) {
    const { error } = (await res.json().catch(() => ({}))) as { error?: string };
    out(`No dry run recorded (${res.status}): ${error ?? 'the daemon refuses it'}.`);
    return 1;
  }
  const run = (await res.json()) as DryRun;
  const verdict = dryRunVerdict(run);
  // A daemon not restarted since it learned the options ignores them.
  if (query && run.target !== 'commit') {
    d.out(`The daemon ran the dry run of the default branch instead, and recorded it (${verdict}): restart it, then run this again.`);
    return 1;
  }
  const sha = run.sha.slice(0, 12);
  const on = run.branch !== undefined ? `branch ${run.branch} (${sha})` : run.target === 'commit' ? `commit ${sha}` : sha;
  out(`Dry run of ${projectId} on ${on}: ${verdict}${run.commands.length ? ` (${run.commands.join(' · ')})` : ''}.`);
  for (const warning of run.warnings ?? []) out(warning);
  for (const b of run.breaks) {
    out(`  ${b.kind}, ${b.step} \`${b.command}\`: ${b.detail}`);
    for (const line of b.output.split(/\r\n?|\n/).filter((l) => l.trim())) out(`    | ${line}`);
  }
  if (run.target === 'commit') out(`The tickets of ${projectId} are not affected: only the dry run of the default branch gates them.`);
  else if (verdict === 'red') out(`The tickets of ${projectId} are refused while its dry run is red: fix what breaks, then run this again. A ticket it refused starts on a reply once it is green.`);
  return verdict === 'red' ? 1 : 0;
}
