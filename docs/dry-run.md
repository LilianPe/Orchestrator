# Dry run of a repository (ORC-408)

Before the factory takes tickets on a repository, it checks that the repository's own state lets a run succeed: its `setup`, then
its build and test commands, on its default branch, in the sandbox, as `verify` would run them for a ticket. This is the dry run.
It records what breaks, classified, and a fingerprint of what it ran with.

A delegated ticket waits for it: while the repository's last dry run is red, its tickets are refused, and the dry run runs again
when what it ran with changes (ORC-409, [below](#the-gate-of-a-delegated-ticket)). `factory dry-run <project>` runs it by hand,
on the default branch or, before a merge, on a commit (`--sha`) or a branch (`--branch`)
([CLI](cli.md#factory-dry-run-project-orc-409)).

## What runs

`Daemon.dryRun(projectId, { sha?, branch? })` (in `src/runtime/checks.ts`) runs `runDryRun` (`src/core/dry-run.ts`) and records the
result in the store:

1. **The commit.** The forge's default branch, or what is given (ORC-524): the commit `sha`, or the head of `branch`, as
   `factory dry-run` asks for them (a commit is also what the replay of closed tickets would run on each ticket's start commit:
   `factory ghost start` does not call it yet, [ORC-231](ghost-replay.md)). It is fetched from the forge with the daemon's
   credentials into a clone of the factory's, with no config of the repository's. A commit or a branch the forge does not hold
   rejects: nothing is recorded.
2. **What it runs.** `.factory/config.yml` read at that commit: its `setup` and `commands`, or the workflow's
   (`workspace.setup`, the `dev` job's `verify`) when it declares none; its `services` and its `env`.
3. **The checkout**, in a sandbox at network `none`.
4. **The `setup`**, sealed as an attempt's is (`runSealedSetup`): in a sandbox of its own at network `limited` (N2: the package
   registries the egress proxy allows), with no secret, no install script, and nothing published in the last 7 days. A
   `setup` that declares `setup_secrets` does not run: the dry run is red on it ([below](#a-setup-that-declares-setup_secrets-orc-461)).
5. **The commands**, in a new sandbox at network `none`, with the repository's services and its declared variables. A failing
   test that the runner's report names (vitest, jest, pytest) is run again once, as in `verify`.

Each command of the setup and of the checks has 15 minutes, or `factory.yml`'s
[`command_timeout_minutes`](configuration.md) (ORC-529). A command cut at it says so in its break.

A repository that asks for a Node version the runner image does not have (`.nvmrc`, `.node-version`, `engines.node`) gets a
warning under the verdict, in the record (`warnings`) and in the daemon's log, green or red; the image is asked with
`node --version` in the sandbox, only then ([the Node version](repository-configuration.md#the-node-version), ORC-532). A dry
run refused before its sandbox (its config, a service, `setup_secrets`) says none.

What the factory cannot tell anything about rejects, and nothing is recorded: the forge or the container engine not answering,
a `setup` that fails or runs over its cap with a registry or the egress proxy not answering in its output (a connection refused
or timed out, curl's and git's plain `Connection timed out` among them, a 502, 503 or 504 in any of the tools' words (`502 Bad
Gateway`, the proxy's answer to a `CONNECT` as curl and git say it, Yarn's `statusCode=502`, undici's `Proxy response (502)`,
curl's `returned error: 502`, npm's `code E502`, wget's and Go's `Bad Gateway` alone), pip's or uv's connection or DNS error, pip's `ProxyError`), even when it then says a
dependency is missing. The proxy's body (`egress proxy: …`) is the same for its refusal (403) and its breakdown (502, as an
upstream that hung up or a TLS cut): beside a 5xx it is a breakdown, otherwise a registry it does not allow. A body naming a cap of the counted reads (`egress proxy: suspicious: …`) is not that: the registry is allowed, the `setup` read too much of it, a `failure` whose detail is the proxy's reason ([the caps](interface-and-security.md#reads-that-move-a-public-counter-orc-370)). The relay refusing is read by its address, whatever the tool's
words: a line that says a connection was refused and names `127.0.0.1:3128` (or `localhost`, `[::1]`, curl's `port 3128`,
urllib3's `port=3128`) is a breakdown, from npm, curl, git, Go, wget, apt or Maven alike; a line that only names the relay
(`HTTPS_PROXY=http://127.0.0.1:3128`) is not. A setup that exited on a variable, or on a service refusing (a connection refused
or timed out on another port of the loopback, by any client: Node's `connect ECONNREFUSED` or `ETIMEDOUT`, Python's `requests`,
`psycopg`, `redis-py` or `asyncpg`, Go's `dial tcp`, Prisma's `Can't reach database server`, MySQL's `Can't connect to MySQL server` (MariaDB's `Can't connect to server on '…'`), its port on the line or not; or libpq's `could not connect to server` with the loopback in its message, as its `Is the server running on host "localhost"` line says it, or the Unix socket of a Postgres client (libpq's, Node's `connect ECONNREFUSED` or `ENOENT`, Go's `dial unix`) or of MySQL's or MariaDB's that they could not reach, local whatever the host), is recorded red as such,
past an installer's retry warning. A connection refused by a host off the loopback is no service: a breakdown in the setup when Node's `ECONNREFUSED`
or pip's `Failed to establish a new connection` says it, a `failure` otherwise. A setup over its cap is a `failure`: a breakdown in its output rejects it, unless a service refusing is there too.
Reading the repository's variables failing (its entry in `factory.yml` not looked up) rejects too, and so does a factory without
sandboxes (`FACTORY_CONTAINER_CLI` and `FACTORY_RUNNER_IMAGE` are required). `sha`, when given, must be a full commit id (a short
sha or a branch name is refused), and `branch` a name git takes for a branch; the daemon's route refuses anything else before git
reads it.

**A commit or a branch nobody merged** (ORC-524) is code nobody reviewed. It runs as the default branch does, with no secret: a
`setup` that declares `setup_secrets` stays refused (ORC-461). Its variables are those its own `.factory/config.yml` declares
under `env`, with the values of `factory.yml`'s `repos[].env`, which holds no secret; `repos[].secrets` are never read. Its
setup's calls to the Claude API are not signed with the factory's token. Its `.factory/config.yml` is checked as a launch would
check it after the merge: a file in a folder, not a link, and branch names that do not collide with the default branch. These
runs go one at a time by project, apart from the default branch's, which they never delay. It is
recorded apart: it does not replace the default branch's last dry run, does not set the `main` maturity card, and neither refuses
nor accepts a ticket.

## What breaks

A dry run is **green** when nothing breaks, **red** otherwise. Each break names its step (`config`, `setup` or `command`), the
command, an excerpt of its output, and a detail line, classified as:

| Kind | Read from | Example |
|---|---|---|
| `dependency` | a dependency missing or too recent: npm, pnpm, Yarn, uv and pip resolution errors, `Cannot find module` of a package (by its npm name, or a path into `node_modules`), `No module named`; in the `setup` only, an installer's 404, `ETARGET`, `ERESOLVE`, a lockfile out of sync, or a registry the egress proxy refuses (a 403, to a `CONNECT` too) | `No matching version found for left-pad@9.9.9` |
| `service` | a service declared under `services` that no sandbox backend provides (step `config`), or a connection refused or timed out on a port of the loopback, whatever the client that says it (but the egress proxy's relay, `3128`) | `connect ECONNREFUSED 127.0.0.1:5432`, `HTTPConnectionPool(host='localhost', port=8000): … Connection refused` |
| `variable` | a variable the code asks for and does not get: one `.factory/config.yml` does not declare under `env`, or one it declares that `factory.yml` gives no value (no entry for the repository there, or none for that name), said apart. Each name of the line is read; a secret declared under `setup_secrets` is never one of them, so a line that names only secrets is no variable's cause. Without the word *variable* in the line, only a name with a `_` counts: `URL is not defined` is a global | `Missing environment variable: STRIPE_KEY` |
| `flaky` | a test that failed, then passed on its rerun. A test on the repository's known flaky list does not count | `src/a.test.ts > races failed, then passed on its rerun` |
| `failure` | anything else: a `.factory/config.yml` refused, a `setup` command over its cap with no breakdown in its output, a test that fails again | its first error line |
| `secret` | a `setup` that `.factory/config.yml` declares `setup_secrets` for (step `config`), which a ticket's `verify` refuses: the secrets named, and why ([below](#a-setup-that-declares-setup_secrets-orc-461)) | `.factory/config.yml declares setup_secrets (NPM_TOKEN) for its setup, and verify does not run such a setup: …` |

The classification reads text: what a tool prints in another form is a `failure`, with its first error line. A build or test
command over its cap is classified by what it printed, as any other. A command that failed on its flaky tests alone has only
`flaky` breaks; one that failed on more has a classified break besides.

The connections of the `setup` go through the egress proxy and its journal, but no run owns them: they are not in a run's
security log.

A flaky test makes the dry run red: the same flake would fail a ticket's `verify`. Put it on the repository's known flaky list
(`factory flaky`) to make it indicative.

## A setup that declares `setup_secrets` (ORC-461)

A ticket's `verify` runs its `setup` on the agent's commit, which is ahead of the default branch: the launch's rule
(`unreviewed`, `src/runtime/launch.ts`) takes that as code nobody reviewed, and a setup on it gets no secret. A repository whose
`setup` needs one (a private registry's token, declared under `setup_secrets`) would pass its setup in the agent's worktree, then
fail every `verify`, after the build. So `verify` refuses such a setup before it runs, and the dry run says it at onboarding:

- the dry run does not run the setup: it is red, with one break of kind `secret` at step `config`, naming the secrets withheld
  and why. It comes after the config's own checks (an unreadable `.factory/config.yml`, a `services` entry no backend
  provides, each a break of its own first) and nothing after it runs, so the breaks of the setup and the commands show only once
  `setup_secrets` is changed. The gate refuses the repository's tickets, with that break in the block's comment;
- the `main` maturity card says it red, its break `` secret in `.factory/config.yml` ``. A card set by a dry run recorded before
  ORC-461 still says `unverifiable: …` until the next dry run on the default branch;
- `factory dry-run` prints it red and exits 1; `factory doctor` warns about it ([CLI](cli.md#factory-doctor-repo));
- on a ticket, `verify` gives no verdict: the check cannot run (`verify.errored`, [preset](preset.md)), and the ticket is
  blocked as the repository's to fix (the Flow's `repo_config`, ORC-493), not as an infrastructure failure: the block's reason
  is the refusal (`Repository configuration to fix: …`, the secrets named, and what to change), never sent to the agent.

A `.factory/config.yml` that declares `setup_secrets` with no setup to run (none of its own, none in the workflow) withholds
nothing and is not refused. To unblock a repository whose setup passes without its secrets, take them out of `setup_secrets`:
the config's blob is in the fingerprint, so the dry run runs again. Giving the secrets to `verify`'s setup on a reviewed commit
needs a definition of what a reviewed commit is there: not yet.

A dry run recorded before ORC-461 as *unverifiable without its secrets* (ORC-453, its `unverified`) no longer holds: the next
delegated ticket runs a new one, red now, before it starts.

## The fingerprint

Each dry run keeps the inputs it ran with:

- `setup`: a SHA-256 of the setup commands it ran;
- `image`: the runner image as configured (`FACTORY_RUNNER_IMAGE`). A tag that moves to another image without changing its name
  is not seen: pin the image by its digest (`…@sha256:…`);
- `lockfiles`: each lockfile at the commit's root, by its git blob id: `package-lock.json`, `pnpm-lock.yaml`, `yarn.lock`,
  `bun.lock`, `deno.lock`, `uv.lock`, `poetry.lock`, `pylock.toml` and `pylock.<name>.toml`, `Cargo.lock`, `go.sum` and the others
  of `isLockfile` (`src/checks/diff-size.ts`): one list with the files `max_diff` does not count;
- `config`: the blob of `.factory/config.yml`, `null` without one (ORC-409): a dry run red on its `env`, its `services` or its
  `commands` runs again once the file is fixed;
- `hash`: a SHA-256 of them all, which the gate compares to decide whether to run it again.

`dryRunFingerprint` computes it from these inputs alone, without running anything.

## The gate of a delegated ticket

Before a ticket's first run (its `intake`, or the job that picks it up on a chain without one), the launch reads the project's
last dry run on the default branch (ORC-409). It reads, on the factory's repository just fetched, the default branch's head and the
fingerprint a dry run would have now: the `setup` of `.factory/config.yml` or the workflow's, the runner image, the lockfiles and
the config's blob.

- **It holds** when its fingerprint is the same, and, when it is red, when it ran on the same commit: a fix of the code on the
  default branch lifts a red dry run once the branch has moved. A green one holds over a branch that moved with the same inputs.
- **Otherwise it runs now**, and the launch waits for it: a project's first delegation runs its first dry run, so a first ticket
  never waits for a dry run nobody started. Two tickets delegated together wait for the same one; red on another commit than the
  one the second ticket's launch read (a fix pushed while it ran), the second runs a new one.
- **Green**, the ticket goes on. **Red**, it is refused before any run (unless another launch took the ticket while it ran): blocked as the repository's to fix (the Flow's `repo_config`
  cause), with a comment that says what breaks, each break with its step, its command and the line that names its cause, and how
  it runs again. A reply resumes the ticket, which goes through the gate again.
- **It cannot run** (the engine, the forge or a registry not answering): the launch fails, as any launch error, and nothing is
  recorded.

No gate without sandboxes, where no dry run can run (the test harness's fake runner), nor for a replayed ticket
([ORC-231](ghost-replay.md)). A ticket already under way is never stopped by a red dry run: the gate is at its first run only.

What the fingerprint does not see (a variable's value in `factory.yml`, its `command_timeout_minutes`, the sandbox's memory limit and the Node heap that
follows it, a registry that refused, a flaky test now on the known
list) needs `factory dry-run <project>` once fixed; the refused tickets then start on a reply.

## Where it is kept

The `dry_runs` table (Postgres, from migration `0016_dry_runs`), one row per dry run, the record whole in `data`.
`Store.lastDryRun(projectId)` reads the last one on the default branch; `Store.lastDryRun(projectId, sha)` reads the last one on
that commit. A dry run on a given commit or branch (its `branch` in the record) is never taken for the default branch's.
