import { describe, expect, it } from 'vitest';
import { LinearApi, type FetchLike } from './api.js';
import { IssueNotFoundError } from '../types.js';
import { Q } from './queries.js';
import { effectUuid, isFactoryCommentId, LinearTracker } from './tracker.js';
import { FACTORY_LABELS } from '../../../core/engine.js';
import { defaultWorkflow } from '../../../presets/workflow.js';

type Handler = (vars: Record<string, any>) => unknown;

function fakeLinear(handlers: Record<string, Handler>) {
  const calls: { op: string; vars: Record<string, any> }[] = [];
  const fetchImpl: FetchLike = async (_url, init) => {
    const { query, variables } = JSON.parse(init.body) as { query: string; variables: Record<string, any> };
    const op = /^(?:query|mutation)\s+(\w+)/.exec(query.trim())![1]!;
    calls.push({ op, vars: variables });
    const h = handlers[op];
    if (!h) return { ok: true, status: 200, json: async () => ({ errors: [{ message: `no handler for ${op}` }] }) };
    return { ok: true, status: 200, json: async () => ({ data: h(variables) }) };
  };
  return { api: new LinearApi(async () => 'tok', fetchImpl), calls };
}

/** The issue's `updatedAt` after a write, as Linear answers `issueUpdate`. */
const UPDATED = '2026-11-14T10:00:00.000Z';
/** A GraphQL connection page: `next` is the cursor of the page after it, `null` on the last one. */
const conn = <N>(nodes: N[], next: string | null = null) => ({ nodes, pageInfo: { hasNextPage: next !== null, endCursor: next } });
const node = {
  id: 'uuid-1', identifier: 'REL-1', title: 'Export', description: 'Desc', url: 'https://linear.app/x/REL-1', priority: 2,
  createdAt: '2026-10-10T08:00:00.000Z', state: { id: 's-todo', name: 'Todo', type: 'unstarted' },
  labels: conn([{ id: 'l1', name: 'bug' }]), inverseRelations: conn([]), delegate: { id: 'app-1' }, team: { id: 't-1', key: 'REL' },
};
const states = { workflowStates: conn([
  { id: 's-todo', name: 'Todo', type: 'unstarted', position: 0 },
  { id: 's-dev', name: 'In Progress', type: 'started', position: 1 },
]) };

