import { ArtifactsRefused, NoCommitsBetween, ReviewLinesRefused } from './types.js';
import { generateKeyPairSync, verify } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import { describeForgeContract } from '../../../test/contracts/forge.contract.js';
import {
  createAppJwt,
  GitHubAppForge,
  parseGitHubRemote,
  streamTail,
  type HttpClient,
  type HttpRequest,
} from './github-app.js';

const { privateKey, publicKey } = generateKeyPairSync('rsa', { modulusLength: 2048 });
const privatePem = privateKey.export({ type: 'pkcs8', format: 'pem' }).toString();
const NOW = Date.parse('2026-10-22T10:00:00Z');

interface Call {
  method: string;
  url: string;
  headers: Record<string, string>;
  body: unknown;
}

/** `raw` is sent as is, for an answer that is not JSON; `body` is sent as JSON. */
type Route = (url: URL, init: HttpRequest, body: unknown) => { status?: number; body?: unknown; raw?: string; headers?: Record<string, string> } | undefined;

function fakeHttp(routes: Route[], calls: Call[] = []): HttpClient {
  return async (url, init) => {
    const parsed = new URL(url);
    const body = init.body ? JSON.parse(init.body) : undefined;
    calls.push({ method: init.method, url, headers: init.headers, body });
    for (const route of routes) {
      const res = route(parsed, init, body);
      if (res) {
        const status = res.status ?? 200;
        const text = res.raw ?? (res.body === undefined ? '' : JSON.stringify(res.body));
        const headers = Object.fromEntries(Object.entries(res.headers ?? {}).map(([k, v]) => [k.toLowerCase(), v]));
        return { ok: status < 400, status, headers: { get: (name: string) => headers[name.toLowerCase()] ?? null }, text: async () => text };
      }
    }
    throw new Error(`unexpected ${init.method} ${parsed.pathname}`);
  };
}

function tokenRoute(id: string | number, token = 'ghs_test_token', expiresAt = new Date(NOW + 2 * 60 * 60_000).toISOString()): Route {
  return (url) =>
    url.pathname === `/app/installations/${id}/access_tokens`
      ? { body: { token, expires_at: expiresAt } }
      : undefined;
}

function installationRoute(id = 42): Route {
  return (url) => (url.pathname === '/repos/acme/app/installation' ? { body: { id } } : undefined);
}

function pullsRoute(pulls: unknown): Route {
  return (url) => (url.pathname === '/repos/acme/app/pulls' ? { body: pulls } : undefined);
}

function checksRoutes(runs: unknown[], statuses: unknown[]): Route[] {
  return [
    (url) => (url.pathname === '/repos/acme/app/commits/abc123/check-runs' ? { body: { check_runs: runs } } : undefined),
    (url) => (url.pathname === '/repos/acme/app/commits/abc123/status' ? { body: { statuses } } : undefined),
  ];
}

function makeForge(
  routes: Route[],
  opts: { now?: () => number; calls?: Call[]; log?: (m: string) => void; installationId?: number } = {},
) {
  const calls = opts.calls ?? [];
  const forge = new GitHubAppForge({
    appId: '123',
    privateKey: privatePem,
    installationId: opts.installationId,
    http: fakeHttp(routes, calls),
    now: opts.now ?? (() => NOW),
    log: opts.log,
  });
  return { forge, calls };
}

const openPr = (overrides: Record<string, unknown> = {}) => ({
  number: 7,
  html_url: 'https://github.com/acme/app/pull/7',
  state: 'open',
  merged_at: null,
  head: { ref: 'factory/REL-1', sha: 'abc123' },
  ...overrides,
});

/** A GraphQL connection page: `next` is the cursor of the page after it, `null` on the last one. */
const conn = <N>(nodes: N[], next: string | null = null) => ({ nodes, pageInfo: { hasNextPage: next !== null, endCursor: next } });
const thread = (isResolved: boolean, comments: unknown[], next: string | null = null, id = 'thread') => ({ id, isResolved, comments: conn(comments, next) });
const threadsAnswer = (threads: unknown[], next: string | null = null) => ({ data: { repository: { pullRequest: { reviewThreads: conn(threads, next) } } } });
const comment = (login: string, body: string, at: string, path = 'src/a.ts', line: number | null = 12, type = 'User') => ({ author: { __typename: type, login }, body, createdAt: at, path, line });

/** A GitHub API scripted per branch: each PR has its own head sha, whose checks answer as given. */
function scriptedGitHub(prs: Record<string, { number: number; runs: Route; statuses?: unknown[] }>): Route[] {
  const sha = (branch: string) => `sha-${branch.replace(/\W/g, '-')}`;
  return [
    tokenRoute(42),
    (url) => {
      if (url.pathname !== '/repos/acme/app/pulls') return undefined;
      const branch = url.searchParams.get('head')!.replace(/^acme:/, '');
      const pr = prs[branch];
      return { body: pr ? [openPr({ number: pr.number, html_url: `https://github.com/acme/app/pull/${pr.number}`, head: { ref: branch, sha: sha(branch) } })] : [] };
    },
    ...Object.entries(prs).flatMap(([branch, pr]): Route[] => [
      (url) =>
        url.pathname === `/repos/acme/app/pulls/${pr.number}`
          ? { body: openPr({ number: pr.number, html_url: `https://github.com/acme/app/pull/${pr.number}`, head: { ref: branch, sha: sha(branch) }, base: { ref: 'main', sha: 'base-sha' } }) }
          : undefined,
      (url, init, body) => (url.pathname === `/repos/acme/app/commits/${sha(branch)}/check-runs` ? pr.runs(url, init, body) : undefined),
      (url) => (url.pathname === `/repos/acme/app/commits/${sha(branch)}/status` ? { body: { statuses: pr.statuses ?? [] } } : undefined),
    ]),
    // The base branch's CI, at its tip, and any Actions job's log (ORC-459).
    (url) => (url.pathname === '/repos/acme/app/commits/base-sha/check-runs' ? { body: { check_runs: [{ id: 90, name: 'test', status: 'completed', conclusion: 'success' }] } } : undefined),
    (url) => (url.pathname === '/repos/acme/app/commits/base-sha/status' ? { body: { statuses: [] } } : undefined),
    (url) => (/^\/repos\/acme\/app\/actions\/jobs\/\d+\/logs$/.test(url.pathname) ? { raw: 'Error: boom' } : undefined),
    (url) =>
      url.pathname === '/graphql'
        ? { body: threadsAnswer([
          thread(false, [{ author: { __typename: 'User', login: 'alice' }, body: 'renommer', createdAt: '2026-10-10T10:00:00Z', path: 'src/a.ts', line: 3 }]),
          thread(true, [{ author: { __typename: 'User', login: 'bob' }, body: 'fait', createdAt: '2026-10-10T11:00:00Z', path: 'src/b.ts', line: null }]),
        ]) }
        : undefined,
  ];
}

const runs = (list: unknown[]): Route => () => ({ body: { total_count: list.length, check_runs: list } });

describeForgeContract('GitHubAppForge (scripted fetch)', () => ({
  forge: makeForge(
    scriptedGitHub({
      'factory/rel-1-x': {
        number: 7,
        runs: runs([{ id: 1, name: 'test', status: 'completed', conclusion: 'failure' }, { id: 2, name: 'lint', status: 'completed', conclusion: 'success' }]),
      },
      // A 200 without its list of check runs: read as no check, it would open the unchecked merge.
      'factory/rel-2-y': { number: 8, runs: () => ({ body: { total_count: 0 } }) },
      'factory/rel-3-z': { number: 9, runs: runs([]) },
      'factory/rel-4-w': { number: 10, runs: () => ({ status: 502, body: { message: 'Bad gateway' } }) },
      'factory/rel-5-v': {
        number: 11,
        runs: runs([{ id: 3, name: 'lint', status: 'completed', conclusion: 'success' }, { id: 4, name: 'deploy', status: 'completed', conclusion: 'mystery' }]),
        statuses: [{ context: 'docs', state: 'mystery' }],
      },
    }),
    { installationId: 42 },
  ).forge,
  github: 'acme/app',
  missingBranch: 'factory/rel-404',
  pr: { branch: 'factory/rel-1-x', number: 7 },
  unresolved: [{ author: 'alice', body: 'src/a.ts:3 — renommer', at: Date.parse('2026-10-10T10:00:00Z'), source: 'review' }],
  unreachable: new GitHubAppForge({
    appId: '123',
    privateKey: privatePem,
    installationId: 42,
    http: async () => {
      throw new TypeError('fetch failed');
    },
    now: () => NOW,
  }),
  unreadableChecks: 'factory/rel-2-y',
  noChecks: 'factory/rel-3-z',
  checksDown: 'factory/rel-4-w',
  unknownBucket: 'factory/rel-5-v',
  unknownChecks: ['deploy', 'docs'],
}));

describe('createAppJwt', () => {
  it('builds a signed RS256 JWT with the GitHub App claims', () => {
    const jwt = createAppJwt('123', privatePem, NOW);
    const [header, payload, signature] = jwt.split('.');
    expect(JSON.parse(Buffer.from(header!, 'base64url').toString())).toEqual({ alg: 'RS256', typ: 'JWT' });
    expect(JSON.parse(Buffer.from(payload!, 'base64url').toString())).toEqual({
      iat: Math.floor(NOW / 1000) - 60,
      exp: Math.floor(NOW / 1000) + 9 * 60,
      iss: '123',
    });
    expect(verify('RSA-SHA256', Buffer.from(`${header}.${payload}`), publicKey, Buffer.from(signature!, 'base64url'))).toBe(true);
  });
});

describe('parseGitHubRemote', () => {
  it.each([
    ['git@github.com:acme/app.git', { owner: 'acme', name: 'app' }],
    ['https://github.com/acme/app.git', { owner: 'acme', name: 'app' }],
    ['https://github.com/acme/app/', { owner: 'acme', name: 'app' }],
    ['ssh://git@github.com/acme/app.git', { owner: 'acme', name: 'app' }],
    ['github.com/acme/app', { owner: 'acme', name: 'app' }],
    ['git@gitlab.com:acme/app.git', undefined],
    ['https://github.com/acme', undefined],
  ])('%s', (remote, expected) => {
    expect(parseGitHubRemote(remote)).toEqual(expected);
  });
});

describe('GitHubAppForge installation tokens', () => {
  it('discovers the installation, requests a repo-scoped token and caches it for at most one hour', async () => {
    let now = NOW;
    const calls: Call[] = [];
    const { forge } = makeForge(
      [installationRoute(42), tokenRoute(42), pullsRoute([])],
      { now: () => now, calls },
    );

    await forge.findPr('acme/app', 'factory/REL-1');
    const tokenCall = calls.find((c) => c.url.endsWith('/access_tokens'))!;
    expect(tokenCall.method).toBe('POST');
    expect(tokenCall.body).toEqual({ repositories: ['app'] });
    const appJwt = tokenCall.headers.authorization!.replace(/^Bearer /, '');
    expect(JSON.parse(Buffer.from(appJwt.split('.')[1]!, 'base64url').toString())).toMatchObject({ iss: '123' });

    await forge.findPr('acme/app', 'factory/REL-1');
    expect(calls.filter((c) => c.url.endsWith('/access_tokens'))).toHaveLength(1);

    now = NOW + 30 * 60_000;
    await forge.findPr('acme/app', 'factory/REL-1');
    expect(calls.filter((c) => c.url.endsWith('/access_tokens'))).toHaveLength(1);

    // GitHub answered with a 2 h expiry: the forge caps it at 1 h, so the cache is already expired here.
    now = NOW + 61 * 60_000;
    await forge.findPr('acme/app', 'factory/REL-1');
    expect(calls.filter((c) => c.url.endsWith('/access_tokens'))).toHaveLength(2);
  });

  it('skips installation discovery when installationId is configured', async () => {
    const calls: Call[] = [];
    const { forge } = makeForge([tokenRoute('99'), pullsRoute([])], { calls, installationId: 99 });
    await forge.findPr('acme/app', 'factory/REL-1');
    expect(calls.some((c) => c.url.endsWith('/installation'))).toBe(false);
    expect(calls.find((c) => c.url.endsWith('/access_tokens'))!.body).toEqual({ repositories: ['app'] });
  });

  it('calls the repository its owner/name names, and none for a name that is not one (ORC-478)', async () => {
    const calls: Call[] = [];
    const forge = new GitHubAppForge({
      appId: '123',
      privateKey: privatePem,
      http: fakeHttp([installationRoute(), tokenRoute(42), pullsRoute([])], calls),
      now: () => NOW,
    });
    await forge.findPr('acme/app', 'factory/REL-1');
    expect(calls.some((c) => c.url.startsWith('https://api.github.com/repos/acme/app/pulls'))).toBe(true);
    const asked = calls.length;
    for (const github of ['/repo', 'acme', 'acme/app/x', '/app']) await expect(forge.findPr(github, 'factory/REL-1')).rejects.toThrow(/owner\/name/);
    expect(calls).toHaveLength(asked);
  });

  it('rejects an invalid private key without echoing it', () => {
    expect(() => new GitHubAppForge({ appId: '1', privateKey: 'not-a-pem', http: fakeHttp([]) })).toThrow(
      /invalid private key/,
    );
  });

  it('does not expose the private key when the forge is serialized', () => {
    const { forge } = makeForge([pullsRoute([])]);
    expect(JSON.stringify(forge)).not.toContain('PRIVATE KEY');
  });
});

