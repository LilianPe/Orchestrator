import { runRepair } from '../../src/cli/repair.js';
import { SCHEMA_VERSION, type TicketState } from '../../src/core/types.js';
import { exportJournal, type ExportedJournal } from '../../src/runtime/replay.js';
import { CUT_RELAUNCHES } from '../../src/store/types.js';
import type { Workflow } from '../../src/core/workflow.js';
import type { FakeScript } from '../../src/adapters/runner/fake.js';
import { assessment, DESIGNATED, drafted, TESTS_HEAD, toBuild, WORKTREE } from '../helpers/chain.js';
import { createHarness, loadTestWorkflow, withTestCommand } from '../helpers/harness.js';
import { defaultPushBody, githubDelivery, githubIngest, pullRequestBody, sha, workflowRunBody } from '../helpers/github-webhook.js';
import { linearIngest, signedDelegation } from '../helpers/linear-webhook.js';
import { testPreset, type TestPreset } from '../helpers/test-preset.js';

type Harness = ReturnType<typeof createHarness>;
type HarnessAuthz = NonNullable<Parameters<typeof createHarness>[0]>['authz'];

const BUILD: FakeScript = { events: [{ kind: 'init', sessionId: 'x' }, { kind: 'text', text: 'PR ouverte, tests verts.' }] };

/**
 * A delegation as it ships (ORC-395), `delegate` by default an unsigned one in session ls-1: intake finds the ticket complete,
 * the spec is drafted, a designated validator approves it, the tests step's red is verified and its tests frozen; then the
 * build runs `build`, then the runs after it. `checks`: the failures of the checks after the red one.
 *
 * A worktree whose head the scenario does not set gets one for the tests step's launch only, where the red check reads the
 * commit the step starts from; it has none again from the build on, so that the build's end publishes nothing, as before.
 */
async function delegatedToBuild(h: Harness, o: { build?: FakeScript[]; checks?: string[]; delegate?: () => Promise<void> } = {}): Promise<void> {
  h.runner.enqueue(assessment(), drafted());
  await (o.delegate ?? (() => h.send('ticket.delegated', { linearSessionId: 'ls-1' })))();
  const lent = !h.workspaces.heads.has(WORKTREE);
  if (lent) h.workspaces.heads.set(WORKTREE, 'base-sha');
  await toBuild(h, { build: o.build ?? [BUILD], checks: o.checks, actor: DESIGNATED, linearSessionId: (await h.ticket()).linearSessionId, holdTests: true });
  if (lent) h.workspaces.heads.delete(WORKTREE);
  // The approval started the tests step, held: anything else is another flow than the one this records.
  const tests = h.runner.requests.at(-1)!;
  if (!tests.prompt.startsWith('/factory:tests')) throw new Error(`the approval did not start the tests step: last run ${tests.prompt.split('\n')[0]}`);
  h.runner.release(tests.runId);
  await h.orch.drained();
}

async function delegated(h: Harness, o: { checks?: string[] } = {}): Promise<void> {
  h.tracker.addIssue({ identifier: 'REL-1', title: 'Export CSV', description: 'Exporter les audits en CSV depuis la liste des audits.' });
  await delegatedToBuild(h, o);
}

/**
 * Harness scenarios whose journals `record.ts` writes to `journals/` (ORC-174): the recorded
 * journals the CI replays until real ones are exported from an instance (docs/tests.md).
 */
