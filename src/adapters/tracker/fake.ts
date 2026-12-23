import type { PlanStep } from '../../core/session-plan.js';
import type { TeamDirectory } from '../roles/types.js';
import { IssueNotFoundError, labelsWritten, type ActivityInput, type DatedIssue, type IssueHistory, type LabelsWritten, type SearchHit, type Tracker, type TrackerComment, type TrackerDocument, type TrackerIssue } from './types.js';

/** The states of `defaultWorkflow()`, the catalogue every team has unless a test declares another. */
export const STANDARD_STATES = ['Todo', 'Spec', 'In Progress', 'Human Review', 'AI Review', 'Done'] as const;

export class FakeTracker implements Tracker, TeamDirectory {
  issues = new Map<string, TrackerIssue>();
  calls: { method: string; args: unknown[] }[] = [];
  private sessions = 0;
  private teamStates = new Map<string, readonly string[]>();
  /** Group of each grouped label, by name: labels of a group are exclusive, as in Linear (ORC-160). */
  private labelGroups = new Map<string, string>();
  private members = new Map<string, readonly string[]>();
  /** The blockers of each issue, by identifier: « blocked by » relations (ORC-363). */
  private blockers = new Map<string, string[]>();
  /** The comments of each issue, dated, as a test writes them on Linear (ORC-376): `history` reads them. */
  private threads = new Map<string, { body: string; createdAt: number; author?: string }[]>();
  /** The issues related to each one, both ways (ORC-376). */
  private related = new Map<string, Set<string>>();
  /** The documents a human linked to each issue (ORC-508). */
  private attached = new Map<string, TrackerDocument[]>();
  /** Set, every reaction is refused, as Linear refuses one on a message it does not take (ORC-380). */
  refuseReactions = false;

  constructor(private readonly defaultStates: readonly string[] = STANDARD_STATES) {}

  setStates(teamKey: string, states: readonly string[]): void {
    this.teamStates.set(teamKey, states);
  }

  /** Declares a label group: adding one of `labels` takes the others off the ticket. */
  setLabelGroup(group: string, labels: readonly string[]): void {
    for (const l of labels) this.labelGroups.set(l, group);
  }

  /** `blocker` blocks `blocked`, as a Linear relation (ORC-363): `blocked` reads it in `blockedBy`, with the blocker as it is then. */
  blocks(blocker: string, blocked: string): void {
    this.blockers.set(blocked, [...(this.blockers.get(blocked) ?? []), blocker]);
  }

  /** A comment written on `identifier` at `createdAt`, by a human on Linear (ORC-376): `history` reads it, dated. */
  addComment(identifier: string, body: string, createdAt: number, author?: string): void {
    this.must(identifier);
    this.threads.set(identifier, [...(this.threads.get(identifier) ?? []), { body, createdAt, ...(author ? { author } : {}) }]);
  }

  private linked = new Map<string, string[]>();
  /** A Linear that answers no comment and no link (ORC-541). */
  unreadable = false;

  /** A URL linked to `identifier` on Linear (ORC-541), a pull request by Linear's GitHub integration among them. */
  link(identifier: string, url: string): void {
    this.must(identifier);
    this.linked.set(identifier, [url, ...(this.linked.get(identifier) ?? [])]);
  }

  async thread(identifier: string): Promise<TrackerComment[]> {
    this.must(identifier);
    if (this.unreadable) throw new Error('Linear unreadable');
    return [...(this.threads.get(identifier) ?? [])].sort((a, b) => a.createdAt - b.createdAt).map((c) => ({ author: c.author ?? 'Someone', body: c.body, createdAt: c.createdAt }));
  }

  async links(identifier: string): Promise<string[]> {
    this.must(identifier);
    if (this.unreadable) throw new Error('Linear unreadable');
    return [...(this.linked.get(identifier) ?? [])];
  }

  /** A document a human links to `identifier` on Linear (ORC-508): `attachedDocuments` reads it; `documents` is the factory's own. */
  attach(identifier: string, doc: TrackerDocument): void {
    this.must(identifier);
    this.attached.set(identifier, [...(this.attached.get(identifier) ?? []), doc]);
  }

  /** `a` and `b` related, as a Linear relation (ORC-376): `history` reads each from the other. */
  relate(a: string, b: string): void {
    for (const [x, y] of [[a, b], [b, a]] as const) this.related.set(x, new Set([...(this.related.get(x) ?? []), y]));
  }

  /** The relation taken off. */
  unblocks(blocker: string, blocked: string): void {
    this.blockers.set(blocked, (this.blockers.get(blocked) ?? []).filter((b) => b !== blocker));
  }

  /** The issue as read: a copy, its blockers with their status now. */
  private snapshot(i: TrackerIssue): TrackerIssue {
    const blockedBy = (this.blockers.get(i.identifier) ?? []).map((b) => {
      const { stateName, stateType } = this.must(b);
      return { identifier: b, stateName, stateType };
    });
    return { ...i, labels: [...i.labels], blockedBy };
  }