describe('GitHubAppForge.findPr', () => {
  it.each([
    {
      name: 'passing checks',
      runs: [
        { name: 'test', status: 'completed', conclusion: 'success' },
        { name: 'lint', status: 'completed', conclusion: 'skipped' },
      ],
      statuses: [],
      checks: 'pass',
      failedChecks: [],
    },
    {
      name: 'failing checks and commit statuses',
      runs: [{ name: 'test', status: 'completed', conclusion: 'failure' }],
      statuses: [{ context: 'legacy-ci', state: 'failure' }],
      checks: 'fail',
      failedChecks: ['test', 'legacy-ci'],
    },
    {
      name: 'pending checks',
      runs: [{ name: 'test', status: 'in_progress', conclusion: null }],
      statuses: [],
      checks: 'pending',
      failedChecks: [],
    },
    { name: 'no checks', runs: [], statuses: [], checks: 'none', failedChecks: [] },
    {
      name: 'checks in a state it does not know, named (ORC-304)',
      runs: [
        { name: 'lint', status: 'completed', conclusion: 'success' },
        { name: 'deploy', status: 'completed', conclusion: null },
      ],
      statuses: [{ context: 'docs', state: 'mystery' }, { context: 'legacy-ci', state: 'pending' }],
      checks: 'pending',
      failedChecks: [],
      unknownChecks: ['deploy', 'docs'],
    },
    {
      name: "the factory's own checks alone: no CI (ORC-151)",
      runs: [
        { name: 'factory/verify', status: 'completed', conclusion: 'success' },
        { name: 'factory/anti-triche', status: 'completed', conclusion: 'success' },
      ],
      statuses: [],
      checks: 'none',
      failedChecks: [],
    },
  ])('maps $name', async ({ runs, statuses, checks, failedChecks, unknownChecks }) => {
    const { forge } = makeForge([
      installationRoute(),
      tokenRoute(42),
      pullsRoute([openPr()]),
      ...checksRoutes(runs, statuses),
    ]);
    expect(await forge.findPr('acme/app', 'factory/REL-1')).toEqual({
      number: 7,
      url: 'https://github.com/acme/app/pull/7',
      state: 'OPEN',
      branch: 'factory/REL-1',
      headSha: 'abc123',
      checks,
      failedChecks,
      unknownChecks,
    });
  });

  it('returns undefined without a PR', async () => {
    const { forge } = makeForge([installationRoute(), tokenRoute(42), pullsRoute([])]);
    expect(await forge.findPr('acme/app', 'factory/REL-1')).toBeUndefined();
  });

  it('reports merged PRs without fetching checks', async () => {
    const calls: Call[] = [];
    const { forge } = makeForge(
      [
        installationRoute(),
        tokenRoute(42),
        pullsRoute([openPr({ state: 'closed', merged_at: '2026-10-22T09:00:00Z', merge_commit_sha: 'm1' })]),
      ],
      { calls },
    );
    expect(await forge.findPr('acme/app', 'factory/REL-1')).toMatchObject({ state: 'MERGED', checks: 'none', mergeSha: 'm1', mergedAt: Date.parse('2026-10-22T09:00:00Z') });
    expect(calls.some((c) => c.url.includes('/check-runs'))).toBe(false);
  });

  const answeringRuns = (runsAnswer: { body?: unknown; raw?: string }, statusAnswer: { body?: unknown; raw?: string } = { body: { statuses: [] } }) =>
    makeForge([
      tokenRoute(42),
      pullsRoute([openPr()]),
      (url) => (url.pathname === '/repos/acme/app/commits/abc123/check-runs' ? runsAnswer : undefined),
      (url) => (url.pathname === '/repos/acme/app/commits/abc123/status' ? statusAnswer : undefined),
    ], { installationId: 42 }).forge;

  it.each([
    ['an answer that is not JSON', { raw: '<html>Bad gateway</html>' }, /check-runs: unreadable answer, not JSON: "<html>Bad gateway<\/html>"$/],
    ['an empty answer', { raw: '' }, /check-runs: unreadable answer, not a list of check runs: undefined$/],
    ['an answer without its list', { body: { total_count: 0 } }, /check-runs: unreadable answer, not a list of check runs: "\{\\"total_count\\":0\}"$/],
    ['a list that is not one', { body: { check_runs: { name: 'ci' } } }, /not a list of check runs/],
    ['an entry that is not an object', { body: { check_runs: [null] } }, /not a list of check runs/],
    ['an entry without a status', { body: { check_runs: [{ id: 1, name: 'ci', conclusion: 'success' }] } }, /not a list of check runs/],
  ])('rejects, saying it is unreadable, check runs answered as %s: never none, never a raw TypeError', async (_case, answer, message) => {
    const err = await answeringRuns(answer).findPr('acme/app', 'factory/REL-1').catch((e: unknown) => e);
    expect(err).toBeInstanceOf(Error);
    expect(err).not.toBeInstanceOf(TypeError);
    expect((err as Error).message).toMatch(message);
  });

  it.each([
    ['an answer without its list', { body: { state: 'pending' } }],
    ['an entry without a state', { body: { statuses: [{ context: 'legacy-ci' }] } }],
  ])('rejects, saying it is unreadable, commit statuses answered as %s', async (_case, answer) => {
    await expect(answeringRuns({ body: { check_runs: [] } }, answer).findPr('acme/app', 'factory/REL-1')).rejects.toThrow(
      /\/status: unreadable answer, not a list of commit statuses: /,
    );
  });

  it('cuts a long unreadable answer in its error', async () => {
    await expect(answeringRuns({ raw: `<html>${'x'.repeat(1000)}` }).findPr('acme/app', 'factory/REL-1')).rejects.toThrow(/: "<html>x{194}"…$/);
  });

  it('rejects, saying it is unreadable, a list of PRs that is not one: never read as no PR', async () => {
    const { forge } = makeForge([tokenRoute(42), pullsRoute({ message: 'ok' })], { installationId: 42 });
    await expect(forge.findPr('acme/app', 'factory/REL-1')).rejects.toThrow(/pulls: unreadable answer, not a list of pull requests: "\{\\"message\\":\\"ok\\"\}"$/);
  });

  it.each([
    ['an entry that is not an object', [null]],
    ['an entry without its head', [{ number: 7, state: 'open', html_url: 'https://github.com/acme/app/pull/7' }]],
    ['an entry without a number', [openPr({ number: undefined })]],
  ])('rejects, saying it is unreadable, a list of PRs with %s: never a raw TypeError', async (_case, body) => {
    const { forge } = makeForge([tokenRoute(42), pullsRoute(body)], { installationId: 42 });
    const err = await forge.findPr('acme/app', 'factory/REL-1').catch((e: unknown) => e);
    expect(err).not.toBeInstanceOf(TypeError);
    expect((err as Error).message).toMatch(/pulls: unreadable answer, not a list of pull requests: /);
  });

  it('reads every page of check runs and commit statuses: a failure past the first hundred is in the verdict', async () => {
    const green = (i: number) => ({ id: i, name: `job-${i}`, status: 'completed', conclusion: 'success' });
    const ok = (i: number) => ({ context: `ctx-${i}`, state: 'success' });
    const page = (url: URL) => Number(url.searchParams.get('page'));
    const { forge, calls } = makeForge([
      tokenRoute(42),
      pullsRoute([openPr()]),
      (url) =>
        url.pathname === '/repos/acme/app/commits/abc123/check-runs'
          ? { body: { total_count: 101, check_runs: page(url) === 1 ? Array.from({ length: 100 }, (_, i) => green(i)) : [{ id: 100, name: 'late', status: 'completed', conclusion: 'failure' }] } }
          : undefined,
      (url) =>
        url.pathname === '/repos/acme/app/commits/abc123/status'
          ? { body: { total_count: 101, statuses: page(url) === 1 ? Array.from({ length: 100 }, (_, i) => ok(i)) : [{ context: 'late-ci', state: 'error' }] } }
          : undefined,
    ], { installationId: 42 });
    expect(await forge.findPr('acme/app', 'factory/REL-1')).toMatchObject({ checks: 'fail', failedChecks: ['late', 'late-ci'] });
    for (const endpoint of ['check-runs', 'status']) {
      expect(calls.filter((c) => new URL(c.url).pathname.endsWith(`/${endpoint}`)).map((c) => new URL(c.url).searchParams.get('per_page') + ':' + page(new URL(c.url)))).toEqual(['100:1', '100:2']);
    }
  });

  it("leaves out the runs of the factory's App, whatever their name, and only those (ORC-353)", async () => {
    const { forge } = makeForge([
      tokenRoute(42),
      pullsRoute([openPr()]),
      (url) =>
        url.pathname === '/repos/acme/app/commits/abc123/check-runs'
          ? {
              body: {
                check_runs: [
                  { id: 1, name: 'verify', status: 'completed', conclusion: 'failure', app: { id: 123 } },
                  { id: 2, name: 'factory/lint', status: 'completed', conclusion: 'failure', app: { id: 15368 } },
                  { id: 3, name: 'test', status: 'completed', conclusion: 'success', app: { id: 15368 } },
                ],
              },
            }
          : undefined,
      (url) => (url.pathname === '/repos/acme/app/commits/abc123/status' ? { body: { statuses: [] } } : undefined),
    ], { installationId: 42 });
    expect(await forge.findPr('acme/app', 'factory/REL-1')).toMatchObject({ checks: 'fail', failedChecks: ['factory/lint'] });
  });

  it('rejects, past ten pages, check runs a server answers the same whatever the page: never loops', async () => {
    const full = Array.from({ length: 100 }, (_, i) => ({ id: i, name: `job-${i}`, status: 'completed', conclusion: 'success' }));
    const { forge, calls } = makeForge([
      tokenRoute(42),
      pullsRoute([openPr()]),
      (url) => (url.pathname === '/repos/acme/app/commits/abc123/check-runs' ? { body: { total_count: 100, check_runs: full } } : undefined),
      (url) => (url.pathname === '/repos/acme/app/commits/abc123/status' ? { body: { statuses: [] } } : undefined),
    ], { installationId: 42 });
    await expect(forge.findPr('acme/app', 'factory/REL-1')).rejects.toThrow(/check-runs: more than 1000 entries, never read as complete$/);
    expect(calls.filter((c) => c.url.includes('/check-runs'))).toHaveLength(11);
  });

  it('reads a list of exactly ten full pages as complete, once the eleventh comes back empty', async () => {
    const full = Array.from({ length: 100 }, (_, i) => ({ id: i, name: `job-${i}`, status: 'completed', conclusion: 'success' }));
    const { forge, calls } = makeForge([
      tokenRoute(42),
      pullsRoute([openPr()]),
      (url) =>
        url.pathname === '/repos/acme/app/commits/abc123/check-runs'
          ? { body: { total_count: 1000, check_runs: Number(url.searchParams.get('page')) <= 10 ? full : [] } }
          : undefined,
      (url) => (url.pathname === '/repos/acme/app/commits/abc123/status' ? { body: { statuses: [] } } : undefined),
    ], { installationId: 42 });
    expect(await forge.findPr('acme/app', 'factory/REL-1')).toMatchObject({ checks: 'pass' });
    expect(calls.filter((c) => c.url.includes('/check-runs'))).toHaveLength(11);
  });

  it('reports closed PRs', async () => {
    const { forge } = makeForge([installationRoute(), tokenRoute(42), pullsRoute([openPr({ state: 'closed' })])]);
    expect(await forge.findPr('acme/app', 'factory/REL-1')).toMatchObject({ state: 'CLOSED', checks: 'none' });
  });
});