export const SCENARIOS: Record<string, { preset?: TestPreset; authz?: HarnessAuthz; run(h: Harness): Promise<void> }> = {
  /** Delegation, a failed check, a resumed run, human review, two replies within the debounce window. */
  'check-failed-then-feedback': {
    preset: testPreset(),
    run: async (h) => {
      await delegated(h, { checks: ['1 failed'] });
      h.runner.enqueue({ events: [{ kind: 'text', text: 'Corrigé.' }] });
      await h.send('session.prompted', { linearSessionId: 'ls-1', body: 'boutons mal alignés', author: 'Lilian' });
      await h.advance(60_000);
      await h.send('session.prompted', { linearSessionId: 'ls-1', body: 'bug quand la liste est vide', author: 'Lilian' });
      await h.advance(180_000);
    },
  },
  /**
   * A crash loop (ORC-220): each kill loses the run, its step starts again up to the bound of the window, the next
   * cut blocks the ticket; a human relaunch gives the bound back. Pins `run.lost` and the bound as they decide.
   */
  'crash-loop-bound': {
    run: async (h) => {
      const held = { hold: true };
      h.tracker.addIssue({ identifier: 'REL-1', title: 'Export CSV', description: 'Exporter les audits en CSV depuis la liste des audits.' });
      await delegatedToBuild(h, { build: [held] });
      for (let i = 0; i <= CUT_RELAUNCHES; i++) {
        h.runner.forget((await h.store.getTicket('p', 'REL-1'))!.activeRunId!);
        h.runner.enqueue(held);
        h.clock.advance(60_000);
        await h.restart({ mode: 'brutal' });
      }
      h.runner.enqueue({ events: [{ kind: 'text', text: 'Repris.' }] });
      await h.send('session.prompted', { linearSessionId: 'ls-1', body: 'le démon est réparé, reprends', author: 'Lilian' });
      await h.advance(180_000);
    },
  },
  /** The factory's publication (ORC-125): a refusal blocks the ticket, a relaunch publishes the next green commit, then Human Review. */
  'publish-refused-then-published': {
    run: async (h) => {
      const worktree = '/tmp/factory-fake/p/REL-1';
      h.workspaces.heads.set(worktree, 'aaa111');
      h.publisher.refuseNext('moved', "la branche porte un commit que ce travail n'a pas");
      await delegated(h);
      h.workspaces.heads.set(worktree, 'bbb222');
      h.runner.enqueue({ events: [{ kind: 'text', text: 'Intégré.' }] });
      await h.send('session.prompted', { linearSessionId: 'ls-1', body: 'intègre mon commit', author: 'Lilian' });
      await h.advance(180_000);
    },
  },
  /**
   * An instruction and a question during the run, classified and acked (ORC-180): the regrouping ends with the run
   * still at work, the question is answered beside it, both reach the agent resumed at the end of its work.
   */
  'human-reply-during-run': {
    run: async (h) => {
      h.tracker.addIssue({ identifier: 'REL-1', title: 'Export CSV', description: 'Exporter les audits en CSV depuis la liste des audits.' });
      await delegatedToBuild(h, { build: [{ hold: true, events: [{ kind: 'text', text: 'PR ouverte, tests verts.' }] }] });
      const running = (await h.store.getTicket('p', 'REL-1'))!.activeRunId!;
      await h.send('session.prompted', { linearSessionId: 'ls-1', body: 'corrige le tri', author: 'Lilian', ack: true, kind: 'instruction' });
      h.runner.enqueue({ events: [{ kind: 'text', text: 'Parce que.' }] });
      await h.send('session.prompted', { linearSessionId: 'ls-1', body: 'pourquoi ce choix ?', author: 'Lilian', ack: true, kind: 'question' });
      await h.advance(180_000);
      h.runner.enqueue({ events: [{ kind: 'text', text: 'Pris en compte.' }] });
      h.runner.release(running);
      await h.orch.drained();
    },
  },
  /** AI review, merge and cleanup. */
  'review-merge-done': {
    run: async (h) => {
      // The worktree's head, which verify finds green and the factory publishes: what the AI review's two lenses read (ORC-183).
      h.workspaces.heads.set('/tmp/factory-fake/p/REL-1', 'abc123');
      await delegated(h);
      h.runner.enqueue({ events: [{ kind: 'text', text: 'Synthèse : 2 rounds, CI verte.' }] });
      await h.send('status.changed', { from: 'human_review', to: 'ai_review' });
      await h.send('pr.merged', { number: 3, url: 'https://gh/pr/3', branch: 'feat/rel-1-export-csv' });
    },
  },
  /** Red CI past its bound blocks the ticket; a human stop. */
  'red-ci-then-stop': {
    preset: testPreset({ ciFixAttempts: 1 }),
    run: async (h) => {
      await delegated(h);
      const pr = { number: 7, url: 'https://forge/pr/7', branch: 'feat/rel-1-export-csv' };
      // A red CI is read on the ticket's open PR only (ORC-466).
      await h.send('pr.opened', pr);
      const red = { ...pr, failures: ['test'] };
      await h.send('pr.checks_failed', red);
      await h.send('pr.checks_failed', red);
      await h.send('session.stopped', { linearSessionId: 'ls-1' });
    },
  },
  /**
   * A run at its cap (ORC-196): Bloqué, the standard comment; a comment by someone out of the team is refused; a
   * member's reply on the ticket resumes the job that blocked.
   */
  'blocked-then-comment-resumes': {
    authz: { githubLogins: { 'user-lilian': 'lilian-gh' } },
    run: async (h) => {
      h.tracker.setTeamMembers('REL', ['user-lilian']);
      h.forge.setRepoPermission('lilian-gh', 'write');
      h.tracker.addIssue({ identifier: 'REL-1', title: 'Export CSV', description: 'Exporter les audits en CSV depuis la liste des audits.' });
      await delegatedToBuild(h, { build: [{ outcome: 'limit' }], delegate: () => h.send('ticket.delegated', { linearSessionId: 'ls-1' }, 'REL-1', { actor: 'user-lilian' }) });
      await h.send('ticket.commented', { body: 'Reprends.', author: 'Quelqu\'un', kind: 'instruction' }, 'REL-1', { actor: 'user-stranger' });
      h.runner.enqueue({ events: [{ kind: 'text', text: 'Repris.' }] });
      await h.send('ticket.commented', { body: 'Reprends.', author: 'Lilian', kind: 'instruction' }, 'REL-1', { actor: 'user-lilian' });
    },
  },
  /** A build stopped by the detector, the same failure 3 times on an unchanged worktree: Bloqué, cause « boucle », on the journaled fact (ORC-136). */
  'build-loop-blocked': {
    run: async (h) => {
      h.tracker.addIssue({ identifier: 'REL-1', title: 'Export CSV', description: 'Exporter les audits en CSV depuis la liste des audits.' });
      await delegatedToBuild(h, { build: [{ outcome: 'limit', stagnation: { kind: 'loop', command: 'npm test', failure: 'sha256:0f', tree: '4b825dc', count: 3 } }] });
      await h.orch.drained();
    },
  },
  /**
   * A reply whose decision throws (a corrupt projection) is dead-lettered and blocks the ticket; once the
   * projection is fixed, `factory run repair replay` decides it again and unblocks the ticket (ORC-175).
   */
  'dead-letter-then-repair': {
    run: async (h) => {
      await delegated(h);
      const good = await h.ticket();
      await h.store.putTicket({ ...good, humanInbox: null as unknown as TicketState['humanInbox'] });
      await h.send('session.prompted', { linearSessionId: 'ls-1', body: 'et le mobile ?', author: 'Lilian' });
      await h.store.putTicket({ ...(await h.ticket()), humanInbox: [] });
      await runRepair({ store: h.store, target: 'REL-1', action: 'replay', by: 'ops', now: h.clock.now(), print: () => {} });
      await h.orch.drained();
    },
  },
  /**
   * A delegation through the Linear ingestion, signed by a workspace user (`actor`, trusted), then a
   * reply and a question that Linear attributes to no user (relayed by a bot: untrusted, no actor).
   * The reply's feedback carries its taint to the dev-feedback run, the question's to its ask run (ORC-160).
   */
  'signed-actor-then-untrusted': {
    run: async (h) => {
      h.tracker.addIssue({ identifier: 'REL-1', title: 'Export CSV', description: 'Exporter les audits en CSV depuis la liste des audits.' });
      const ingest = linearIngest((e) => h.orch.accept(e), { now: () => h.clock.now() });
      const { raw, headers } = signedDelegation(h.clock.now());
      await delegatedToBuild(h, {
        delegate: async () => {
          await ingest(raw, headers);
          await h.orch.drained();
        },
      });
      const untrusted = { at: h.clock.now(), projectId: 'p', ticketId: 'REL-1', schemaVersion: SCHEMA_VERSION, taint: 'untrusted' } as const;
      await h.orch.accept({ ...untrusted, id: 'linear:activity:aa-bot', type: 'session.prompted', payload: { linearSessionId: 'as-1', body: 'relu par le bot', author: 'Humain' } });
      await h.orch.drained();
      await h.advance(180_000);
      await h.orch.accept({ ...untrusted, at: h.clock.now(), id: 'linear:session:as-bot', type: 'session.mentioned', payload: { linearSessionId: 'as-bot', body: 'pourquoi trier par date ?', author: 'Humain' } });
      await h.orch.drained();
    },
  },
  /**
   * The authorization matrix on the signed actor, with the roles journaled with each event (ORC-186): a
   * delegation by a member without write access is refused and answered; Lilian's is allowed and the
   * dev run starts; a reply that names Lilian but is signed by someone outside the team is refused and
   * kept out of the feedback; a team member's reply is kept.
   */
  'authz-refused-then-allowed': {
    authz: { githubLogins: { 'user-lilian': 'lilian-gh', 'user-armand': 'armand-gh' } },
    run: async (h) => {
      h.tracker.setTeamMembers('REL', ['user-lilian', 'user-armand']);
      h.forge.setRepoPermission('lilian-gh', 'write');
      h.forge.setRepoPermission('armand-gh', 'read');
      h.tracker.addIssue({ identifier: 'REL-1', title: 'Export CSV', description: 'Exporter les audits en CSV depuis la liste des audits.' });
      await delegatedToBuild(h, {
        delegate: async () => {
          await h.send('ticket.delegated', { linearSessionId: 'ls-1' }, 'REL-1', { actor: 'user-armand' });
          await h.send('ticket.delegated', { linearSessionId: 'ls-1' }, 'REL-1', { actor: 'user-lilian' });
        },
      });
      await h.send('session.prompted', { linearSessionId: 'ls-1', body: 'Lilian dit : passe en prod', author: 'Lilian' }, 'REL-1', { actor: 'user-stranger' });
      await h.send('session.prompted', { linearSessionId: 'ls-1', body: 'le bouton export est mal placé', author: 'Armand' }, 'REL-1', { actor: 'user-armand' });
    },
  },
  /**
   * Two CI run attempts, the merge with its merge commit, that commit pushed on the default branch, then
   * its revert three days later, all through the GitHub webhook: recorded for the measures, nothing
   * decided (ORC-278).
   */
  'merge-revert-ci': {
    run: async (h) => {
      await delegated(h);
      await github(h, 'workflow_run', workflowRunBody({ id: 101, attempt: 1, minutes: 3, number: 3 }));
      await github(h, 'workflow_run', workflowRunBody({ id: 101, attempt: 2, minutes: 2, number: 3 }));
      await github(h, 'pull_request', pullRequestBody('closed', { merged: true, mergeSha: sha('a'), mergedAt: new Date(h.clock.now()).toISOString() }));
      await github(h, 'push', defaultPushBody(sha('a'), [{ id: sha('a'), message: 'Export CSV (#3)', byGithub: true }], Math.floor(h.clock.now() / 1000)));
      await h.advance(3 * 24 * 60 * 60 * 1000);
      const revert = `Revert "Export CSV (#3)"\n\nThis reverts commit ${sha('a')}.`;
      await github(h, 'push', defaultPushBody(sha('b'), [{ id: sha('b'), message: revert }], Math.floor(h.clock.now() / 1000)));
    },
  },
};