  /** The Linear user ids of the team's active members (ORC-186); none until set. */
  setTeamMembers(teamKey: string, ids: readonly string[]): void {
    this.members.set(teamKey, [...ids]);
  }

  statesOf(teamKey: string): readonly string[] {
    return this.teamStates.get(teamKey) ?? this.defaultStates;
  }

  private checkState(teamKey: string, stateName: string): void {
    if (!this.statesOf(teamKey).includes(stateName)) throw new Error(`unknown state ${stateName} for team ${teamKey}`);
  }

  addIssue(p: Partial<TrackerIssue> & { identifier: string }): TrackerIssue {
    const issue: TrackerIssue = {
      title: 'Ticket',
      description: 'A description long enough to pass the pickup check.',
      url: `https://linear.app/test/issue/${p.identifier}`,
      stateName: 'Todo',
      stateType: 'unstarted',
      labels: [],
      teamKey: p.identifier.split('-')[0]!,
      priority: 0,
      createdAt: 0,
      ...p,
    };
    this.checkState(issue.teamKey, issue.stateName);
    this.issues.set(issue.identifier, issue);
    return issue;
  }

  private argsOf(method: string, target?: string): unknown[][] {
    return this.calls.filter((c) => c.method === method && (!target || c.args[0] === target)).map((c) => c.args.slice(1));
  }

  activities(sessionId?: string): ActivityInput[] {
    return this.argsOf('activity', sessionId).map(([a]) => a as ActivityInput);
  }

  comments(identifier: string): string[] {
    return this.argsOf('comment', identifier).map(([body]) => body as string);
  }

  /** The documents linked to the ticket (ORC-382), in order. */
  documents(identifier: string): { title: string; body: string }[] {
    return this.argsOf('document', identifier).map(([title, body]) => ({ title: title as string, body: body as string }));
  }

  /** The emojis put on the comment, in order (ORC-380). */
  reactions(commentId: string): string[] {
    return this.argsOf('react', commentId).map(([emoji]) => emoji as string);
  }

  agentSessions(identifier: string): string[] {
    return this.argsOf('ensureSession', identifier).map(([id]) => id as string);
  }

  externalUrls(sessionId: string): { label: string; url: string }[] {
    return this.argsOf('addExternalUrl', sessionId).map(([label, url]) => ({ label: label as string, url: url as string }));
  }

  /** The plans written to the session, in order. */
  plans(sessionId: string): (readonly PlanStep[])[] {
    return this.argsOf('setSessionPlan', sessionId).map(([plan]) => plan as readonly PlanStep[]);
  }

  /** What the comments, sessions, activities and links written so far read back as, in the shape the contract suite asks. */
  written() {
    return {
      comments: async (identifier: string) => this.comments(identifier),
      sessions: async (identifier: string) => this.agentSessions(identifier),
      activities: async (sessionId: string) => this.activities(sessionId),
      externalUrls: async (sessionId: string) => this.externalUrls(sessionId),
    };
  }

  private record(method: string, ...args: unknown[]): void {
    this.calls.push({ method, args });
  }

  private must(identifier: string): TrackerIssue {
    const i = this.issues.get(identifier);
    if (!i) throw new IssueNotFoundError(`unknown issue ${identifier}`);
    return i;
  }

  async getIssue(identifier: string): Promise<TrackerIssue> {
    return this.snapshot(this.must(identifier));
  }

  async attachedDocuments(identifier: string): Promise<TrackerDocument[]> {
    this.must(identifier);
    return (this.attached.get(identifier) ?? []).map((d) => ({ ...d }));
  }

  /** As Linear's: every relation, both ways, « blocked by » included. */
  async history(identifier: string): Promise<IssueHistory> {
    const dated = (i: TrackerIssue): DatedIssue => ({
      identifier: i.identifier, title: i.title, description: i.description, createdAt: i.createdAt, comments: (this.threads.get(i.identifier) ?? []).map(({ body, createdAt }) => ({ body, createdAt })),
    });
    const blocked = [...this.blockers].filter(([, by]) => by.includes(identifier)).map(([id]) => id);
    const linked = new Set([...(this.related.get(identifier) ?? []), ...(this.blockers.get(identifier) ?? []), ...blocked]);
    return { issue: dated(this.must(identifier)), linked: [...linked].map((id) => dated(this.must(id))) };
  }

  async listDelegated(teamKey: string): Promise<TrackerIssue[]> {
    // As Linear's query: a completed or canceled issue is not listed, delegated or not.
    return [...this.issues.values()]
      .filter((i) => i.teamKey === teamKey && i.delegateId && i.stateType !== 'completed' && i.stateType !== 'canceled')
      .map((i) => this.snapshot(i));
  }

  async teamMembers(teamKey: string): Promise<string[]> {
    this.record('teamMembers', teamKey);
    return [...(this.members.get(teamKey) ?? [])];
  }