describe('GitHubAppForge.unresolvedReviewComments', () => {
  it('maps unresolved threads to feedback', async () => {
    const calls: Call[] = [];
    const { forge } = makeForge(
      [
        installationRoute(),
        tokenRoute(42),
        (url) =>
          url.pathname === '/graphql'
            ? {
                body: threadsAnswer([
                  thread(false, [comment('lilian', 'Renomme ça', '2026-10-10T10:00:00Z')]),
                  thread(true, [{ author: { __typename: 'User', login: 'x' }, body: 'ok', createdAt: '2026-10-10T10:00:00Z', path: 'b', line: 1 }]),
                  thread(false, []),
                ]),
              }
            : undefined,
      ],
      { calls },
    );
    expect(await forge.unresolvedReviewComments('acme/app', 7)).toEqual([
      { author: 'lilian', body: 'src/a.ts:12 — Renomme ça', at: Date.parse('2026-10-10T10:00:00Z'), source: 'review' },
    ]);
    const gql = calls.find((c) => c.url.endsWith('/graphql'))!;
    expect(gql.method).toBe('POST');
    expect(gql.body).toMatchObject({ variables: { owner: 'acme', name: 'app', number: 7 } });
    expect(JSON.stringify(gql.body)).toContain('reviewThreads');
  });

  it.each([['not JSON', '<html>oops</html>'], ['empty', '']])('rejects, saying it is unreadable, a GraphQL answer %s', async (_case, raw) => {
    const { forge } = makeForge([tokenRoute(42), (url) => (url.pathname === '/graphql' ? { raw } : undefined)], { installationId: 42 });
    await expect(forge.unresolvedReviewComments('acme/app', 7)).rejects.toThrow(/graphql: unreadable answer/);
  });

  it.each([
    ['errors that are no list', { errors: 'boom' }],
    ['an error that is null', { errors: [null] }],
    ['threads that are no list', { data: { repository: { pullRequest: { reviewThreads: { nodes: {} } } } } }],
    ['a thread without its comments', { data: { repository: { pullRequest: { reviewThreads: { nodes: [{ isResolved: false }] } } } } }],
    // Read as the last page, a PR's 101st thread would never reach the agent (ORC-347).
    ['threads without their pageInfo', { data: { repository: { pullRequest: { reviewThreads: { nodes: [] } } } } }],
    ['a thread whose comments have no pageInfo', { data: { repository: { pullRequest: { reviewThreads: conn([{ id: 't', isResolved: false, comments: { nodes: [] } }]) } } } }],
  ])('rejects, saying it is unreadable, never a raw TypeError, review threads answered with %s', async (_case, answer) => {
    const { forge } = makeForge([tokenRoute(42), (url) => (url.pathname === '/graphql' ? { body: answer } : undefined)], { installationId: 42 });
    const err = await forge.unresolvedReviewComments('acme/app', 7).catch((e: unknown) => e);
    expect(err).not.toBeInstanceOf(TypeError);
    expect((err as Error)?.message).toMatch(/POST \/graphql: unreadable answer, not a GraphQL answer with review threads: /);
  });

  it("reads every thread and every comment of an unresolved thread: a reviewer's reply reaches the agent (ORC-347)", async () => {
    const calls: Call[] = [];
    const graphql: Route = (url, _init, body) => {
      if (url.pathname !== '/graphql') return undefined;
      const { query, variables } = body as { query: string; variables: Record<string, unknown> };
      if (query.includes('reviewThreads')) {
        return {
          body:
            variables['after'] === null
              ? threadsAnswer(
                  [
                    thread(false, [comment('alice', 'gère null', '2026-10-10T10:00:00Z')], 'comments-1', 'T1'),
                    // Resolved: its other comments are never read.
                    thread(true, [comment('bob', 'ok', '2026-10-10T10:30:00Z')], 'comments-r', 'T-resolved'),
                  ],
                  'threads-1',
                )
              : threadsAnswer([thread(false, [comment('carol', 'renomme', '2026-10-10T12:00:00Z', 'src/b.ts', null)], null, 'T2')]),
        };
      }
      return { body: { data: { node: { comments: conn([comment('alice', 'toujours faux, gère aussi null', '2026-10-10T11:00:00Z')]) } } } };
    };
    const { forge } = makeForge([installationRoute(), tokenRoute(42), graphql], { calls });
    expect(await forge.unresolvedReviewComments('acme/app', 7)).toEqual([
      { author: 'alice', body: 'src/a.ts:12 — gère null', at: Date.parse('2026-10-10T10:00:00Z'), source: 'review' },
      { author: 'alice', body: 'src/a.ts:12 — toujours faux, gère aussi null', at: Date.parse('2026-10-10T11:00:00Z'), source: 'review' },
      { author: 'carol', body: 'src/b.ts — renomme', at: Date.parse('2026-10-10T12:00:00Z'), source: 'review' },
    ]);
    const asked = calls.filter((c) => c.url.endsWith('/graphql')).map((c) => (c.body as { variables: unknown }).variables);
    expect(asked).toEqual([
      { owner: 'acme', name: 'app', number: 7, after: null },
      { owner: 'acme', name: 'app', number: 7, after: 'threads-1' },
      { id: 'T1', after: 'comments-1' },
    ]);
  });

  it("drops a bot's reply and keeps the human one of the same thread, the query asking for the author's type (ORC-366)", async () => {
    const calls: Call[] = [];
    const comments = [comment('alice', 'gère null', '2026-10-10T10:00:00Z'), comment('ci', 'CI failed', '2026-10-10T10:05:00Z', 'src/a.ts', 12, 'Bot'), comment('bob', 'oui', '2026-10-10T10:10:00Z')];
    const { forge } = makeForge([installationRoute(), tokenRoute(42), (url) => (url.pathname === '/graphql' ? { body: threadsAnswer([thread(false, comments)]) } : undefined)], { calls });
    expect((await forge.unresolvedReviewComments('acme/app', 7)).map((i) => i.author)).toEqual(['alice', 'bob']);
    expect(JSON.stringify(calls.find((c) => c.url.endsWith('/graphql'))!.body)).toContain('author { __typename login }');
  });

  it("never reads a thread's comments as complete when the thread is gone or answered unreadable (ORC-347)", async () => {
    const graphql =
      (node: unknown): Route =>
      (url, _init, body) => {
        if (url.pathname !== '/graphql') return undefined;
        const more = threadsAnswer([thread(false, [comment('alice', 'a', '2026-10-10T10:00:00Z')], 'more', 'T1')]);
        return { body: (body as { query: string }).query.includes('reviewThreads') ? more : { data: { node } } };
      };
    const read = (node: unknown) => makeForge([tokenRoute(42), graphql(node)], { installationId: 42 }).forge.unresolvedReviewComments('acme/app', 7);
    await expect(read(null)).rejects.toThrow(/review thread T1 not found/);
    await expect(read({ comments: { nodes: [] } })).rejects.toThrow(/unreadable answer, not a GraphQL answer with a review thread's comments/);
  });

  it('surfaces GraphQL errors without leaking the installation token', async () => {
    const { forge } = makeForge([
      installationRoute(),
      tokenRoute(42),
      (url) => (url.pathname === '/graphql' ? { body: { errors: [{ message: 'Resource not accessible' }] } } : undefined),
    ]);
    await expect(forge.unresolvedReviewComments('acme/app', 7)).rejects.toThrow(/Resource not accessible/);
  });
});

describe('GitHubAppForge secrets', () => {
  it('never logs the installation token', async () => {
    const logs: string[] = [];
    const { forge } = makeForge([installationRoute(), tokenRoute(42, 'ghs_very_secret'), pullsRoute([])], {
      log: (m) => logs.push(m),
    });
    await forge.findPr('acme/app', 'factory/REL-1');
    expect(logs.length).toBeGreaterThan(0);
    expect(logs.join('\n')).not.toContain('ghs_very_secret');
  });

  it('never puts the installation token in API errors', async () => {
    const { forge } = makeForge([
      installationRoute(),
      tokenRoute(42, 'ghs_very_secret'),
      (url) => (url.pathname === '/repos/acme/app/pulls' ? { status: 500, body: { message: 'boom' } } : undefined),
    ]);
    const error = await forge.findPr('acme/app', 'factory/REL-1').catch((e: Error) => e);
    expect(error).toBeInstanceOf(Error);
    expect((error as Error).message).toContain('boom');
    expect((error as Error).message).not.toContain('ghs_very_secret');
  });

  it('never puts the installation token in the error of a cut token answer', async () => {
    const cut: Route = (url) =>
      url.pathname === '/app/installations/42/access_tokens' ? { status: 201, raw: '{"token":"ghs_very_secret","expires_at":"2026-' } : undefined;
    const error = await makeForge([installationRoute(), cut]).forge.findPr('acme/app', 'factory/REL-1').catch((e: Error) => e);
    expect((error as Error).message).toMatch(/access_tokens: unreadable answer, not JSON$/);
    expect((error as Error).message).not.toContain('ghs_very_secret');
  });

  it('rejects a token answer without its token, saying it is unreadable, with no part of the answer in the error', async () => {
    const odd: Route = (url) => (url.pathname === '/app/installations/42/access_tokens' ? { status: 201, body: { tokn: 'ghs_very_secret' } } : undefined);
    const error = await makeForge([installationRoute(), odd]).forge.findPr('acme/app', 'factory/REL-1').catch((e: Error) => e);
    expect((error as Error).message).toMatch(/access_tokens: unreadable answer, not an installation token$/);
    expect((error as Error).message).not.toContain('ghs_very_secret');
  });

  it('rejects an installation answer without its id, saying it is unreadable', async () => {
    const odd: Route = (url) => (url.pathname === '/repos/acme/app/installation' ? { body: { id: '42' } } : undefined);
    await expect(makeForge([odd]).forge.findPr('acme/app', 'factory/REL-1')).rejects.toThrow(/installation: unreadable answer, not an installation: /);
  });
});

describe('GitHubAppForge.mergePr (ORC-148)', () => {
  const pullRoute = (pr: Record<string, unknown>): Route => (url, init) => (url.pathname === '/repos/acme/app/pulls/7' && init.method === 'GET' ? { body: pr } : undefined);
  const repoRoute = (allowed: Record<string, boolean> = {}): Route => (url, init) =>
    url.pathname === '/repos/acme/app' && init.method === 'GET' ? { body: { allow_merge_commit: true, allow_squash_merge: true, allow_rebase_merge: true, ...allowed } } : undefined;
  const mergeRoute = (status: number, body: unknown): Route => (url, init) => (url.pathname === '/repos/acme/app/pulls/7/merge' && init.method === 'PUT' ? { status, body } : undefined);

  it('merges with the expected head sha, so GitHub refuses a head that moved', async () => {
    const { forge, calls } = makeForge([tokenRoute(42), pullRoute(openPr()), repoRoute(), mergeRoute(200, { merged: true, sha: 'm1' })], { installationId: 42 });
    expect(await forge.mergePr('acme/app', 7, 'abc123')).toEqual({ merged: true, deduplicated: false });
    expect(calls.find((c) => c.method === 'PUT')!.body).toEqual({ sha: 'abc123', merge_method: 'merge' });
  });

  it('merges with a method the repository allows: squash when merge commits are off', async () => {
    const { forge, calls } = makeForge([tokenRoute(42), pullRoute(openPr()), repoRoute({ allow_merge_commit: false }), mergeRoute(200, { merged: true })], { installationId: 42 });
    await forge.mergePr('acme/app', 7, 'abc123');
    expect(calls.find((c) => c.method === 'PUT')!.body).toEqual({ sha: 'abc123', merge_method: 'squash' });
  });

  it('answers a head moved since the review as a refusal, not an error', async () => {
    const { forge } = makeForge([tokenRoute(42), pullRoute(openPr({ head: { ref: 'factory/REL-1', sha: 'new999' } })), repoRoute(), mergeRoute(409, { message: 'Head branch was modified.' })], { installationId: 42 });
    expect(await forge.mergePr('acme/app', 7, 'abc123')).toEqual({ merged: false, reason: 'head_moved' });
  });

  it('answers a PR GitHub will not merge (conflict, required checks) as a refusal with its message', async () => {
    const { forge } = makeForge([tokenRoute(42), pullRoute(openPr()), repoRoute(), mergeRoute(405, { message: 'Pull Request is not mergeable' })], { installationId: 42 });
    expect(await forge.mergePr('acme/app', 7, 'abc123')).toEqual({ merged: false, reason: 'not_mergeable', message: 'Pull Request is not mergeable' });
  });

  it('a replay finds the PR already merged on that head and writes nothing', async () => {
    const { forge, calls } = makeForge([tokenRoute(42), pullRoute(openPr({ state: 'closed', merged_at: '2026-10-30T10:00:00Z' }))], { installationId: 42 });
    expect(await forge.mergePr('acme/app', 7, 'abc123')).toEqual({ merged: true, deduplicated: true });
    expect(calls.some((c) => c.method === 'PUT')).toBe(false);
  });

  // A head with no check (ORC-148): merged only in a repository with no CI, its base commit unchecked too.
  const baseChecks = (runs: unknown[]): Route[] => [
    (url) => (url.pathname === '/repos/acme/app/commits/base999/check-runs' ? { body: { check_runs: runs } } : undefined),
    (url) => (url.pathname === '/repos/acme/app/commits/base999/status' ? { body: { statuses: [] } } : undefined),
  ];
  const withBase = openPr({ base: { ref: 'main', sha: 'base999' } });
  const headChecks = (runs: unknown[]): Route[] => [
    (url) => (url.pathname === '/repos/acme/app/commits/abc123/check-runs' ? { body: { check_runs: runs } } : undefined),
    (url) => (url.pathname === '/repos/acme/app/commits/abc123/status' ? { body: { statuses: [] } } : undefined),
  ];
  const workflows = (list: { state: string; path?: string }[]): Route => (url) => (url.pathname === '/repos/acme/app/actions/workflows' ? { body: { total_count: list.length, workflows: list } } : undefined);
  const noCi = (): Route[] => [...headChecks([]), workflows([]), ...baseChecks([])];

  it('merges an unchecked head when the base has no check either: a repository with no CI', async () => {
    const { forge, calls } = makeForge([tokenRoute(42), pullRoute(withBase), repoRoute(), ...noCi(), mergeRoute(200, { merged: true })], { installationId: 42 });
    expect(await forge.mergePr('acme/app', 7, 'abc123', { unchecked: true })).toEqual({ merged: true, deduplicated: false });
    expect(calls.some((c) => c.method === 'PUT')).toBe(true);
  });

  it('refuses an unchecked head when the base has checks: its CI has not run on it yet', async () => {
    const { forge, calls } = makeForge([tokenRoute(42), pullRoute(withBase), repoRoute(), ...headChecks([]), workflows([]), ...baseChecks([{ id: 1, name: 'test', status: 'completed', conclusion: 'success' }])], { installationId: 42 });
    expect(await forge.mergePr('acme/app', 7, 'abc123', { unchecked: true })).toEqual({ merged: false, reason: 'checks_missing' });
    expect(calls.some((c) => c.method === 'PUT')).toBe(false);
  });

  it('refuses an unchecked head in a repository with an active Actions workflow: a CI on pull_request leaves main unchecked', async () => {
    const { forge, calls } = makeForge([tokenRoute(42), pullRoute(withBase), repoRoute(), ...headChecks([]), workflows([{ state: 'active', path: '.github/workflows/ci.yml' }]), ...baseChecks([])], { installationId: 42 });
    expect(await forge.mergePr('acme/app', 7, 'abc123', { unchecked: true })).toEqual({ merged: false, reason: 'checks_missing' });
    expect(calls.some((c) => c.method === 'PUT')).toBe(false);
  });

  it('refuses an unchecked head whose checks appeared since the factory read it', async () => {
    const { forge, calls } = makeForge([tokenRoute(42), pullRoute(withBase), repoRoute(), ...headChecks([{ id: 2, name: 'test', status: 'in_progress', conclusion: null }]), workflows([]), ...baseChecks([])], { installationId: 42 });
    expect(await forge.mergePr('acme/app', 7, 'abc123', { unchecked: true })).toEqual({ merged: false, reason: 'checks_missing' });
    expect(calls.some((c) => c.method === 'PUT')).toBe(false);
  });

  it('an unchecked head read as moved is a head moved, answered without a merge: never an unchecked merge on a stale read', async () => {
    // GitHub's read may lag (or the head came back to abc123): a PUT with abc123 would merge it unchecked.
    const moved = openPr({ head: { ref: 'factory/REL-1', sha: 'new999' }, base: { ref: 'main', sha: 'base999' } });
    const { forge, calls } = makeForge([tokenRoute(42), pullRoute(moved), repoRoute(), mergeRoute(200, { merged: true })], { installationId: 42 });
    expect(await forge.mergePr('acme/app', 7, 'abc123', { unchecked: true })).toEqual({ merged: false, reason: 'head_moved' });
    expect(calls.some((c) => c.method === 'PUT')).toBe(false);
  });

  it('GitHub\'s own dynamic workflows (Pages, Dependabot) are no CI', async () => {
    const dynamic = [{ state: 'active', path: 'dynamic/pages/pages-build-deployment' }, { state: 'active', path: 'dynamic/dependabot/dependabot-updates' }];
    const { forge } = makeForge([tokenRoute(42), pullRoute(withBase), repoRoute(), ...headChecks([]), workflows(dynamic), ...baseChecks([]), mergeRoute(200, { merged: true })], { installationId: 42 });
    expect(await forge.mergePr('acme/app', 7, 'abc123', { unchecked: true })).toEqual({ merged: true, deduplicated: false });
  });

  it('workflows unreadable (Actions permission missing, 403): an answer, taken as a CI, not an error', async () => {
    const denied: Route = (url) => (url.pathname === '/repos/acme/app/actions/workflows' ? { status: 403, body: { message: 'Resource not accessible by integration' } } : undefined);
    const { forge } = makeForge([tokenRoute(42), pullRoute(withBase), repoRoute(), ...headChecks([]), denied, ...baseChecks([])], { installationId: 42 });
    expect(await forge.mergePr('acme/app', 7, 'abc123', { unchecked: true })).toEqual({ merged: false, reason: 'checks_missing' });
  });

  it.each([
    ['a retry-after header', { 'retry-after': '60' }, 'Forbidden'],
    ['no request left (x-ratelimit-remaining: 0)', { 'x-ratelimit-remaining': '0' }, 'Forbidden'],
    ['a rate limit message, without its headers', {}, 'API rate limit exceeded for installation ID 42.'],
  ])('a 403 on the workflows with %s is a rate limit, not a CI: it rejects, never merges, so the effect is replayed', async (_case, headers, message) => {
    const limited: Route = (url) => (url.pathname === '/repos/acme/app/actions/workflows' ? { status: 403, headers, body: { message } } : undefined);
    const { forge, calls } = makeForge([tokenRoute(42), pullRoute(withBase), repoRoute(), ...headChecks([]), limited, ...baseChecks([]), mergeRoute(200, { merged: true })], { installationId: 42 });
    await expect(forge.mergePr('acme/app', 7, 'abc123', { unchecked: true })).rejects.toMatchObject({ status: 403, rateLimited: true });
    expect(calls.some((c) => c.method === 'PUT')).toBe(false);
  });

  it('a 404 on the workflows (Actions not visible to the app) is still taken as a CI', async () => {
    const hidden: Route = (url) => (url.pathname === '/repos/acme/app/actions/workflows' ? { status: 404, body: { message: 'Not Found' } } : undefined);
    const { forge } = makeForge([tokenRoute(42), pullRoute(withBase), repoRoute(), ...headChecks([]), hidden, ...baseChecks([])], { installationId: 42 });
    expect(await forge.mergePr('acme/app', 7, 'abc123', { unchecked: true })).toEqual({ merged: false, reason: 'checks_missing' });
  });

  it('rejects, never merges, when GitHub answers the checks of the head and the base without their list: an unread CI is no proof of none', async () => {
    const unlisted: Route[] = ['abc123', 'base999'].flatMap((sha): Route[] => [
      (url) => (url.pathname === `/repos/acme/app/commits/${sha}/check-runs` ? { body: { total_count: 3 } } : undefined),
      (url) => (url.pathname === `/repos/acme/app/commits/${sha}/status` ? { body: { state: 'success' } } : undefined),
    ]);
    const { forge, calls } = makeForge([tokenRoute(42), pullRoute(withBase), repoRoute(), workflows([]), ...unlisted, mergeRoute(200, { merged: true })], { installationId: 42 });
    await expect(forge.mergePr('acme/app', 7, 'abc123', { unchecked: true })).rejects.toThrow(/unreadable answer/);
    expect(calls.some((c) => c.method === 'PUT')).toBe(false);
  });

  it.each([
    ['without its list', { body: { total_count: 1 } }],
    ['with an entry without a state', { body: { total_count: 1, workflows: [{ path: '.github/workflows/ci.yml' }] } }],
  ])('rejects, never merges, when GitHub answers the workflows %s: no proof of a repository without CI', async (_case, answer) => {
    const unlisted: Route = (url) => (url.pathname === '/repos/acme/app/actions/workflows' ? answer : undefined);
    const { forge, calls } = makeForge([tokenRoute(42), pullRoute(withBase), repoRoute(), ...headChecks([]), unlisted, ...baseChecks([]), mergeRoute(200, { merged: true })], { installationId: 42 });
    await expect(forge.mergePr('acme/app', 7, 'abc123', { unchecked: true })).rejects.toThrow(/actions\/workflows: unreadable answer, not a list of workflows: /);
    expect(calls.some((c) => c.method === 'PUT')).toBe(false);
  });

  it('reads every page of workflows: an active one past the first hundred is a CI', async () => {
    const paged: Route = (url) =>
      url.pathname === '/repos/acme/app/actions/workflows'
        ? { body: { total_count: 101, workflows: url.searchParams.get('page') === '2' ? [{ state: 'active', path: '.github/workflows/ci.yml' }] : Array.from({ length: 100 }, (_, i) => ({ state: 'disabled_manually', path: `.github/workflows/w${i}.yml` })) } }
        : undefined;
    const { forge, calls } = makeForge([tokenRoute(42), pullRoute(withBase), repoRoute(), ...headChecks([]), paged, ...baseChecks([]), mergeRoute(200, { merged: true })], { installationId: 42 });
    expect(await forge.mergePr('acme/app', 7, 'abc123', { unchecked: true })).toEqual({ merged: false, reason: 'checks_missing' });
    expect(calls.some((c) => c.method === 'PUT')).toBe(false);
  });

  it.each([
    ['a PR without its head', [pullRoute({ number: 7, state: 'open', merged_at: null }), repoRoute()], /pulls\/7: unreadable answer, not a pull request: /],
    ['a PR whose base has no sha', [pullRoute(openPr({ base: { ref: 'main' } })), repoRoute()], /pulls\/7: unreadable answer, not a pull request: /],
    ['repository settings that are not an object', [pullRoute(openPr()), (url: URL, init: HttpRequest) => (url.pathname === '/repos/acme/app' && init.method === 'GET' ? { raw: '' } : undefined)], /GET \/repos\/acme\/app: unreadable answer, not repository settings: undefined$/],
  ])('rejects, saying it is unreadable, never merges, on %s: never a raw TypeError', async (_case, routes, message) => {
    const { forge, calls } = makeForge([tokenRoute(42), ...(routes as Route[]), mergeRoute(200, { merged: true })], { installationId: 42 });
    const err = await forge.mergePr('acme/app', 7, 'abc123', { unchecked: true }).catch((e: unknown) => e);
    expect(err).not.toBeInstanceOf(TypeError);
    expect((err as Error).message).toMatch(message);
    expect(calls.some((c) => c.method === 'PUT')).toBe(false);
  });

  it('throws on another error, so the effect is retried', async () => {
    const { forge } = makeForge([tokenRoute(42), pullRoute(openPr()), repoRoute(), mergeRoute(502, { message: 'Bad gateway' })], { installationId: 42 });
    await expect(forge.mergePr('acme/app', 7, 'abc123')).rejects.toMatchObject({ status: 502 });
  });
});

describe('GitHubAppForge.replacePrBlock (ORC-550)', () => {
  const marks = ['<!-- a -->', '<!-- /a -->'] as const;
  const forgeOn = (body: string | null) =>
    makeForge([installationRoute(42), tokenRoute(42), (url) => (url.pathname === '/repos/acme/app/pulls/7' ? { body: openPr({ body }) } : undefined)]);
  const writes = (calls: { url: string; body?: unknown }[]) => calls.filter((c) => c.url.endsWith('/pulls/7') && c.body !== undefined).map((c) => c.body);

  it('rewrites the block between its marks, the rest of the description as it was', async () => {
    const { forge, calls } = forgeOn('note\n<!-- a -->old<!-- /a -->\nrest');
    await forge.replacePrBlock('acme/app', 7, marks, '<!-- a -->new<!-- /a -->');
    expect(writes(calls)).toEqual([{ body: 'note\n<!-- a -->new<!-- /a -->\nrest' }]);
  });

  it.each([['holds no such block', 'a human rewrote it'], ['holds it already', '<!-- a -->new<!-- /a -->'], ['is empty', null]])('writes nothing on a description that %s', async (_case, body) => {
    const { forge, calls } = forgeOn(body);
    await forge.replacePrBlock('acme/app', 7, marks, '<!-- a -->new<!-- /a -->');
    expect(writes(calls)).toEqual([]);
  });
});

describe('GitHubAppForge writes, idempotent (ORC-162)', () => {
  const req = { branch: 'factory/REL-1', base: 'main', title: 'REL-1 : export', body: 'Ferme REL-1' };
  const writes = (calls: Call[]) => calls.filter((c) => c.method !== 'GET' && !c.url.endsWith('/access_tokens'));

  it('returns the open PR of the branch without creating one, and asks for open PRs only', async () => {
    const { forge, calls } = makeForge([tokenRoute(42), pullsRoute([openPr()])], { installationId: 42 });
    expect(await forge.ensurePr('acme/app', req)).toEqual({ number: 7, url: 'https://github.com/acme/app/pull/7', deduplicated: true });
    const list = new URL(calls.find((c) => c.url.includes('/pulls'))!.url);
    expect(Object.fromEntries(list.searchParams)).toEqual({ head: 'acme:factory/REL-1', state: 'open', per_page: '1' });
    expect(writes(calls)).toEqual([]);
  });

  it('creates the PR when the branch has no open one', async () => {
    const { forge, calls } = makeForge(
      [
        tokenRoute(42),
        (url, init) => (url.pathname === '/repos/acme/app/pulls' && init.method === 'POST' ? { status: 201, body: openPr({ number: 8, html_url: 'u8' }) } : undefined),
        pullsRoute([]),
      ],
      { installationId: 42 },
    );
    expect(await forge.ensurePr('acme/app', req)).toEqual({ number: 8, url: 'u8', deduplicated: false });
    expect(writes(calls).map((c) => c.body)).toEqual([{ title: req.title, head: req.branch, base: 'main', body: req.body }]);
  });

  it('opens a draft when asked (ORC-125)', async () => {
    const { forge, calls } = makeForge(
      [
        tokenRoute(42),
        (url, init) => (url.pathname === '/repos/acme/app/pulls' && init.method === 'POST' ? { status: 201, body: openPr({ number: 8, html_url: 'u8' }) } : undefined),
        pullsRoute([]),
      ],
      { installationId: 42 },
    );
    await forge.ensurePr('acme/app', { ...req, draft: true });
    expect(writes(calls).map((c) => c.body)).toEqual([{ title: req.title, head: req.branch, base: 'main', body: req.body, draft: true }]);
  });

  it('opens a plain PR where the repository has no drafts: its plan decides, and a human then reviews it all the same', async () => {
    const posted: unknown[] = [];
    const { forge } = makeForge(
      [
        tokenRoute(42),
        (url, init, body) => {
          if (url.pathname !== '/repos/acme/app/pulls' || init.method !== 'POST') return undefined;
          posted.push(body);
          return (body as { draft?: boolean }).draft
            ? { status: 422, body: { message: 'Validation Failed', errors: [{ message: 'Draft pull requests are not supported in this repository.' }] } }
            : { status: 201, body: openPr({ number: 8, html_url: 'u8' }) };
        },
        pullsRoute([]),
      ],
      { installationId: 42 },
    );
    expect(await forge.ensurePr('acme/app', { ...req, draft: true })).toEqual({ number: 8, url: 'u8', deduplicated: false });
    expect(posted).toHaveLength(2);
  });

  it('says what GitHub said under its "Validation Failed": the reason is in its errors', async () => {
    const { forge } = makeForge(
      [
        tokenRoute(42),
        (url, init) => (url.pathname === '/repos/acme/app/pulls' && init.method === 'POST' ? { status: 422, body: { message: 'Validation Failed', errors: [{ message: 'No commits between main and factory/REL-1' }] } } : undefined),
        pullsRoute([]),
      ],
      { installationId: 42 },
    );
    await expect(forge.ensurePr('acme/app', req)).rejects.toBeInstanceOf(NoCommitsBetween);
    await expect(forge.ensurePr('acme/app', req)).rejects.toThrow('No commits between main and factory/REL-1');
  });

  describe('setExclusiveLabel (ORC-198)', () => {
    const GROUP = ['revue: requise', 'revue: échantillon', 'revue: auto'];
    const LABELS = '/repos/acme/app/issues/7/labels';
    const labels = (names: string[]): Route => (url, init) => (url.pathname === LABELS && init.method === 'GET' ? { body: names.map((name) => ({ name })) } : undefined);
    const writes: Route = (url, init) => (url.pathname.startsWith(LABELS) && init.method !== 'GET' ? { body: [] } : undefined);
    const written = (calls: { method: string; url: string; body?: unknown }[]) => calls.filter((c) => c.url.includes('/issues/7/labels') && c.method !== 'GET').map((c) => [c.method, decodeURIComponent(new URL(c.url).pathname), c.body]);

    it("takes the group's other label off and adds the one asked, leaving the PR's other labels alone", async () => {
      const { forge, calls } = makeForge([tokenRoute(42), labels(['bug', 'revue: auto']), writes], { installationId: 42 });
      await forge.setExclusiveLabel('acme/app', 7, 'revue: requise', GROUP);
      // Added before the other is taken off: a failure between the two never leaves the PR without one.
      expect(written(calls)).toEqual([
        ['POST', LABELS, { labels: ['revue: requise'] }],
        ['DELETE', `${LABELS}/revue: auto`, undefined],
      ]);
    });

    it('writes nothing when the label is already the only one of the group: a replay leaves one visible effect', async () => {
      const { forge, calls } = makeForge([tokenRoute(42), labels(['revue: requise', 'bug']), writes], { installationId: 42 });
      await forge.setExclusiveLabel('acme/app', 7, 'revue: requise', GROUP);
      expect(written(calls)).toEqual([]);
    });

    it('a label already gone when it is taken off is no failure (a human or a replay took it off first)', async () => {
      const gone: Route = (url, init) => (init.method === 'DELETE' && url.pathname.startsWith(LABELS) ? { status: 404, body: { message: 'Label does not exist' } } : undefined);
      const { forge } = makeForge([tokenRoute(42), labels(['revue: auto', 'revue: requise']), gone, writes], { installationId: 42 });
      await expect(forge.setExclusiveLabel('acme/app', 7, 'revue: requise', GROUP)).resolves.toBeUndefined();
    });

    it('rejects, saying it is unreadable, a list of labels that is no list', async () => {
      const { forge, calls } = makeForge([tokenRoute(42), (url, init) => (url.pathname === LABELS && init.method === 'GET' ? { body: { message: 'ok' } } : undefined), writes], { installationId: 42 });
      await expect(forge.setExclusiveLabel('acme/app', 7, 'revue: auto', GROUP)).rejects.toThrow(/unreadable answer, not a list of labels/);
      expect(written(calls)).toEqual([]);
    });
  });

  it('takes a draft out of draft by the only call that can, and writes nothing for a PR already out (ORC-125)', async () => {
    const pull = (draft: boolean): Route => (url, init) => (url.pathname === '/repos/acme/app/pulls/7' && init.method === 'GET' ? { body: openPr({ draft, node_id: 'PR_node' }) } : undefined);
    const mutation: Route = (url, init) => (url.pathname === '/graphql' && init.method === 'POST' ? { body: { data: { markPullRequestReadyForReview: { clientMutationId: null } } } } : undefined);
    const drafted = makeForge([tokenRoute(42), pull(true), mutation], { installationId: 42 });
    await drafted.forge.markPrReady('acme/app', 7);
    const posted = drafted.calls.filter((c) => c.url.endsWith('/graphql'));
    expect(posted).toHaveLength(1);
    expect(JSON.stringify(posted[0]!.body)).toContain('markPullRequestReadyForReview');
    expect(JSON.stringify(posted[0]!.body)).toContain('PR_node');
    const ready = makeForge([tokenRoute(42), pull(false), mutation], { installationId: 42 });
    await ready.forge.markPrReady('acme/app', 7);
    expect(ready.calls.filter((c) => c.url.endsWith('/graphql'))).toEqual([]);
  });

  it("a GraphQL refusal of it rejects: GitHub answers 200 with its errors", async () => {
    const { forge } = makeForge(
      [
        tokenRoute(42),
        (url, init) => (url.pathname === '/repos/acme/app/pulls/7' && init.method === 'GET' ? { body: openPr({ draft: true, node_id: 'PR_node' }) } : undefined),
        (url) => (url.pathname === '/graphql' ? { body: { errors: [{ message: 'not allowed' }] } } : undefined),
      ],
      { installationId: 42 },
    );
    await expect(forge.markPrReady('acme/app', 7)).rejects.toThrow('not allowed');
  });

  it.each([
    ['a PR without its draft flag', openPr({ node_id: 'PR_node' }), /pulls\/7: unreadable answer, not a pull request with its draft state: /],
    ['a draft without its node id', openPr({ draft: true }), /pulls\/7: unreadable answer, not a pull request with its draft state: /],
    ['a PR that is no PR', { message: 'ok' }, /pulls\/7: unreadable answer, not a pull request with its draft state: /],
  ])('rejects, saying it is unreadable, never reads it as out of draft, on %s', async (_case, pr, message) => {
    const { forge, calls } = makeForge(
      [tokenRoute(42), (url, init) => (url.pathname === '/repos/acme/app/pulls/7' && init.method === 'GET' ? { body: pr } : undefined), (url) => (url.pathname === '/graphql' ? { body: { data: {} } } : undefined)],
      { installationId: 42 },
    );
    const err = await forge.markPrReady('acme/app', 7).catch((e: unknown) => e);
    expect(err).not.toBeInstanceOf(TypeError);
    expect((err as Error).message).toMatch(message);
    expect(calls.some((c) => c.url.endsWith('/graphql'))).toBe(false);
  });

  it.each([
    ['an empty object', {}],
    ['a null mutation result', { data: { markPullRequestReadyForReview: null } }],
    ['errors that are no list', { errors: 'boom' }],
    ['an error that is null', { errors: [null] }],
  ])('rejects, saying it is unreadable, never reads it as done, a ready-for-review mutation answered with %s', async (_case, answer) => {
    const { forge } = makeForge(
      [
        tokenRoute(42),
        (url, init) => (url.pathname === '/repos/acme/app/pulls/7' && init.method === 'GET' ? { body: openPr({ draft: true, node_id: 'PR_node' }) } : undefined),
        (url) => (url.pathname === '/graphql' ? { body: answer } : undefined),
      ],
      { installationId: 42 },
    );
    const err = await forge.markPrReady('acme/app', 7).catch((e: unknown) => e);
    expect(err).not.toBeInstanceOf(TypeError);
    expect((err as Error)?.message).toMatch(/POST \/graphql: unreadable answer, not a GraphQL answer to markPullRequestReadyForReview: /);
  });

  it('rejects, saying it is unreadable, a ready-for-review mutation answered with no GraphQL object', async () => {
    const { forge } = makeForge(
      [
        tokenRoute(42),
        (url, init) => (url.pathname === '/repos/acme/app/pulls/7' && init.method === 'GET' ? { body: openPr({ draft: true, node_id: 'PR_node' }) } : undefined),
        (url) => (url.pathname === '/graphql' ? { raw: '' } : undefined),
      ],
      { installationId: 42 },
    );
    await expect(forge.markPrReady('acme/app', 7)).rejects.toThrow(/POST \/graphql: unreadable answer, not a GraphQL answer to markPullRequestReadyForReview: undefined$/);
  });

  it.each([
    ['a list that is no list', { message: 'ok' }],
    ['a PR without its number', [openPr({ number: undefined })]],
  ])('rejects, never creates a PR, when the open PRs of the branch come back as %s', async (_case, answer) => {
    const { forge, calls } = makeForge(
      [tokenRoute(42), (url, init) => (url.pathname === '/repos/acme/app/pulls' && init.method === 'GET' ? { body: answer } : undefined), (url, init) => (url.pathname === '/repos/acme/app/pulls' && init.method === 'POST' ? { status: 201, body: openPr({ number: 8 }) } : undefined)],
      { installationId: 42 },
    );
    const err = await forge.ensurePr('acme/app', req).catch((e: unknown) => e);
    expect(err).not.toBeInstanceOf(TypeError);
    expect((err as Error).message).toMatch(/pulls: unreadable answer, not a list of pull requests: /);
    expect(writes(calls)).toEqual([]);
  });

  it('rejects, saying it is unreadable, a created PR answered without its URL', async () => {
    const { forge } = makeForge(
      [tokenRoute(42), (url, init) => (url.pathname === '/repos/acme/app/pulls' && init.method === 'POST' ? { status: 201, body: { number: 8 } } : undefined), pullsRoute([])],
      { installationId: 42 },
    );
    await expect(forge.ensurePr('acme/app', req)).rejects.toThrow(/POST \/repos\/acme\/app\/pulls: unreadable answer, not a pull request: /);
  });

  it("gives the factory's git the repository's URL and the token, the token in the environment alone (ORC-125)", async () => {
    const { forge } = makeForge([tokenRoute(42, 'ghs_push_token')], { installationId: 42 });
    const access = await forge.gitAccess('acme/app');
    expect(access.url).toBe('https://github.com/acme/app.git');
    expect(access.url).not.toContain('ghs_push_token');
    expect(access.env['GIT_CONFIG_KEY_0']).toBe('http.https://github.com/.extraheader');
    expect(access.env['GIT_CONFIG_VALUE_0']).toBe(`Authorization: Basic ${Buffer.from('x-access-token:ghs_push_token').toString('base64')}`);
  });

  it('reads the open PR again when a concurrent replay opened it first (422), and rethrows a 422 with none behind it', async () => {
    const pulls = (afterPost: unknown[]): Route => {
      let posted = false;
      return (url, init) => {
        if (url.pathname !== '/repos/acme/app/pulls') return undefined;
        if (init.method === 'GET') return { body: posted ? afterPost : [] };
        posted = true;
        return { status: 422, body: { message: 'Validation Failed' } };
      };
    };
    const raced = makeForge([tokenRoute(42), pulls([openPr()])], { installationId: 42 });
    expect(await raced.forge.ensurePr('acme/app', req)).toEqual({ number: 7, url: 'https://github.com/acme/app/pull/7', deduplicated: true });
    const invalid = makeForge([tokenRoute(42), pulls([])], { installationId: 42 });
    await expect(invalid.forge.ensurePr('acme/app', req)).rejects.toMatchObject({ status: 422 });
  });

  it('updates the check run of the sha that carries the external id instead of creating one', async () => {
    const runs = [
      { id: 11, name: 'factory/verify', status: 'completed', conclusion: 'failure', external_id: 'REL-1:2:1' },
      { id: 12, name: 'factory/verify', status: 'in_progress', conclusion: null, external_id: 'REL-1:4:1' },
    ];
    const { forge, calls } = makeForge(
      [
        tokenRoute(42),
        (url) => (url.pathname === '/repos/acme/app/commits/abc123/check-runs' ? { body: { check_runs: runs } } : undefined),
        (url, init) => (url.pathname === '/repos/acme/app/check-runs/12' && init.method === 'PATCH' ? { body: { id: 12 } } : undefined),
      ],
      { installationId: 42 },
    );
    const out = await forge.upsertCheckRun('acme/app', {
      sha: 'abc123', name: 'factory/verify', externalId: 'REL-1:4:1', status: 'completed', conclusion: 'success', title: 'Vert', summary: '3 vérifications',
    });
    expect(out).toEqual({ id: 12, deduplicated: true });
    const list = new URL(calls.find((c) => c.url.includes('/check-runs?'))!.url);
    // Its own runs only (ORC-353): another App's run of that name and external id is not the factory's to update.
    expect(Object.fromEntries(list.searchParams)).toEqual({ check_name: 'factory/verify', app_id: '123', filter: 'all', per_page: '100', page: '1' });
    expect(writes(calls)).toEqual([
      expect.objectContaining({
        method: 'PATCH',
        body: { name: 'factory/verify', external_id: 'REL-1:4:1', status: 'completed', conclusion: 'success', output: { title: 'Vert', summary: '3 vérifications' } },
      }),
    ]);
  });

  it('looks for the external id past the first page of check runs', async () => {
    const page = (n: number) =>
      Array.from({ length: n === 1 ? 100 : 1 }, (_, i) => ({ id: n * 1000 + i, name: 'factory/verify', status: 'completed', conclusion: 'failure', external_id: n === 2 ? 'REL-1:9:1' : `old-${i}` }));
    const { forge, calls } = makeForge(
      [
        tokenRoute(42),
        (url) =>
          url.pathname === '/repos/acme/app/commits/abc123/check-runs' ? { body: { check_runs: page(Number(url.searchParams.get('page'))) } } : undefined,
        (url, init) => (url.pathname === '/repos/acme/app/check-runs/2000' && init.method === 'PATCH' ? { body: { id: 2000 } } : undefined),
      ],
      { installationId: 42 },
    );
    const out = await forge.upsertCheckRun('acme/app', { sha: 'abc123', name: 'factory/verify', externalId: 'REL-1:9:1', status: 'completed', conclusion: 'success', summary: 'Vert' });
    expect(out).toEqual({ id: 2000, deduplicated: true });
    // A summary alone still gets its output, titled by the check's name.
    expect(writes(calls).map((c) => c.body)).toEqual([
      { name: 'factory/verify', external_id: 'REL-1:9:1', status: 'completed', conclusion: 'success', output: { title: 'factory/verify', summary: 'Vert' } },
    ]);
  });

  it('creates the check run on the sha, with the external id, when none carries it', async () => {
    const { forge, calls } = makeForge(
      [
        tokenRoute(42),
        (url) => (url.pathname === '/repos/acme/app/commits/abc123/check-runs' ? { body: { check_runs: [] } } : undefined),
        (url, init) => (url.pathname === '/repos/acme/app/check-runs' && init.method === 'POST' ? { status: 201, body: { id: 21 } } : undefined),
      ],
      { installationId: 42 },
    );
    expect(await forge.upsertCheckRun('acme/app', { sha: 'abc123', name: 'factory/verify', externalId: 'REL-1:4:1', status: 'in_progress' })).toEqual({
      id: 21,
      deduplicated: false,
    });
    expect(writes(calls).map((c) => c.body)).toEqual([{ name: 'factory/verify', external_id: 'REL-1:4:1', status: 'in_progress', head_sha: 'abc123' }]);
  });

  it.each([
    ['without its list', { total_count: 1 }],
    ['with a run without its id', { check_runs: [{ name: 'factory/verify', external_id: 'REL-1:4:1' }] }],
  ])('rejects, never creates a second run, when the check runs of the sha come back %s', async (_case, answer) => {
    const { forge, calls } = makeForge(
      [
        tokenRoute(42),
        (url) => (url.pathname === '/repos/acme/app/commits/abc123/check-runs' ? { body: answer } : undefined),
        (url, init) => (url.pathname === '/repos/acme/app/check-runs' && init.method === 'POST' ? { status: 201, body: { id: 21 } } : undefined),
      ],
      { installationId: 42 },
    );
    const err = await forge.upsertCheckRun('acme/app', { sha: 'abc123', name: 'factory/verify', externalId: 'REL-1:4:1', status: 'in_progress' }).catch((e: unknown) => e);
    expect((err as Error).message).toMatch(/check-runs: unreadable answer, not a list of check runs: /);
    expect(writes(calls)).toEqual([]);
  });

  it('rejects, saying it is unreadable, a created check run answered without its id', async () => {
    const { forge } = makeForge(
      [
        tokenRoute(42),
        (url) => (url.pathname === '/repos/acme/app/commits/abc123/check-runs' ? { body: { check_runs: [] } } : undefined),
        (url, init) => (url.pathname === '/repos/acme/app/check-runs' && init.method === 'POST' ? { status: 201, body: {} } : undefined),
      ],
      { installationId: 42 },
    );
    await expect(forge.upsertCheckRun('acme/app', { sha: 'abc123', name: 'factory/verify', externalId: 'REL-1:4:1', status: 'in_progress' })).rejects.toThrow(
      /POST \/repos\/acme\/app\/check-runs: unreadable answer, not a check run: "\{\}"$/,
    );
  });
});

describe('GitHubAppForge.postReview (ORC-183)', () => {
  const writes = (calls: Call[]) => calls.filter((c) => c.method !== 'GET' && !c.url.endsWith('/access_tokens'));
  const review = { sha: 'abc123', body: '**AI review** of `abc123`', comments: [{ path: 'src/a.ts', line: 12, body: '**Blocking** · security lens' }], externalId: 'review@abc123' };
  const listed = (reviews: unknown[]): Route => (url, init) => (url.pathname === '/repos/acme/app/pulls/7/reviews' && init.method === 'GET' ? { body: reviews } : undefined);
  const created = (status = 200, body: unknown = { id: 31 }): Route => (url, init) => (url.pathname === '/repos/acme/app/pulls/7/reviews' && init.method === 'POST' ? { status, body } : undefined);

  it('posts one review on the commit read, its comments on their lines, marked with its external id', async () => {
    const { forge, calls } = makeForge([tokenRoute(42), listed([{ id: 1, body: 'a human review' }]), created()], { installationId: 42 });
    expect(await forge.postReview('acme/app', 7, review)).toEqual({ id: 31, deduplicated: false });
    expect(writes(calls).map((c) => c.body)).toEqual([
      {
        commit_id: 'abc123',
        event: 'COMMENT',
        body: '**AI review** of `abc123`\n\n<!-- factory-review:review@abc123 -->',
        comments: [{ path: 'src/a.ts', line: 12, side: 'RIGHT', body: '**Blocking** · security lens' }],
      },
    ]);
  });

  it('finds the review a replay already posted, past the first page, and posts nothing again', async () => {
    const page = (n: number) => Array.from({ length: n === 1 ? 100 : 1 }, (_, i) => ({ id: n * 1000 + i, body: n === 2 ? 'x\n\n<!-- factory-review:review@abc123 -->' : 'other' }));
    const pages: Route = (url, init) => (url.pathname === '/repos/acme/app/pulls/7/reviews' && init.method === 'GET' ? { body: page(Number(url.searchParams.get('page'))) } : undefined);
    const { forge, calls } = makeForge([tokenRoute(42), pages, created()], { installationId: 42 });
    expect(await forge.postReview('acme/app', 7, review)).toEqual({ id: 2000, deduplicated: true });
    expect(writes(calls)).toEqual([]);
  });

  it('says when GitHub cannot place a comment on its line, so the caller posts the findings in the text', async () => {
    const { forge } = makeForge([tokenRoute(42), listed([]), created(422, { message: 'Unprocessable Entity', errors: ['Line could not be resolved'] })], { installationId: 42 });
    await expect(forge.postReview('acme/app', 7, review)).rejects.toBeInstanceOf(ReviewLinesRefused);
    // Without inline comments, a 422 is GitHub's own refusal, thrown as it is.
    const plain = makeForge([tokenRoute(42), listed([]), created(422, { message: 'Unprocessable Entity' })], { installationId: 42 }).forge;
    const err = await plain.postReview('acme/app', 7, { ...review, comments: [] }).catch((e: unknown) => e);
    expect(err).not.toBeInstanceOf(ReviewLinesRefused);
    expect((err as Error).message).toMatch(/422/);
  });

  it('rejects, never posts a second review, when the list comes back unreadable', async () => {
    const { forge, calls } = makeForge([tokenRoute(42), listed({ reviews: [] } as never), created()], { installationId: 42 });
    await expect(forge.postReview('acme/app', 7, review)).rejects.toThrow(/unreadable answer, not a list of reviews/);
    expect(writes(calls)).toEqual([]);
  });
});

describe('GitHubAppForge.repoPermission (ORC-186)', () => {
  const permissionRoute = (login: string, status: number, body: unknown): Route => (url) =>
    url.pathname === `/repos/acme/app/collaborators/${login}/permission` ? { status, body } : undefined;

  it("reads a user's role on the repo with the installation token", async () => {
    const calls: Call[] = [];
    const { forge } = makeForge(
      [
        installationRoute(42),
        tokenRoute(42),
        permissionRoute('dev', 200, { permission: 'write', role_name: 'maintain' }),
        permissionRoute('reader', 200, { permission: 'read', role_name: 'read' }),
        permissionRoute('custom', 200, { permission: 'write', role_name: 'release-manager' }),
      ],
      { calls },
    );
    expect(await forge.repoPermission('acme/app', 'dev')).toBe('maintain');
    expect(await forge.repoPermission('acme/app', 'reader')).toBe('read');
    expect(await forge.repoPermission('acme/app', 'custom')).toBe('write');
    expect(calls.find((c) => c.url.includes('/collaborators/'))!.headers.authorization).toBe('Bearer ghs_test_token');
  });

  it('gives none to a login GitHub does not know, and throws on any other failure', async () => {
    const { forge } = makeForge([
      installationRoute(42),
      tokenRoute(42),
      permissionRoute('ghost', 404, { message: 'Not Found' }),
      permissionRoute('down', 502, { message: 'Bad Gateway' }),
    ]);
    expect(await forge.repoPermission('acme/app', 'ghost')).toBe('none');
    await expect(forge.repoPermission('acme/app', 'down')).rejects.toThrow(/502/);
  });

  it.each([
    ['an empty object', {}],
    ['a permission that is no string', { permission: 3 }],
  ])('rejects, never answers none, on a permission answer that is %s', async (_case, body) => {
    const { forge } = makeForge([installationRoute(42), tokenRoute(42), permissionRoute('odd', 200, body)]);
    await expect(forge.repoPermission('acme/app', 'odd')).rejects.toThrow(/permission: unreadable answer, not a permission: /);
  });

  it('throws, never answers none, when the app is not installed on the repo', async () => {
    const { forge } = makeForge([(url) => (url.pathname === '/repos/acme/app/installation' ? { status: 404, body: { message: 'Not Found' } } : undefined)]);
    await expect(forge.repoPermission('acme/app', 'dev')).rejects.toThrow(/installation.*404/);
  });
});

/**
 * The Git Data API of one repository, in memory (ORC-407): trees as flat maps of path to blob, commits with their parents, and
 * the refs a test reads after. A PATCH that is not a fast forward, or a ref created twice, answers as GitHub does (422).
 */
function gitData(opts: { refuse?: (url: URL, init: HttpRequest) => { status: number; body?: unknown; headers?: Record<string, string> } | undefined; beforeMove?: () => void } = {}) {
  const trees = new Map<string, Map<string, string>>([['tree-empty', new Map()]]);
  const commits = new Map<string, { tree: string; parents: string[] }>();
  const refs = new Map<string, string>();
  let n = 0;
  const treeSha = (files: Map<string, string>) => {
    const sha = `tree-${[...files].sort().map(([p, b]) => `${p}=${b}`).join(',')}`;
    trees.set(sha, files);
    return sha;
  };
  const api = '/repos/acme/app/git';
  const route: Route = (url, init, body) => {
    const refused = opts.refuse?.(url, init);
    if (refused) return refused;
    const p = url.pathname;
    const b = body as Record<string, unknown>;
    if (init.method === 'GET' && p.startsWith(`${api}/ref/`)) {
      const sha = refs.get(p.slice(`${api}/ref/`.length));
      return sha ? { body: { object: { sha } } } : { status: 404, body: { message: 'Not Found' } };
    }
    if (init.method === 'GET' && p.startsWith(`${api}/commits/`)) {
      const sha = p.slice(`${api}/commits/`.length);
      return { body: { sha, tree: { sha: commits.get(sha)!.tree } } };
    }
    if (init.method === 'GET' && p.startsWith(`${api}/trees/`)) {
      const files = trees.get(decodeURIComponent(p.slice(`${api}/trees/`.length)))!;
      const top = new Map([...files.keys()].map((f) => [f.split('/')[0]!, f.includes('/') ? 'tree' : 'blob']));
      return { body: { tree: [...top].map(([path, type]) => ({ path, type })), truncated: false } };
    }
    if (init.method === 'POST' && p === `${api}/blobs`) return { status: 201, body: { sha: `blob-${Buffer.from(String(b.content), 'base64').toString()}` } };
    if (init.method === 'POST' && p === `${api}/trees`) {
      const files = new Map(b.base_tree ? trees.get(String(b.base_tree)) : []);
      for (const e of b.tree as { path: string; sha?: string | null; content?: string }[]) {
        if (e.sha === null) for (const f of [...files.keys()]) if (f === e.path || f.startsWith(`${e.path}/`)) files.delete(f);
        if (e.sha) files.set(e.path, e.sha);
        if (e.content !== undefined) files.set(e.path, `blob-${e.content}`);
      }
      return { status: 201, body: { sha: treeSha(files) } };
    }
    if (init.method === 'POST' && p === `${api}/commits`) {
      const sha = `c${++n}`;
      commits.set(sha, { tree: String(b.tree), parents: b.parents as string[] });
      return { status: 201, body: { sha } };
    }
    if (init.method === 'POST' && p === `${api}/refs`) {
      opts.beforeMove?.();
      const name = String(b.ref).slice('refs/'.length);
      if (refs.has(name)) return { status: 422, body: { message: 'Reference already exists' } };
      refs.set(name, String(b.sha));
      return { status: 201, body: { ref: b.ref } };
    }
    if (init.method === 'PATCH' && p.startsWith(`${api}/refs/`)) {
      opts.beforeMove?.();
      const name = p.slice(`${api}/refs/`.length);
      if (!refs.has(name)) return { status: 422, body: { message: 'Reference does not exist' } };
      if (b.force !== false || !commits.get(String(b.sha))!.parents.includes(refs.get(name)!)) return { status: 422, body: { message: 'Update is not a fast forward' } };
      refs.set(name, String(b.sha));
      return { body: { ref: `refs/${name}` } };
    }
    return undefined;
  };
  /** The files at the tip of `factory/artifacts`. */
  const tip = () => trees.get(commits.get(refs.get('heads/factory/artifacts')!)!.tree)!;
  /** A commit of another writer on the branch, by the API as the factory's. */
  const otherWriter = (path: string) => {
    const head = refs.get('heads/factory/artifacts')!;
    const sha = `other-${++n}`;
    commits.set(sha, { tree: treeSha(new Map([...tip(), [path, 'blob-other']])), parents: [head] });
    refs.set('heads/factory/artifacts', sha);
  };
  return { route, refs, commits, tip, otherWriter };
}

describe('GitHubAppForge artifacts (ORC-407)', () => {
  const png = (s: string) => ({ path: `ORC-1/${s}.png`, content: Buffer.from(s) });
  const writes = (calls: Call[]) => calls.filter((c) => c.method !== 'GET' && !c.url.endsWith('/access_tokens'));

  it('creates factory/artifacts as an orphan with its README and the files, and links each one by the commit that holds it', async () => {
    const git = gitData();
    const { forge, calls } = makeForge([tokenRoute(42), git.route], { installationId: 42 });
    const urls = await forge.hostArtifacts('acme/app', [png('before-375-aa'), png('after-375-bb')]);
    const head = git.refs.get('heads/factory/artifacts')!;
    expect(git.commits.get(head)!.parents).toEqual([]);
    expect([...git.tip().keys()].sort()).toEqual(['ORC-1/after-375-bb.png', 'ORC-1/before-375-aa.png', 'README.md']);
    expect(urls).toEqual([
      `https://github.com/acme/app/blob/${head}/ORC-1/before-375-aa.png?raw=true`,
      `https://github.com/acme/app/blob/${head}/ORC-1/after-375-bb.png?raw=true`,
    ]);
    // The Git Data API alone, and no ref but the branch's.
    for (const c of writes(calls)) expect(new URL(c.url).pathname).toMatch(/^\/repos\/acme\/app\/git\/(blobs|trees|commits|refs)$/);
    expect(writes(calls).filter((c) => c.url.endsWith('/git/refs')).map((c) => c.body)).toEqual([{ ref: 'refs/heads/factory/artifacts', sha: head }]);
    // A push by an App's token starts the repository's workflows: not for a branch without code.
    expect(writes(calls).find((c) => c.url.endsWith('/git/commits'))!.body).toMatchObject({ message: expect.stringContaining('[skip ci]') });
  });

  it('a branch deleted between its read and the move is made again as an orphan, not taken for a refusal', async () => {
    let deleted = false;
    const git = gitData({
      beforeMove: () => {
        if (deleted || !git.refs.has('heads/factory/artifacts')) return;
        deleted = true;
        git.refs.delete('heads/factory/artifacts');
      },
    });
    const { forge } = makeForge([tokenRoute(42), git.route], { installationId: 42 });
    await forge.hostArtifacts('acme/app', [png('a')]);
    await forge.hostArtifacts('acme/app', [png('b')]);
    expect(deleted).toBe(true);
    const head = git.refs.get('heads/factory/artifacts')!;
    expect(git.commits.get(head)!.parents).toEqual([]);
    expect([...git.tip().keys()].sort()).toEqual(['ORC-1/b.png', 'README.md']);
  });

  it('commits on the tip by a fast forward only, and a replay that finds its files writes nothing', async () => {
    const git = gitData();
    const calls: Call[] = [];
    const { forge } = makeForge([tokenRoute(42), git.route], { installationId: 42, calls });
    await forge.hostArtifacts('acme/app', [png('after-375-aa')]);
    const first = git.refs.get('heads/factory/artifacts')!;
    await forge.hostArtifacts('acme/app', [png('after-375-bb')]);
    const second = git.refs.get('heads/factory/artifacts')!;
    expect(git.commits.get(second)!.parents).toEqual([first]);
    const patch = calls.filter((c) => c.method === 'PATCH');
    expect(patch.map((c) => [new URL(c.url).pathname, c.body])).toEqual([['/repos/acme/app/git/refs/heads/factory/artifacts', { sha: second, force: false }]]);
    calls.length = 0;
    const again = await forge.hostArtifacts('acme/app', [png('after-375-aa')]);
    expect(again).toEqual([`https://github.com/acme/app/blob/${second}/ORC-1/after-375-aa.png?raw=true`]);
    expect(calls.filter((c) => c.url.includes('/git/commits') && c.method === 'POST')).toEqual([]);
    expect(calls.filter((c) => c.url.includes('/git/refs'))).toEqual([]);
  });

  it("reads the tip again when another writer moved it, and never writes over that writer's commit", async () => {
    let raced = false;
    const git = gitData({
      beforeMove: () => {
        if (raced || !git.refs.has('heads/factory/artifacts')) return;
        raced = true;
        git.otherWriter('ORC-2/after-375-cc.png');
      },
    });
    const { forge } = makeForge([tokenRoute(42), git.route], { installationId: 42 });
    await forge.hostArtifacts('acme/app', [png('after-375-aa')]);
    await forge.hostArtifacts('acme/app', [png('after-375-bb')]);
    expect(raced).toBe(true);
    expect([...git.tip().keys()].sort()).toEqual(['ORC-1/after-375-aa.png', 'ORC-1/after-375-bb.png', 'ORC-2/after-375-cc.png', 'README.md']);
  });

  it('takes a protection rule, a missing permission or an empty repository for an answer, and a rate limit or a 5xx for a failure to retry', async () => {
    const refusing = (status: number, message: string, headers?: Record<string, string>) =>
      makeForge([tokenRoute(42), gitData({ refuse: (url, init) => (init.method === 'POST' && url.pathname.endsWith('/git/refs') ? { status, body: { message }, ...(headers ? { headers } : {}) } : undefined) }).route], { installationId: 42 }).forge;
    await expect(refusing(422, 'Repository rule violations found').hostArtifacts('acme/app', [png('a')])).rejects.toBeInstanceOf(ArtifactsRefused);
    await expect(refusing(403, 'Resource not accessible by integration').hostArtifacts('acme/app', [png('a')])).rejects.toThrow(/GitHub refuses to write factory\/artifacts: .*Resource not accessible/);
    await expect(refusing(409, 'Git Repository is empty.').hostArtifacts('acme/app', [png('a')])).rejects.toBeInstanceOf(ArtifactsRefused);
    const limited = refusing(403, 'API rate limit exceeded', { 'x-ratelimit-remaining': '0' }).hostArtifacts('acme/app', [png('a')]);
    await expect(limited).rejects.toMatchObject({ status: 403, rateLimited: true });
    await expect(refusing(502, 'Bad Gateway').hostArtifacts('acme/app', [png('a')])).rejects.not.toBeInstanceOf(ArtifactsRefused);
  });

  it('gives up after three writers in a row moved the branch, to be retried later, not answered', async () => {
    const git = gitData({ beforeMove: () => git.refs.has('heads/factory/artifacts') && git.otherWriter(`ORC-9/x-${Math.random()}.png`) });
    const { forge } = makeForge([tokenRoute(42), git.route], { installationId: 42 });
    await forge.hostArtifacts('acme/app', [png('a')]).catch(() => {});
    const err = await forge.hostArtifacts('acme/app', [png('b')]).catch((e: Error) => e);
    expect(err).toBeInstanceOf(Error);
    expect(err).not.toBeInstanceOf(ArtifactsRefused);
    expect(String(err)).toMatch(/moved under each of 3 writes/);
  });

  it('refuses a path that is not a folder and a file, before any call: an answer, which no retry would change', async () => {
    const { forge, calls } = makeForge([tokenRoute(42), gitData().route], { installationId: 42 });
    for (const path of ['../x.png', 'x.png', 'ORC-1/../x.png', 'ORC-1/.x.png', '/ORC-1/x.png']) {
      await expect(forge.hostArtifacts('acme/app', [{ path, content: Buffer.from('x') }])).rejects.toThrow(ArtifactsRefused);
    }
    expect(calls).toEqual([]);
  });

  it('removes the expired folders in one commit, by a fast forward, and writes nothing when none is', async () => {
    const git = gitData();
    const calls: Call[] = [];
    const { forge } = makeForge([tokenRoute(42), git.route], { installationId: 42, calls });
    expect(await forge.pruneArtifacts('acme/app', async () => true)).toEqual([]);
    await forge.hostArtifacts('acme/app', [png('a'), { path: 'ORC-2/b.png', content: Buffer.from('b') }, { path: 'ORC-3/c.png', content: Buffer.from('c') }]);
    const before = git.refs.get('heads/factory/artifacts')!;
    calls.length = 0;
    expect(await forge.pruneArtifacts('acme/app', async (f) => f !== 'ORC-2')).toEqual(['ORC-1', 'ORC-3']);
    expect([...git.tip().keys()].sort()).toEqual(['ORC-2/b.png', 'README.md']);
    const after = git.refs.get('heads/factory/artifacts')!;
    expect(git.commits.get(after)!.parents).toEqual([before]);
    expect(calls.filter((c) => c.method === 'PATCH').map((c) => c.body)).toEqual([{ sha: after, force: false }]);
    calls.length = 0;
    expect(await forge.pruneArtifacts('acme/app', async () => false)).toEqual([]);
    expect(writes(calls)).toEqual([]);
  });
});

describe('GitHubAppForge.linkedPr, for the answer agent (ORC-541)', () => {
  const pull = (pr: Record<string, unknown>): Route => (url) => (url.pathname === '/repos/acme/app/pulls/12' ? { body: pr } : undefined);
  const files: Route = (url) =>
    url.pathname === '/repos/acme/app/pulls/12/files' && url.searchParams.get('per_page') === '100' ? { body: [{ filename: 'a.ts' }] } : undefined;

  it('reads its title, state, merge date and first files, with how many it changes', async () => {
    const into = (ref: string) => ({ ref, sha: 'def456', repo: { default_branch: 'main' } });
    const merged = openPr({ number: 12, title: 'Restyle', state: 'closed', merged_at: '2026-10-01T10:00:00Z', changed_files: 240, base: into('main') });
    const { forge } = makeForge([installationRoute(42), tokenRoute(42), pull(merged), files]);
    expect(await forge.linkedPr('acme/app', 12)).toEqual({ title: 'Restyle', state: 'MERGED', mergedAt: Date.parse('2026-10-01T10:00:00Z'), files: ['a.ts'], filesTotal: 240 });
    const side = makeForge([installationRoute(42), tokenRoute(42), pull({ ...merged, base: into('feature/x') }), files]);
    expect(await side.forge.linkedPr('acme/app', 12)).toMatchObject({ sideBranch: 'feature/x' });
  });
});

describe('GitHubAppForge.pullRequest, for factory ghost (ORC-181)', () => {
  const pull = (pr: Record<string, unknown>): Route => (url, init) => (url.pathname === '/repos/acme/app/pulls/12' && init.method === 'GET' ? { body: pr } : undefined);
  const commits = (headlines: string[]): Route => (url) =>
    url.pathname === '/repos/acme/app/pulls/12/commits' ? { body: url.searchParams.get('page') === '1' ? headlines.map((h, i) => ({ sha: `c${i}`, commit: { message: h } })) : [] } : undefined;

  it("reads a merged PR's author, merge commit and commits' headlines, oldest first", async () => {
    const merged = openPr({ number: 12, html_url: 'https://github.com/acme/app/pull/12', state: 'closed', merged_at: '2026-10-01T10:00:00Z', merge_commit_sha: 'm12', user: { login: 'lilian' } });
    const { forge } = makeForge([installationRoute(42), tokenRoute(42), pull(merged), commits(['feat: a\n\nbody', 'fix: b'])]);
    expect(await forge.pullRequest('acme/app', 12)).toEqual({ number: 12, url: 'https://github.com/acme/app/pull/12', author: 'lilian', mergeSha: 'm12', commits: ['feat: a', 'fix: b'] });
  });

  it('gives no merge commit to a PR not merged, whatever test merge GitHub names', async () => {
    const open = openPr({ number: 12, merge_commit_sha: 'test-merge', user: { login: 'lilian' } });
    const { forge } = makeForge([installationRoute(42), tokenRoute(42), pull(open), commits(['wip'])]);
    expect(await forge.pullRequest('acme/app', 12)).toEqual({ number: 12, url: 'https://github.com/acme/app/pull/7', author: 'lilian', commits: ['wip'] });
  });

  it("gives each commit's headline as git's %s does: its first paragraph on one line, CRLF or not", async () => {
    const merged = openPr({ number: 12, state: 'closed', merged_at: '2026-10-01T10:00:00Z', merge_commit_sha: 'm12', user: { login: 'lilian' } });
    const { forge } = makeForge([installationRoute(42), tokenRoute(42), pull(merged), commits(['feat: a long subject\nthat wraps\n\nbody', 'fix: b\r\n\r\nbody\r\n'])]);
    expect((await forge.pullRequest('acme/app', 12)).commits).toEqual(['feat: a long subject that wraps', 'fix: b']);
  });

  it('throws on a list of commits shorter than the PR says, as GitHub cuts it at 250', async () => {
    const merged = openPr({ number: 12, state: 'closed', merged_at: '2026-10-01T10:00:00Z', merge_commit_sha: 'm12', user: { login: 'lilian' }, commits: 3 });
    await expect(makeForge([installationRoute(42), tokenRoute(42), pull(merged), commits(['a', 'b'])]).forge.pullRequest('acme/app', 12)).rejects.toThrow(/2 commits of 3/);
  });

  it('throws on a PR GitHub does not have, and on commits it cannot read', async () => {
    const gone: Route = (url) => (url.pathname === '/repos/acme/app/pulls/12' ? { status: 404, body: { message: 'Not Found' } } : undefined);
    await expect(makeForge([installationRoute(42), tokenRoute(42), gone]).forge.pullRequest('acme/app', 12)).rejects.toThrow(/404 Not Found/);
    const odd: Route = (url) => (url.pathname === '/repos/acme/app/pulls/12/commits' ? { body: [{ sha: 'c0' }] } : undefined);
    const merged = openPr({ number: 12, state: 'closed', merged_at: '2026-10-01T10:00:00Z', merge_commit_sha: 'm12', user: { login: 'lilian' } });
    await expect(makeForge([installationRoute(42), tokenRoute(42), pull(merged), odd]).forge.pullRequest('acme/app', 12)).rejects.toThrow(/unreadable answer/);
  });
});

describe('GitHubAppForge.ciFailures (ORC-459)', () => {
  const pull = (url: URL) => (url.pathname === '/repos/acme/app/pulls/7' ? { body: openPr({ base: { ref: 'develop', sha: 'base1' } }) } : undefined);
  const base = (runs: unknown[], statuses: unknown[] = []): Route[] => [
    (url) => (url.pathname === '/repos/acme/app/commits/base1/check-runs' ? { body: { check_runs: runs } } : undefined),
    (url) => (url.pathname === '/repos/acme/app/commits/base1/status' ? { body: { statuses } } : undefined),
  ];
  const job = (id: number, name: string, conclusion = 'failure') => ({ id, name, status: 'completed', conclusion, app: { id: 15368, slug: 'github-actions' } });
  const logRoute = (answer: (id: number) => ReturnType<Route>): Route => (url) => {
    const m = /^\/repos\/acme\/app\/actions\/jobs\/(\d+)\/logs$/.exec(url.pathname);
    return m ? answer(Number(m[1])) : undefined;
  };

  it("reads the head's failed checks with their logs, the factory's own and the green ones left out, then the base branch's CI", async () => {
    const calls: Call[] = [];
    const { forge } = makeForge(
      [
        tokenRoute(42),
        pull,
        ...checksRoutes(
          [
            job(11, 'test'),
            job(12, 'lint', 'success'),
            { id: 13, name: 'factory/verify', status: 'completed', conclusion: 'failure', app: { id: 123, slug: 'orchestrator-factory' } },
            { id: 14, name: 'circleci', status: 'completed', conclusion: 'timed_out', app: { id: 7, slug: 'circleci' }, output: { title: 'Timed out', summary: 'step `build` ran 60 min', text: null } },
          ],
          [{ context: 'ci/jenkins', state: 'error', description: 'Build #12 failed' }, { context: 'docs', state: 'success', description: null }],
        ),
        ...base([job(21, 'test')]),
        logRoute((id) => (id === 11 ? { raw: '2026-11-21T10:00:00.0000000Z FAIL a.test.ts' } : undefined)),
      ],
      { installationId: 42, calls },
    );
    expect(await forge.ciFailures('acme/app', 7)).toEqual({
      head: 'abc123',
      failed: [
        { name: 'test', conclusion: 'failure', log: '2026-11-21T10:00:00.0000000Z FAIL a.test.ts' },
        { name: 'circleci', conclusion: 'timed_out', log: 'Timed out\n\nstep `build` ran 60 min' },
        { name: 'ci/jenkins', conclusion: 'error', log: 'Build #12 failed' },
      ],
      base: { branch: 'develop', sha: 'base1', checks: 'fail', failedChecks: ['test'] },
    });
    // The log read with the App's token, never a run's.
    expect(calls.find((c) => c.url.includes('/actions/jobs/11/logs'))!.headers.authorization).toBe('Bearer ghs_test_token');
  });

  it('says a log GitHub refuses (expired, no permission, down) and still names the check: a log never costs the fix its run', async () => {
    const make = (status: number) =>
      makeForge([tokenRoute(42), pull, ...checksRoutes([job(11, 'test')], []), ...base([]), logRoute(() => ({ status, body: { message: 'nope' } }))], { installationId: 42 }).forge;
    expect((await make(410).ciFailures('acme/app', 7)).failed).toEqual([{ name: 'test', conclusion: 'failure', noLog: 'GitHub refused its log (410)' }]);
    expect((await make(403).ciFailures('acme/app', 7)).failed[0]!.noLog).toBe('GitHub refused its log (403)');
    expect((await make(503).ciFailures('acme/app', 7)).failed[0]!.noLog).toBe('GitHub refused its log (503)');
  });

  it('reads MAX_LOGS logs at most, and keeps only the end of each', async () => {
    const calls: Call[] = [];
    const jobs = Array.from({ length: 8 }, (_, i) => job(100 + i, `job-${i}`));
    const { forge } = makeForge([tokenRoute(42), pull, ...checksRoutes(jobs, []), ...base([]), logRoute(() => ({ raw: 'x'.repeat(200_000) + '\nEND' }))], { installationId: 42, calls });
    const { failed } = await forge.ciFailures('acme/app', 7);
    expect(failed.map((c) => c.name)).toEqual(jobs.map((j) => j.name));
    expect(calls.filter((c) => c.url.includes('/actions/jobs/'))).toHaveLength(5);
    expect(failed.filter((c) => c.log !== undefined)).toHaveLength(5);
    // Its end only: the line the cut fell in dropped, its start being gone.
    expect(failed[0]!.log).toBe('END');
  });

  it('rejects a PR without its base, and unreadable check runs, never read as no failure', async () => {
    const noBase = makeForge([tokenRoute(42), (url) => (url.pathname === '/repos/acme/app/pulls/7' ? { body: openPr() } : undefined)], { installationId: 42 }).forge;
    await expect(noBase.ciFailures('acme/app', 7)).rejects.toThrow(/unreadable answer, not a pull request with its base/);
    const badRun = makeForge([tokenRoute(42), pull, ...checksRoutes([{ name: 'test', status: 'completed', conclusion: 'failure' }], []), ...base([])], { installationId: 42 }).forge;
    await expect(badRun.ciFailures('acme/app', 7)).rejects.toThrow(/unreadable answer, not a list of check runs/);
  });
});

describe('streamTail (ORC-459)', () => {
  it("keeps a body's last bytes as it streams", async () => {
    const chunks = ['abc', 'def', 'ghij'].map((c) => new TextEncoder().encode(c));
    const body = new ReadableStream<Uint8Array>({ start: (c) => { for (const x of chunks) c.enqueue(x); c.close(); } });
    expect(await streamTail(body, 5)).toBe('fghij');
    expect(await streamTail(null, 5)).toBe('');
  });

  it('drops the line a cut fell in, and only when it cut', async () => {
    const lines = (...parts: string[]) => (async function* () { for (const p of parts) yield new TextEncoder().encode(p); })();
    expect(await streamTail(lines('secret-ghp_aaaa\n', 'Error: x\n', 'end'), 15)).toBe('Error: x\nend');
    expect(await streamTail(lines('a\nb'), 15)).toBe('a\nb');
    // A multi-byte character cut in half goes with its line.
    expect(await streamTail(lines('é'.repeat(10), '\nok'), 6)).toBe('ok');
  });
});