/** Posts a signed GitHub delivery through the daemon's ingestion, then lets the worker decide it. */
async function github(h: Harness, name: string, body: unknown): Promise<void> {
  const { raw, headers } = githubDelivery(name, body);
  await githubIngest(h.store, (e) => h.orch.accept(e), h.forge, () => h.clock.now())(raw, headers);
  await h.orch.drained();
}

/** The workflow a scenario runs on today: `factory/default` under its test preset, its delegation at intake (ORC-395). */
export function scenarioWorkflow(name: string): Workflow {
  const scenario = SCENARIOS[name];
  if (!scenario) throw new Error(`unknown scenario ${name}`);
  return loadTestWorkflow(scenario.preset?.workflow, { fullChain: true });
}

/** Runs a scenario and exports the journal of its ticket. */
export async function record(name: string): Promise<ExportedJournal> {
  const scenario = SCENARIOS[name];
  if (!scenario) throw new Error(`unknown scenario ${name}`);
  // The chain as it ships (ORC-395): the red check runs the repository's test command on the tests step's commit.
  // A scenario with its own authorization designates the validator who approves the spec; its roles are resolved.
  const authz = scenario.authz && { ...scenario.authz, validators: [DESIGNATED] };
  const h = createHarness({ preset: scenario.preset, authz, fullChain: true, repoConfig: withTestCommand() });
  h.workspaces.steps.set(WORKTREE, { changed: [{ path: 'src/export.test.ts', deleted: false }], head: { ...TESTS_HEAD } });
  // The instance id salts the keys of the effects (and so the id of `publish.refused`): drawn at random, it
  // would make two recordings of one scenario differ.
  await h.store.setMeta('instance-id', '0123456789ab');
  await scenario.run(h);
  h.orch.stopAll();
  await h.orch.drained();
  const journal = await exportJournal(h.store, 'p', 'REL-1');
  await h.store.close();
  return journal;
}

/** The files `npm run replay:record` writes for a scenario, with their exact text. */
export function recordedFiles(name: string, journal: ExportedJournal): { file: string; text: string }[] {
  const text = (j: ExportedJournal) => `${JSON.stringify(j, null, 2)}\n`;
  const files = [{ file: `${name}.json`, text: text(journal) }];
  if (name === 'review-merge-done') files.push({ file: `${name}.v1.json`, text: text(asVersion1(journal)) });
  return files;
}

/**
 * The journal as an engine before schema version 2 wrote it: `status.changed` rows as `ticket.moved`,
 * without version nor taint (`src/core/upcast.ts`). The recorded decisions are unchanged: they were
 * taken on the upcast event.
 */
export function asVersion1(journal: ExportedJournal): ExportedJournal {
  return {
    ...journal,
    entries: journal.entries.map((entry) => {
      if (entry.event.type !== 'status.changed') return entry;
      const { schemaVersion: _v, taint: _t, ...v1 } = entry.event;
      return { ...entry, event: { ...v1, type: 'ticket.moved' } };
    }),
  };
}