describe('LinearTracker', () => {
  it('writes the whole plan of a session, as Linear replaces it at each update (ORC-171)', async () => {
    const { api, calls } = fakeLinear({ SessionUpdate: () => ({ agentSessionUpdate: { success: true } }) });
    const plan = [{ content: 'Understand', status: 'inProgress' }, { content: 'Build', status: 'pending' }] as never;
    await new LinearTracker(api, 'app-1').setSessionPlan('as-1', plan);
    expect(calls.at(-1)?.vars).toEqual({ id: 'as-1', input: { plan } });
  });

  it("searches the team it is given alone, and keeps no hit of another team Linear would answer all the same (ORC-349)", async () => {
    const hit = (identifier: string) => ({ identifier, title: 'Export', url: `https://linear.app/x/${identifier}`, state: { name: 'Todo' } });
    const { api, calls } = fakeLinear({ Search: () => ({ searchIssues: { nodes: [hit('REL-1'), hit('HR-7'), hit('RELX-2')] } }) });
    const hits = await new LinearTracker(api, 'app-1').search('export', 'REL');
    expect(calls.at(-1)?.vars).toEqual({ term: 'export', teamKey: 'REL' });
    expect(hits.map((h) => h.identifier)).toEqual(['REL-1']);
  });

  it('maps an issue', async () => {
    const { api } = fakeLinear({ Issue: () => ({ issue: node }) });
    expect(await new LinearTracker(api, 'app-1').getIssue('REL-1')).toEqual({
      identifier: 'REL-1', title: 'Export', description: 'Desc', url: 'https://linear.app/x/REL-1', stateName: 'Todo', stateType: 'unstarted',
      labels: ['bug'], delegateId: 'app-1', teamKey: 'REL', priority: 2, createdAt: Date.parse('2026-10-10T08:00:00.000Z'), blockedBy: [],
    });
  });

  it('reads the thread of an issue and of its related ones, both ways, each dated, a ticket related twice read once (ORC-376)', async () => {
    const dated = (identifier: string, comments: { body: string; createdAt: string }[] = []) => ({
      identifier, title: `T ${identifier}`, description: null, createdAt: '2026-10-01T08:00:00.000Z', comments: { nodes: comments },
    });
    const issue = {
      ...dated('REL-1', [{ body: 'Which format?', createdAt: '2026-10-02T08:00:00.000Z' }]), trashed: null,
      relations: { nodes: [{ relatedIssue: dated('REL-2', [{ body: 'Done in #12', createdAt: '2026-10-03T08:00:00.000Z' }]) }, { relatedIssue: dated('REL-3') }] },
      inverseRelations: { nodes: [{ issue: dated('REL-3') }, { issue: null }] },
    };
    const { api, calls } = fakeLinear({ IssueHistory: () => ({ issue }) });
    const h = await new LinearTracker(api, 'app-1').history('REL-1');
    expect(calls.at(-1)?.vars).toEqual({ id: 'REL-1' });
    expect(h.issue).toEqual({ identifier: 'REL-1', title: 'T REL-1', description: '', createdAt: Date.parse('2026-10-01T08:00:00.000Z'), comments: [{ body: 'Which format?', createdAt: Date.parse('2026-10-02T08:00:00.000Z') }] });
    expect(h.linked.map((l) => l.identifier)).toEqual(['REL-2', 'REL-3']);
    expect(h.linked[0]!.comments).toEqual([{ body: 'Done in #12', createdAt: Date.parse('2026-10-03T08:00:00.000Z') }]);
    const trashed = fakeLinear({ IssueHistory: () => ({ issue: { ...issue, trashed: true } }) });
    await expect(new LinearTracker(trashed.api, 'app-1').history('REL-1')).rejects.toBeInstanceOf(IssueNotFoundError);
  });

  it('reads who created the issue, the requester the after_merge step mentions by their profile (ORC-197)', async () => {
    const creator = { id: 'u-1', name: 'Lilian', url: 'https://linear.app/x/profiles/lilian' };
    const { api } = fakeLinear({ Issue: () => ({ issue: { ...node, creator } }) });
    expect((await new LinearTracker(api, 'app-1').getIssue('REL-1')).creator).toEqual(creator);
    expect(Q.issue).toContain('creator { id name url }');
    // Not in the paged list of delegated tickets, which reads 100 issues a page under Linear's cost bound.
    expect(Q.delegated).not.toContain('creator');
    // Created by an integration, or a user since deleted: no one to mention.
    const none = fakeLinear({ Issue: () => ({ issue: { ...node, creator: null } }) });
    expect(await new LinearTracker(none.api, 'app-1').getIssue('REL-1')).not.toHaveProperty('creator');
  });

  it("reads the documents attached to an issue, every page, oldest first, the factory's own and the trashed ones left out (ORC-508)", async () => {
    const doc = (title: string, day: number, over: object = {}) => ({ title, content: `about ${title}`, createdAt: `2026-10-0${day}T08:00:00.000Z`, trashed: null, creator: { id: 'u-1' }, ...over });
    const { api, calls } = fakeLinear({
      IssueDocuments: (v) => ({ issue: { documents: v['after'] === null
        ? conn([doc('Notes', 3, { content: null, creator: null }), doc('Spec', 2, { creator: { id: 'app-1' } }), doc('Old', 1, { trashed: true })], 'd-next')
        : conn([doc('Design', 1)]) } }),
    });
    expect(await new LinearTracker(api, 'app-1').attachedDocuments('REL-1')).toEqual([
      { title: 'Design', content: 'about Design' },
      { title: 'Notes', content: '' },
    ]);
    expect(calls.map((c) => c.vars)).toEqual([{ id: 'REL-1', after: null }, { id: 'REL-1', after: 'd-next' }]);
    // Read for one ticket, apart: the paged list of delegated tickets stays under Linear's cost bound.
    expect(Q.delegated).not.toContain('documents');
    expect(Q.issue).not.toContain('documents');
    const cut = fakeLinear({ IssueDocuments: () => ({ issue: { documents: { nodes: [], pageInfo: { hasNextPage: true, endCursor: null } } } }) });
    await expect(new LinearTracker(cut.api, 'app-1').attachedDocuments('REL-1')).rejects.toThrow(/the documents of REL-1: more pages, but no cursor/);
  });

  it('reads the comments and the links of an issue, every page: comments oldest first, links latest first (ORC-541)', async () => {
    const comment = (body: string, day: number, who: object) => ({ body, createdAt: `2026-10-0${day}T08:00:00.000Z`, user: null, botActor: null, externalUser: null, ...who });
    const link = (url: string, day: number) => ({ url, createdAt: `2026-10-0${day}T08:00:00.000Z` });
    const { api } = fakeLinear({
      IssueComments: (v) => ({ issue: { comments: v['after'] === null ? conn([comment('b', 2, { botActor: { name: 'GitHub' } })], 'c-next') : conn([comment('a', 1, { user: { name: 'Camille' } })]) } }),
      IssueLinks: (v) => ({ issue: { attachments: v['after'] === null ? conn([link('https://x/1', 1)], 'l-next') : conn([link('https://x/2', 2)]) } }),
    });
    const tracker = new LinearTracker(api, 'app-1');
    expect(await tracker.thread('REL-1')).toEqual([
      { author: 'Camille', body: 'a', createdAt: Date.parse('2026-10-01T08:00:00.000Z') },
      { author: 'GitHub', body: 'b', createdAt: Date.parse('2026-10-02T08:00:00.000Z'), external: true },
    ]);
    expect(await tracker.links('REL-1')).toEqual(['https://x/2', 'https://x/1']);
  });

  it("reads the tickets an issue is « blocked by », every page of its relations, the other kinds left out (ORC-363)", async () => {
    const rel = (type: string, identifier: string, state: { name: string; type: string }) => ({ type, issue: { identifier, state } });
    const { api, calls } = fakeLinear({
      Issue: () => ({ issue: { ...node, inverseRelations: conn([
        rel('blocks', 'REL-2', { name: 'In Progress', type: 'started' }), rel('related', 'REL-3', { name: 'Todo', type: 'unstarted' }),
        // One Linear will not show, one in the trash: neither holds the ticket back.
        { type: 'blocks', issue: null }, { type: 'blocks', issue: { identifier: 'REL-5', trashed: true, state: { name: 'Todo', type: 'unstarted' } } },
      ], 'r-next') } }),
      Delegated: () => ({ issues: conn([{ ...node, inverseRelations: conn([rel('blocks', 'OPS-9', { name: 'Done', type: 'completed' })]) }]) }),
      IssueRelations: () => ({ issue: { inverseRelations: conn([rel('blocks', 'REL-4', { name: 'Done', type: 'completed' })]) } }),
    });
    const t = new LinearTracker(api, 'app-1');
    expect((await t.getIssue('REL-1')).blockedBy).toEqual([
      { identifier: 'REL-2', stateName: 'In Progress', stateType: 'started' },
      { identifier: 'REL-4', stateName: 'Done', stateType: 'completed' },
    ]);
    expect(calls.at(-1)).toEqual({ op: 'IssueRelations', vars: { id: 'uuid-1', after: 'r-next' } });
    expect((await t.listDelegated('REL'))[0]!.blockedBy).toEqual([{ identifier: 'OPS-9', stateName: 'Done', stateType: 'completed' }]);
    // Says more follow without a cursor: never read as complete, or a blocker past the page would be missed.
    const cut = fakeLinear({ Issue: () => ({ issue: { ...node, inverseRelations: { nodes: [], pageInfo: { hasNextPage: true, endCursor: null } } } }) });
    await expect(new LinearTracker(cut.api, 'app-1').getIssue('REL-1')).rejects.toThrow(/the relations of REL-1: more pages, but no cursor/);
  });

  it('a write reads no page of relations past the first: it needs the labels only (ORC-363)', async () => {
    const { api, calls } = fakeLinear({
      Issue: () => ({ issue: { ...node, inverseRelations: conn([], 'r-next') } }),
      IssueUpdate: () => ({ issueUpdate: { success: true, issue: { updatedAt: UPDATED } } }),
    });
    await new LinearTracker(api, 'app-1').setLabels('REL-1', [], ['bug']);
    expect(calls.map((c) => c.op)).not.toContain('IssueRelations');
  });

  it('tells an issue Linear does not have from a read error', async () => {
    const answering = (errors: unknown[]): LinearApi =>
      new LinearApi(async () => 'tok', async () => ({ ok: true, status: 200, json: async () => ({ data: null, errors }) }));
    // What Linear answers for an unknown or deleted issue: an error, not `issue: null`.
    const notFound = { message: 'Entity not found: Issue', path: ['issue'], extensions: { type: 'invalid input', userPresentableMessage: 'Could not find referenced Issue.' } };
    await expect(new LinearTracker(answering([notFound]), 'app-1').getIssue('REL-9')).rejects.toBeInstanceOf(IssueNotFoundError);
    // Read on its fields, not its words (ORC-348): the same refusal in other words is the same answer.
    const reworded = { ...notFound, message: 'No such issue', extensions: { type: 'invalid input', userPresentableMessage: 'Issue missing.' } };
    await expect(new LinearTracker(answering([reworded]), 'app-1').getIssue('REL-9')).rejects.toBeInstanceOf(IssueNotFoundError);
    // A refusal below the issue, or the words without the fields, is no answer about the issue.
    const below = new LinearTracker(answering([{ ...notFound, path: ['issue', 'team'] }]), 'app-1').getIssue('REL-9');
    await expect(below).rejects.not.toBeInstanceOf(IssueNotFoundError);
    const words = new LinearTracker(answering([{ message: 'Entity not found: Issue' }]), 'app-1').getIssue('REL-9');
    await expect(words).rejects.not.toBeInstanceOf(IssueNotFoundError);
    const { api } = fakeLinear({ Issue: () => ({ issue: null }) });
    await expect(new LinearTracker(api, 'app-1').getIssue('REL-9')).rejects.toBeInstanceOf(IssueNotFoundError);
    const other = new LinearTracker(answering([{ message: 'Rate limit exceeded' }]), 'app-1').getIssue('REL-9');
    await expect(other).rejects.toThrow('Rate limit exceeded');
    await expect(other).rejects.not.toBeInstanceOf(IssueNotFoundError);
    // An error about another entity than the issue is a read error too.
    const team = new LinearTracker(answering([{ message: 'Entity not found: Team' }]), 'app-1').getIssue('REL-9');
    await expect(team).rejects.not.toBeInstanceOf(IssueNotFoundError);
  });

  it('lists no issue in the trash among the delegated ones', async () => {
    const { api } = fakeLinear({ Delegated: () => ({ issues: conn([node, { ...node, id: 'uuid-2', identifier: 'REL-2', trashed: true }]) }) });
    expect((await new LinearTracker(api, 'app-1').listDelegated('REL')).map((i) => i.identifier)).toEqual(['REL-1']);
  });

  it('takes an issue in the trash (deleted, kept 30 days by Linear) for one it does not have', async () => {
    const { api } = fakeLinear({ Issue: () => ({ issue: { ...node, trashed: true } }) });
    await expect(new LinearTracker(api, 'app-1').getIssue('REL-1')).rejects.toBeInstanceOf(IssueNotFoundError);
  });

  it('reads the active members of a team, every page (ORC-186)', async () => {
    const page = (ids: [string, boolean][], next: string | null) => ({
      teams: { nodes: [{ members: conn(ids.map(([id, active]) => ({ id, active })), next) }] },
    });
    const { api, calls } = fakeLinear({
      TeamMembers: (v) => (v['after'] === null ? page([['u-1', true], ['u-gone', false]], 'c1') : page([['u-2', true]], null)),
    });
    expect(await new LinearTracker(api, 'app-1').teamMembers('REL')).toEqual(['u-1', 'u-2']);
    expect(calls.map((c) => c.vars)).toEqual([{ key: 'REL', after: null }, { key: 'REL', after: 'c1' }]);
  });

  it('fails on an unknown team rather than give it no member', async () => {
    const { api } = fakeLinear({ TeamMembers: () => ({ teams: { nodes: [] } }) });
    await expect(new LinearTracker(api, 'app-1').teamMembers('NOPE')).rejects.toThrow('Linear team not found: NOPE');
  });

  it('never reads the members as complete when Linear says more follow without a cursor (ORC-347)', async () => {
    const { api } = fakeLinear({
      TeamMembers: () => ({ teams: { nodes: [{ members: { nodes: [{ id: 'u-1', active: true }], pageInfo: { hasNextPage: true, endCursor: null } } }] } }),
    });
    await expect(new LinearTracker(api, 'app-1').teamMembers('REL')).rejects.toThrow(/never read as complete/);
  });

  it("reads an issue's labels past Linear's page of them, for a ticket read alone or listed (ORC-347)", async () => {
    const { api, calls } = fakeLinear({
      Issue: () => ({ issue: { ...node, labels: conn([{ id: 'l1', name: 'bug' }], 'l-next') } }),
      Delegated: () => ({ issues: conn([{ ...node, labels: conn([{ id: 'l1', name: 'bug' }], 'l-next') }]) }),
      IssueLabels: () => ({ issue: { labels: conn([{ id: 'l51', name: 'repo:api' }]) } }),
    });
    const t = new LinearTracker(api, 'app-1');
    expect((await t.getIssue('REL-1')).labels).toEqual(['bug', 'repo:api']);
    expect(calls.at(-1)).toEqual({ op: 'IssueLabels', vars: { id: 'uuid-1', after: 'l-next' } });
    expect((await t.listDelegated('REL'))[0]!.labels).toEqual(['bug', 'repo:api']);
    // Says more follow without a cursor: never read as complete.
    const cut = fakeLinear({ Issue: () => ({ issue: { ...node, labels: { ...node.labels, pageInfo: { hasNextPage: true, endCursor: null } } } }) });
    await expect(new LinearTracker(cut.api, 'app-1').getIssue('REL-1')).rejects.toThrow(/the labels of REL-1: more pages, but no cursor/);
  });

  it('lists the delegated tickets of every page, not the first 100 (ORC-347)', async () => {
    const { api, calls } = fakeLinear({
      Delegated: (v) => (!v['after'] ? { issues: conn([node], 'c1') } : { issues: conn([{ ...node, id: 'uuid-3', identifier: 'REL-3' }]) }),
    });
    expect((await new LinearTracker(api, 'app-1').listDelegated('REL')).map((i) => i.identifier)).toEqual(['REL-1', 'REL-3']);
    expect(calls.map((c) => c.vars)).toEqual([
      { teamKey: 'REL', appUserId: 'app-1', after: null },
      { teamKey: 'REL', appUserId: 'app-1', after: 'c1' },
    ]);
  });

  it('finds a team label or a state past the first page, and creates no duplicate of it (ORC-347)', async () => {
    const { api, calls } = fakeLinear({
      Issue: () => ({ issue: node }),
      TeamLabels: (v) => (!v['after'] ? { issueLabels: conn([{ id: 'l1', name: 'bug' }], 'l-next') } : { issueLabels: conn([{ id: 'l-251', name: 'agent:stop' }]) }),
      TeamStates: (v) => (!v['after'] ? { workflowStates: conn(states.workflowStates.nodes, 's-next') } : { workflowStates: conn([{ id: 's-done', name: 'Done', type: 'completed', position: 2 }]) }),
      IssueUpdate: () => ({ issueUpdate: { success: true, issue: { updatedAt: UPDATED } } }),
    });
    const t = new LinearTracker(api, 'app-1');
    await t.setLabels('REL-1', ['agent:stop'], []);
    expect(calls.map((c) => c.op)).not.toContain('LabelCreate');
    expect(calls.at(-1)).toEqual({ op: 'IssueUpdate', vars: { id: 'uuid-1', input: { addedLabelIds: ['l-251'], removedLabelIds: [] } } });
    await t.moveTo('REL-1', 'Done');
    expect(calls.at(-1)).toEqual({ op: 'IssueUpdate', vars: { id: 'uuid-1', input: { stateId: 's-done' } } });
  });

  it('moves by state name', async () => {
    const { api, calls } = fakeLinear({ Issue: () => ({ issue: node }), TeamStates: () => states, IssueUpdate: () => ({ issueUpdate: { success: true, issue: { updatedAt: UPDATED } } }) });
    await new LinearTracker(api, 'app-1').moveTo('REL-1', 'In Progress');
    expect(calls.at(-1)).toEqual({ op: 'IssueUpdate', vars: { id: 'uuid-1', input: { stateId: 's-dev' } } });
  });

  it('fails clearly on an unknown state', async () => {
    const { api } = fakeLinear({ Issue: () => ({ issue: node }), TeamStates: () => states });
    await expect(new LinearTracker(api, 'app-1').moveTo('REL-1', 'Nope')).rejects.toThrow('Linear status not found: "Nope" (team REL)');
  });

  it('posts activities with ephemeral flag and action content', async () => {
    const { api, calls } = fakeLinear({ ActivityCreate: () => ({ agentActivityCreate: { success: true } }) });
    const t = new LinearTracker(api, 'app-1');
    await t.activity('as-1', { type: 'action', action: 'Bash', parameter: 'npm test', ephemeral: true });
    await t.activity('as-1', { type: 'response', body: 'Fini' });
    expect(calls.map((c) => c.vars)).toEqual([
      { input: { agentSessionId: 'as-1', content: { type: 'action', action: 'Bash', parameter: 'npm test' }, ephemeral: true } },
      { input: { agentSessionId: 'as-1', content: { type: 'response', body: 'Fini' } } },
    ]);
  });

  it('posts an elicitation with options as a select signal, each option its own label and value (ORC-210)', async () => {
    const { api, calls } = fakeLinear({ ActivityCreate: () => ({ agentActivityCreate: { success: true } }) });
    const t = new LinearTracker(api, 'app-1');
    await t.activity('as-1', { type: 'elicitation', body: 'CSV or XLSX?', options: ['CSV', 'XLSX'] });
    await t.activity('as-1', { type: 'elicitation', body: 'Which page?' });
    expect(calls.map((c) => c.vars)).toEqual([
      {
        input: {
          agentSessionId: 'as-1',
          content: { type: 'elicitation', body: 'CSV or XLSX?' },
          signal: 'select',
          signalMetadata: { options: [{ label: 'CSV', value: 'CSV' }, { label: 'XLSX', value: 'XLSX' }] },
        },
      },
      { input: { agentSessionId: 'as-1', content: { type: 'elicitation', body: 'Which page?' } } },
    ]);
  });

  it('creates missing labels when adding them', async () => {
    const { api, calls } = fakeLinear({
      Issue: () => ({ issue: node }),
      TeamLabels: () => ({ issueLabels: conn([{ id: 'l1', name: 'bug' }]) }),
      Team: () => ({ teams: { nodes: [{ id: 't-1', key: 'REL', name: 'Factory' }] } }),
      LabelCreate: (v) => ({ issueLabelCreate: { success: true, issueLabel: { id: 'l2', name: v.input.name } } }),
      IssueUpdate: () => ({ issueUpdate: { success: true, issue: { updatedAt: UPDATED } } }),
    });
    await new LinearTracker(api, 'app-1').setLabels('REL-1', ['agent:stop'], ['bug']);
    expect(calls.find((c) => c.op === 'LabelCreate')!.vars).toEqual({ input: { name: 'agent:stop', teamId: 't-1', color: '#26b5ce' } });
    expect(calls.at(-1)!.vars).toEqual({ id: 'uuid-1', input: { addedLabelIds: ['l2'], removedLabelIds: ['l1'] } });
  });

  it('writes nothing when the labels already read as asked (a replayed effect, ORC-162)', async () => {
    const { api, calls } = fakeLinear({
      Issue: () => ({ issue: { ...node, labels: conn([{ id: 'l1', name: 'bug' }, { id: 'l2', name: 'agent:pris' }]) } }),
      TeamLabels: () => ({ issueLabels: conn([{ id: 'l1', name: 'bug' }, { id: 'l2', name: 'agent:pris' }]) }),
      IssueUpdate: () => ({ issueUpdate: { success: true, issue: { updatedAt: UPDATED } } }),
    });
    const t = new LinearTracker(api, 'app-1');
    await t.setLabels('REL-1', ['agent:pris'], ['agent:attente']);
    expect(calls.map((c) => c.op)).toEqual(['Issue']);
    await t.setLabels('REL-1', ['agent:pris'], ['bug']);
    expect(calls.at(-1)).toEqual({ op: 'IssueUpdate', vars: { id: 'uuid-1', input: { addedLabelIds: [], removedLabelIds: ['l1'] } } });
  });

  it('takes off the other labels of the group of a label it adds, once (ORC-160)', async () => {
    const group = { id: 'g-prio' };
    let onIssue = [{ id: 'l1', name: 'bug' }, { id: 'l-low', name: 'prio:basse', parent: group }];
    const { api, calls } = fakeLinear({
      Issue: () => ({ issue: { ...node, labels: conn(onIssue) } }),
      TeamLabels: () => ({ issueLabels: conn([{ id: 'l1', name: 'bug' }, { id: 'l-low', name: 'prio:basse', parent: group }, { id: 'l-high', name: 'prio:haute', parent: group }]) }),
      IssueUpdate: () => ({ issueUpdate: { success: true, issue: { updatedAt: UPDATED } } }),
    });
    const t = new LinearTracker(api, 'app-1');
    // What it set and took off, the group's other label included, at the issue's version after it: what the factory then knows (ORC-346).
    expect(await t.setLabels('REL-1', ['prio:haute'], [])).toEqual({ added: ['prio:haute'], removed: ['prio:basse'], at: Date.parse(UPDATED) });
    expect(calls.at(-1)).toEqual({ op: 'IssueUpdate', vars: { id: 'uuid-1', input: { addedLabelIds: ['l-high'], removedLabelIds: ['l-low'] } } });
    // The final state reads as asked: a replay writes nothing, and tells the same labels at the issue's version, for a record that failed.
    onIssue = [{ id: 'l1', name: 'bug' }, { id: 'l-high', name: 'prio:haute', parent: group }];
    const before = calls.length;
    expect(await t.setLabels('REL-1', ['prio:haute'], [])).toEqual({ added: ['prio:haute'], removed: [], at: 0 });
    expect(calls.slice(before).map((c) => c.op)).toEqual(['Issue']);
    // Both labels of the group on the ticket (set by hand before the group existed): the one asked stays.
    onIssue = [{ id: 'l-low', name: 'prio:basse', parent: group }, { id: 'l-high', name: 'prio:haute', parent: group }];
    await t.setLabels('REL-1', ['prio:haute'], []);
    expect(calls.at(-1)).toEqual({ op: 'IssueUpdate', vars: { id: 'uuid-1', input: { addedLabelIds: [], removedLabelIds: ['l-low'] } } });
    await expect(t.setLabels('REL-1', ['prio:basse', 'prio:haute'], [])).rejects.toThrow('"prio:basse" and "prio:haute"');
  });

  it("lists the labels a team's ticket can carry, the parent teams' and the workspace's included, without the groups (ORC-519)", async () => {
    const { api, calls } = fakeLinear({
      TeamLineage: () => ({ teams: { nodes: [{ key: 'SUB', parent: { key: 'ENG', parent: { key: 'ORG', parent: null } } }] } }),
      TeamLabelNames: (vars) => ({
        issueLabels: vars.after === null ? { nodes: [{ name: 'Ready', isGroup: false }, { name: 'Design', isGroup: true }], pageInfo: { hasNextPage: true, endCursor: 'c1' } } : conn([{ name: 'No design', isGroup: false }]),
      }),
    });
    expect(await new LinearTracker(api, 'app-1').carriableLabels('SUB')).toEqual(['Ready', 'No design']);
    const teamKeys = ['SUB', 'ENG', 'ORG'];
    expect(calls.map((c) => c.vars)).toEqual([{ key: 'SUB' }, { teamKeys, after: null }, { teamKeys, after: 'c1' }]);
    expect(Q.teamLabelNames).toContain('or: [{ team: { key: { in: $teamKeys } } }, { team: { null: true } }]');
  });

  it('reads no label of a team Linear does not have, and says so (ORC-519)', async () => {
    const { api } = fakeLinear({ TeamLineage: () => ({ teams: { nodes: [] } }) });
    await expect(new LinearTracker(api, 'app-1').carriableLabels('APX')).rejects.toThrow('Linear team not found: APX');
  });

  it('reads the team labels again before adding one, so a group made since the start counts (ORC-160)', async () => {
    let teamLabels: { id: string; name: string; parent?: { id: string } }[] = [{ id: 'l-low', name: 'prio:basse' }, { id: 'l-high', name: 'prio:haute' }];
    const { api, calls } = fakeLinear({
      Issue: () => ({ issue: { ...node, labels: conn([{ id: 'l-low', name: 'prio:basse', parent: { id: 'g' } }]) } }),
      TeamStates: () => states,
      TeamLabels: () => ({ issueLabels: conn(teamLabels) }),
      IssueUpdate: () => ({ issueUpdate: { success: true, issue: { updatedAt: UPDATED } } }),
    });
    const t = new LinearTracker(api, 'app-1');
    await t.warm('REL');
    teamLabels = teamLabels.map((l) => ({ ...l, parent: { id: 'g' } }));
    await t.setLabels('REL-1', ['prio:haute'], []);
    expect(calls.at(-1)).toEqual({ op: 'IssueUpdate', vars: { id: 'uuid-1', input: { addedLabelIds: ['l-high'], removedLabelIds: ['l-low'] } } });
  });

  it("keys an effect's comment by a client id, and finds it by that id or by the old marker (ORC-162, ORC-542)", async () => {
    const { api, calls } = fakeLinear({
      Issue: () => ({ issue: node }),
      CommentCreate: () => ({ commentCreate: { success: true } }),
      EffectComment: () => ({ comments: { nodes: [{ id: 'c-9' }] } }),
    });
    const t = new LinearTracker(api, 'app-1');
    await t.comment('REL-1', 'Pris en charge.', 'REL-1:1:2');
    const id = effectUuid('comment', 'REL-1:1:2');
    expect(id).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/);
    expect(isFactoryCommentId(id)).toBe(true);
    expect(calls.at(-1)).toEqual({
      op: 'CommentCreate',
      vars: { input: { issueId: 'uuid-1', id, body: 'Pris en charge.' } },
    });
    expect(await t.findComment('REL-1', 'REL-1:1:2')).toBe('c-9');
    expect(calls.at(-1)).toEqual({ op: 'EffectComment', vars: { issueId: 'uuid-1', id, marker: '<!-- factory:effect=REL-1:1:2 -->' } });
    // Without an effect, a comment is written as before.
    await t.comment('REL-1', 'Budget atteint.');
    expect(calls.at(-1)!.vars).toEqual({ input: { issueId: 'uuid-1', body: 'Budget atteint.' } });
  });

  it("keys an effect's document, linked to its issue, by a client id, and finds it by that id (ORC-382)", async () => {
    let found: { url: string }[] = [];
    const { api, calls } = fakeLinear({
      Issue: () => ({ issue: node }),
      DocumentCreate: () => ({ documentCreate: { success: true, document: { id: 'd-1', url: 'https://linear.app/doc/d-1' } } }),
      EffectDocument: () => ({ documents: { nodes: found } }),
    });
    const t = new LinearTracker(api, 'app-1');
    const id = effectUuid('document', 'REL-1:4:1');
    expect(id).not.toBe(effectUuid('comment', 'REL-1:4:1'));
    expect(await t.findDocument('REL-1', 'REL-1:4:1')).toBeUndefined();
    expect(await t.document('REL-1', 'REL-1: spec, version 1', '**Goal**', 'REL-1:4:1')).toBe('https://linear.app/doc/d-1');
    expect(calls.at(-1)).toEqual({ op: 'DocumentCreate', vars: { input: { issueId: 'uuid-1', title: 'REL-1: spec, version 1', content: '**Goal**', id } } });
    found = [{ url: 'https://linear.app/doc/d-1' }];
    expect(await t.findDocument('REL-1', 'REL-1:4:1')).toBe('https://linear.app/doc/d-1');
    expect(calls.at(-1)).toEqual({ op: 'EffectDocument', vars: { id } });
  });

  it("keys an effect's reaction by a client id and finds it among the comment's reactions (ORC-380)", async () => {
    let reactions: { id: string }[] = [{ id: 'someone-else' }];
    const { api, calls } = fakeLinear({
      ReactionCreate: () => ({ reactionCreate: { success: true } }),
      EffectReaction: () => ({ comment: { reactions } }),
    });
    const t = new LinearTracker(api, 'app-1');
    const id = effectUuid('reaction', 'REL-1:2:1');
    expect(await t.findReaction('c-1', 'REL-1:2:1')).toBeUndefined();
    await t.react('c-1', 'eyes', 'REL-1:2:1');
    reactions = [...reactions, { id }];
    expect(await t.findReaction('c-1', 'REL-1:2:1')).toBe(id);
    expect(calls.map((c) => c.vars)).toEqual([
      { commentId: 'c-1' },
      { input: { commentId: 'c-1', emoji: 'eyes', id } },
      { commentId: 'c-1' },
    ]);
  });

  it("keys an effect's agent activity by a client id and finds it by that id (ORC-162)", async () => {
    let found: { id: string }[] = [];
    const { api, calls } = fakeLinear({
      ActivityCreate: () => ({ agentActivityCreate: { success: true } }),
      EffectActivity: () => ({ agentSession: { activities: { nodes: found } } }),
    });
    const t = new LinearTracker(api, 'app-1');
    const id = effectUuid('activity', 'REL-1:3:1');
    expect(id).not.toBe(effectUuid('comment', 'REL-1:3:1'));
    expect(await t.findActivity('as-1', 'REL-1:3:1')).toBeUndefined();
    await t.activity('as-1', { type: 'response', body: 'Fini' }, 'REL-1:3:1');
    found = [{ id }];
    expect(await t.findActivity('as-1', 'REL-1:3:1')).toBe(id);
    expect(calls.map((c) => c.vars)).toEqual([
      { sessionId: 'as-1', id },
      { input: { agentSessionId: 'as-1', content: { type: 'response', body: 'Fini' }, id } },
      { sessionId: 'as-1', id },
    ]);
  });

  it('does not link a URL the session already links (ORC-162)', async () => {
    const { api, calls } = fakeLinear({
      SessionLinks: () => ({ agentSession: { externalLinks: [{ label: 'Pull request', url: 'https://github.com/a/b/pull/1' }] } }),
      SessionUpdate: () => ({ agentSessionUpdate: { success: true } }),
    });
    const t = new LinearTracker(api, 'app-1');
    await t.addExternalUrl('as-1', 'Pull request', 'https://github.com/a/b/pull/1');
    expect(calls.map((c) => c.op)).toEqual(['SessionLinks']);
    await t.addExternalUrl('as-1', 'Pull request', 'https://github.com/a/b/pull/2');
    expect(calls.at(-1)).toEqual({ op: 'SessionUpdate', vars: { id: 'as-1', input: { addedExternalUrls: [{ label: 'Pull request', url: 'https://github.com/a/b/pull/2' }] } } });
  });

  it('ensureSetup creates only the missing states', async () => {
    const { api, calls } = fakeLinear({
      TeamStates: () => states,
      TeamLabels: () => ({ issueLabels: conn([]) }),
      Team: () => ({ teams: { nodes: [{ id: 't-1', key: 'REL', name: 'Factory' }] } }),
      StateCreate: (v) => ({ workflowStateCreate: { success: true, workflowState: { id: 'x', name: v.input.name } } }),
      LabelCreate: (v) => ({ issueLabelCreate: { success: true, issueLabel: { id: 'y', name: v.input.name } } }),
    });
    const created = await new LinearTracker(api, 'app-1').ensureSetup(
      'REL',
      { todo: 'Todo', dev: 'In Progress', human_review: 'Human Review', ai_review: 'AI Review', ready: 'Ready to Merge', done: 'Done' },
      ['agent:reprendre'],
    );
    expect(created).toEqual(['Human Review', 'AI Review', 'Ready to Merge', 'Done', 'agent:reprendre']);
    expect(calls.find((c) => c.op === 'StateCreate')!.vars).toEqual({ input: { name: 'Human Review', teamId: 't-1', type: 'started', color: '#5e6ad2' } });
  });

  it('a connection to a new team creates neither Ready to Merge nor any agent:* label (ORC-201)', async () => {
    const { api } = fakeLinear({
      TeamStates: () => ({ workflowStates: conn([]) }),
      TeamLabels: () => ({ issueLabels: conn([]) }),
      Team: () => ({ teams: { nodes: [{ id: 't-1', key: 'REL', name: 'Factory' }] } }),
      StateCreate: (v) => ({ workflowStateCreate: { success: true, workflowState: { id: 'x', name: v.input.name } } }),
      LabelCreate: (v) => ({ issueLabelCreate: { success: true, issueLabel: { id: 'y', name: v.input.name } } }),
    });
    const created = await new LinearTracker(api, 'app-1').ensureSetup('REL', defaultWorkflow().states, FACTORY_LABELS);
    expect(created).toEqual(['Todo', 'Spec', 'In Progress', 'Human Review', 'AI Review', 'Done', 'Bloqué']);
  });

  it('creates a session on an issue', async () => {
    const { api } = fakeLinear({
      Issue: () => ({ issue: node }),
      SessionOnIssue: () => ({ agentSessionCreateOnIssue: { success: true, agentSession: { id: 'as-9' } } }),
    });
    expect(await new LinearTracker(api, 'app-1').ensureSession('REL-1')).toBe('as-9');
  });

  it('reads the issues of the team completed in a period, every page, with their start and the PRs Linear links to them (ORC-230)', async () => {
    const done = (identifier: string, startedAt: string | null, links: string[] = [], patch: Record<string, unknown> = {}) => ({
      identifier, startedAt, completedAt: '2026-10-10T08:00:00.000Z', trashed: false, attachments: conn(links.map((url) => ({ url }))), ...patch,
    });
    const { api, calls } = fakeLinear({
      Completed: (v) => ({ issues: v.after === null
        ? conn([done('REL-1', '2026-10-01T08:00:00.000Z', ['https://github.com/acme/app/pull/3'])], 'c1')
        : conn([done('REL-2', null), done('REL-3', null, [], { trashed: true })]) }),
    });
    const since = Date.parse('2026-08-01T00:00:00.000Z');
    const until = Date.parse('2026-10-30T00:00:00.000Z');
    expect(await new LinearTracker(api, 'app-1').completedIssues('REL', since, until)).toEqual([
      { identifier: 'REL-1', startedAt: Date.parse('2026-10-01T08:00:00.000Z'), completedAt: Date.parse('2026-10-10T08:00:00.000Z'), links: ['https://github.com/acme/app/pull/3'] },
      { identifier: 'REL-2', startedAt: null, completedAt: Date.parse('2026-10-10T08:00:00.000Z'), links: [] },
    ]);
    expect(calls.map((c) => c.vars)).toEqual([
      { teamKey: 'REL', since: '2026-08-01T00:00:00.000Z', until: '2026-10-30T00:00:00.000Z', after: null },
      { teamKey: 'REL', since: '2026-08-01T00:00:00.000Z', until: '2026-10-30T00:00:00.000Z', after: 'c1' },
    ]);
    // Linear archives a closed issue after the team's delay: the period may be past it.
    expect(Q.completed).toContain('includeArchived: true');
  });

  it('never reads an issue whose links it cannot read to their end as complete (ORC-230)', async () => {
    const { api } = fakeLinear({
      Completed: () => ({ issues: conn([{ identifier: 'REL-1', startedAt: null, completedAt: '2026-10-10T08:00:00.000Z', attachments: conn([], 'more') }]) }),
    });
    await expect(new LinearTracker(api, 'app-1').completedIssues('REL', 0, 1)).rejects.toThrow(/links of REL-1/);
  });

  it("sends the live feed's ephemeral activities at low priority: skipped while Linear's rate limit holds, the others retried (ORC-350)", async () => {
    let calls = 0;
    const limited = new LinearApi(
      async () => 'tok',
      async () => {
        calls++;
        return { ok: false, status: 429, headers: new Headers({ 'retry-after': '30' }), json: async () => ({}) };
      },
      undefined,
      { sleep: async () => {} },
    );
    const t = new LinearTracker(limited, 'app-1');
    await expect(t.activity('as-1', { type: 'response', body: 'Done' })).rejects.toMatchObject({ status: 429 });
    expect(calls).toBe(4);
    await expect(t.activity('as-1', { type: 'action', action: 'Running a command', parameter: 'step build', ephemeral: true })).rejects.toThrow('Linear quota kept for the critical calls');
    expect(calls).toBe(4);
  });

  it('surfaces GraphQL errors', async () => {
    const { api } = fakeLinear({});
    await expect(api.gql('query Missing { x }')).rejects.toThrow('no handler for Missing');
  });
});
