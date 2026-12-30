import type { PlanStep } from '../../core/session-plan.js';
import type { Blocker } from '../../core/types.js';

export interface TrackerIssue {
  identifier: string;
  title: string;
  description: string;
  url: string;
  stateName: string;
  stateType: string;
  labels: string[];
  delegateId?: string;
  teamKey: string;
  priority: number;
  createdAt: number;
  /** The name of who the issue is assigned to (ORC-541). */
  assignee?: string;
  /** When Linear last changed the issue, when read: orders what the factory reads of its labels (ORC-185). */
  updatedAt?: number;
  /** The issues this one is « blocked by » in the tracker (ORC-363), with their status type. Absent: none read. */
  blockedBy?: (Blocker & { stateType: string })[];
  /** Who created the issue, its requester (ORC-197): `url`, their profile, which mentions them in a Linear text. Absent: no one to mention. */
  creator?: { id: string; name: string; url: string };
}

/** A document linked to a ticket in the tracker (ORC-508), written by a human: untrusted, as the description is. */
export interface TrackerDocument {
  title: string;
  content: string;
}

/** A comment of a ticket (ORC-541): `external`, through a bot or an integration, or from outside the workspace: a member's synced one included. */
export interface TrackerComment {
  author: string;
  body: string;
  createdAt: number;
  external?: true;
}

/** A ticket with its comments, each dated (ORC-376): what the replay of a closed ticket reads of it and of its linked tickets. */
export interface DatedIssue {
  identifier: string;
  title: string;
  description: string;
  createdAt: number;
  comments: { body: string; createdAt: number }[];
}

/** A ticket's thread and its linked tickets (both ways of each relation), as the tracker holds them now (ORC-376). */
export interface IssueHistory {
  issue: DatedIssue;
  linked: DatedIssue[];
}

export type ActivityInput =
  | { type: 'thought' | 'response' | 'error'; body: string; ephemeral?: boolean }
  /** `options`: picked in a list (Linear's `select` signal, ORC-210), a free answer still possible. */
  | { type: 'elicitation'; body: string; options?: readonly string[]; ephemeral?: boolean }
  | { type: 'action'; action: string; parameter: string; result?: string; ephemeral?: boolean };

export interface SearchHit {
  identifier: string;
  title: string;
  url: string;
  stateName: string;
}

const EFFECT_MARKER = '<!-- factory:effect=';

/**
 * The marker comments of an outbox effect carried in their body until ORC-542: Linear shows it as text. No longer written,
 * still read on the comments published with it.
 */
export function effectMarker(effectId: string): string {
  return `${EFFECT_MARKER}${effectId} -->`;
}

/** `body` without the markers of the factory's effects. */
export const stripEffectMarkers = (body: string): string => body.replace(new RegExp(`${EFFECT_MARKER}[^>]*-->`, 'g'), '');

/** A comment with that marker is the factory's: never a human's reply, whichever actor Linear names (ORC-196). */
export const isEffectComment = (body: string): boolean => body.includes(EFFECT_MARKER);

/**
 * The labels a write set and took off, a group's other labels included, and the issue's `updatedAt` after it (ORC-346): what
 * the factory then knows of the ticket's labels, so a pass that reads them sees no human change. Told by a write that had
 * nothing to change too: a retry after a failed record records it then. `at` is 0 when Linear gives no version.
 */
export interface LabelsWritten {
  added: string[];
  removed: string[];
  at: number;
}

/** What a label write tells: the labels asked on, and those asked off or taken off with a group's (`takenOff`) less those asked on. */
export const labelsWritten = (add: readonly string[], remove: readonly string[], takenOff: readonly string[], at: number): LabelsWritten => ({
  added: [...new Set(add)],
  removed: [...new Set([...remove, ...takenOff])].filter((l) => !add.includes(l)),
  at,
});

/** The tracker has no such issue (deleted, or never existed): an answer about the issue, unlike a read error. */
export class IssueNotFoundError extends Error {}