  async search(term: string, teamKey: string): Promise<SearchHit[]> {
    return [...this.issues.values()]
      .filter((i) => i.teamKey === teamKey && i.title.toLowerCase().includes(term.toLowerCase()))
      .map((i) => ({ identifier: i.identifier, title: i.title, url: i.url, stateName: i.stateName }));
  }

  async moveTo(identifier: string, stateName: string): Promise<void> {
    this.record('moveTo', identifier, stateName);
    const i = this.must(identifier);
    this.checkState(i.teamKey, stateName);
    i.stateName = stateName;
  }

  /**
   * As the Linear adapter: a write only when the labels change, so a replay records nothing (ORC-162);
   * adding a label of a group takes the group's other labels off, two of one group are refused (ORC-160).
   */
  /** Its `at` is the issue's `updatedAt` as a test set it: the fake keeps no version of its own. */
  async setLabels(identifier: string, add: string[], remove: string[]): Promise<LabelsWritten> {
    const i = this.must(identifier);
    const groups = new Map<string, string>();
    for (const l of add) {
      const group = this.labelGroups.get(l);
      if (group === undefined) continue;
      const other = groups.get(group);
      if (other !== undefined && other !== l) throw new Error(`exclusive labels asked together: ${other} and ${l} (group ${group})`);
      groups.set(group, l);
    }
    const off = (l: string) => {
      const group = this.labelGroups.get(l);
      return remove.includes(l) || (group !== undefined && groups.has(group));
    };
    const next = [...new Set([...i.labels.filter((l) => add.includes(l) || !off(l)), ...add])];
    const written = labelsWritten(add, remove, i.labels.filter((l) => !next.includes(l)), i.updatedAt ?? 0);
    if (next.length === i.labels.length && next.every((l) => i.labels.includes(l))) return written;
    this.record('setLabels', identifier, add, remove);
    i.labels = next;
    return written;
  }

  /** The effect id, when given, is recorded after the body: `comments()` reads the bodies as written by the factory. */
  async comment(identifier: string, body: string, effectId?: string): Promise<void> {
    this.must(identifier);
    this.record('comment', identifier, body, ...(effectId === undefined ? [] : [effectId]));
  }

  async findComment(identifier: string, effectId: string): Promise<string | undefined> {
    this.must(identifier);
    const n = this.argsOf('comment', identifier).findIndex(([, e]) => e === effectId);
    return n < 0 ? undefined : `comment-${identifier}-${n + 1}`;
  }

  /** `keepsDocuments: false`: a tracker with no document beside a ticket (ORC-382), whose `document` gives no link. */
  keepsDocuments = true;

  async document(identifier: string, title: string, body: string, effectId?: string): Promise<string | undefined> {
    this.must(identifier);
    if (!this.keepsDocuments) return undefined;
    this.record('document', identifier, title, body, ...(effectId === undefined ? [] : [effectId]));
    return `https://linear.test/document/${identifier}-${this.argsOf('document', identifier).length}`;
  }

  async findDocument(identifier: string, effectId: string): Promise<string | undefined> {
    this.must(identifier);
    const n = this.argsOf('document', identifier).findIndex(([, , e]) => e === effectId);
    return n < 0 ? undefined : `https://linear.test/document/${identifier}-${n + 1}`;
  }

  async react(commentId: string, emoji: string, effectId?: string): Promise<void> {
    if (this.refuseReactions) throw new Error(`reaction refused on comment ${commentId}`);
    this.record('react', commentId, emoji, ...(effectId === undefined ? [] : [effectId]));
  }

  async findReaction(commentId: string, effectId: string): Promise<string | undefined> {
    const n = this.argsOf('react', commentId).findIndex(([, e]) => e === effectId);
    return n < 0 ? undefined : `reaction-${commentId}-${n + 1}`;
  }

  async activity(sessionId: string, a: ActivityInput, effectId?: string): Promise<void> {
    this.record('activity', sessionId, a, ...(effectId === undefined ? [] : [effectId]));
  }

  async findActivity(sessionId: string, effectId: string): Promise<string | undefined> {
    const n = this.argsOf('activity', sessionId).findIndex(([, e]) => e === effectId);
    return n < 0 ? undefined : `activity-${sessionId}-${n + 1}`;
  }

  /** As the Linear adapter: a URL the session already links is not added again. */
  async addExternalUrl(sessionId: string, label: string, url: string): Promise<void> {
    if (this.externalUrls(sessionId).some((l) => l.url === url)) return;
    this.record('addExternalUrl', sessionId, label, url);
  }

  async setSessionPlan(sessionId: string, plan: readonly PlanStep[]): Promise<void> {
    this.record('setSessionPlan', sessionId, plan);
  }

  async ensureSession(identifier: string): Promise<string> {
    this.must(identifier);
    const id = `fake-session-${++this.sessions}`;
    this.record('ensureSession', identifier, id);
    return id;
  }
}