/** The team of an issue, by the prefix of its identifier: `REL-12` → `REL`. */
export const teamOf = (identifier: string): string => identifier.split('-')[0]!;

/**
 * Writes are keyed by the outbox effect id (`ticket:seq:i`) when they come from an effect (ORC-162):
 * an effect replayed after it acted looks for what its first execution wrote before writing again
 * (`findComment`, `findActivity`), and the writes that set a final state (`moveTo`, `setLabels`,
 * `addExternalUrl`) do nothing when it is already there. See docs/idempotency.md.
 */
export interface Tracker {
  getIssue(identifier: string): Promise<TrackerIssue>;
  /**
   * The documents linked to the ticket (ORC-508), oldest first, those the factory wrote itself left out (`document`): its specs
   * are no design to read back. Rejects when they cannot all be read, never answers part of them.
   */
  attachedDocuments(identifier: string): Promise<TrackerDocument[]>;
  /** Every comment of the ticket (ORC-541), oldest first. Rejects when they cannot all be read, never answers part of them. */
  thread(identifier: string): Promise<TrackerComment[]>;
  /** The URLs linked to the ticket (ORC-541), the latest linked first: pull requests among them. Rejects as `thread` does. */
  links(identifier: string): Promise<string[]>;
  /**
   * The ticket with its comments, and the tickets related to it with theirs (ORC-376), each dated: the replay of a closed ticket
   * keeps what was there at its start (`ghost/history.ts`). Rejects an unknown ticket with `IssueNotFoundError`.
   */
  history(identifier: string): Promise<IssueHistory>;
  listDelegated(teamKey: string): Promise<TrackerIssue[]>;
  /** The issues of the team `teamKey` alone that match `term` (ORC-349): an agent never searches the whole workspace. */
  search(term: string, teamKey: string): Promise<SearchHit[]>;
  moveTo(identifier: string, stateName: string): Promise<void>;
  /** Final state: adds `add`, takes off `remove`; writes nothing when the ticket already reads so. */
  setLabels(identifier: string, add: string[], remove: string[]): Promise<LabelsWritten>;
  /** With `effectId`, the comment is written under an id derived from it, for `findComment` to find it; its body is left as given. */
  comment(identifier: string, body: string, effectId?: string): Promise<void>;
  /** The id of the ticket's comment written for `effectId`, if there is one. */
  findComment(identifier: string, effectId: string): Promise<string | undefined>;
  /**
   * A document linked to the ticket (ORC-382), titled `title`: its link. With `effectId`, written under an id derived from it, for
   * `findDocument` to find it. Undefined: this tracker keeps no document beside a ticket, and what it would hold goes in a comment.
   */
  document(identifier: string, title: string, body: string, effectId?: string): Promise<string | undefined>;
  /** The link of the ticket's document written for `effectId`, if there is one. */
  findDocument(identifier: string, effectId: string): Promise<string | undefined>;
  /**
   * Puts `emoji`, by its name (`eyes`), on the comment `commentId` (ORC-380); with `effectId`, under an id derived from it, for `findReaction` to
   * find it. Rejects when the tracker refuses the reaction on that comment.
   */
  react(commentId: string, emoji: string, effectId?: string): Promise<void>;
  /** The id of the comment's reaction put for `effectId`, if there is one. */
  findReaction(commentId: string, effectId: string): Promise<string | undefined>;
  /** With `effectId`, the activity is written under an id derived from it, for `findActivity` to find it. */
  activity(sessionId: string, a: ActivityInput, effectId?: string): Promise<void>;
  /** The id of the session's activity written for `effectId`, if there is one. */
  findActivity(sessionId: string, effectId: string): Promise<string | undefined>;
  /** Adds the link to the session; nothing when the session already has this URL. */
  addExternalUrl(sessionId: string, label: string, url: string): Promise<void>;
  ensureSession(identifier: string): Promise<string>;
  /** Final state: the session's plan is `plan`, whole (Linear replaces it at each update). */
  setSessionPlan(sessionId: string, plan: readonly PlanStep[]): Promise<void>;
}
