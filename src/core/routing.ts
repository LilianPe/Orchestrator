import type { TicketState } from './types.js';

/** Prefix of the label that names a ticket's repo: `repo:<project id>` (ORC-291). */
const REPO_LABEL = 'repo:';

/** The label that names a repo. */
export const repoLabel = (id: string): string => `${REPO_LABEL}${id}`;

const namesRepo = (label: string, id: string): boolean => label.toLowerCase() === repoLabel(id).toLowerCase();

/** The block reason, and the message, of a ticket whose repo is still to be chosen among `repos`. */
export function unroutedReason(repos: readonly string[]): string {
  const labels = repos.map((r) => `\`${repoLabel(r)}\``).join(', ');
  return `Repository to specify: this Linear team has several repositories. Add the label of its repository to the ticket (${labels}), then delegate it again.`;
}

/** The ticket waits for its repo: `awaitingRepo`, whatever its block reason says. */
export const isUnrouted = (t: TicketState | undefined): boolean => !!t?.awaitingRepo;

/** That wait with no repo to choose from: its Linear team has none, the ticket is only filed under the first project (ORC-171). */
export const isNoRepo = (t: TicketState | undefined): boolean => t?.awaitingRepo?.length === 0;

/** A ticket its project keeps whatever its labels say: work was asked of it there (sticky routing). */
export const holds = (t: TicketState): boolean => !isUnrouted(t) && (t.delegated || t.prNumber !== undefined || t.branch !== undefined);

/**
 * What a decision writes lays claim to the ticket for its project: a new copy, or a copy that comes to hold it. Refused while
 * another project holds the ticket (ORC-316): a copy of its own leaves that project's row whole, but work would start twice.
 */
export const claims = (known: TicketState | undefined, next: TicketState): boolean => !known || (holds(next) && !holds(known));

/** A label naming another repo of the team than `projectId`: what a ticket held there cannot follow. */
export function namesOtherRepo(team: readonly string[], projectId: string, label: string): boolean {
  return team.some((id) => id !== projectId && namesRepo(label, id));
}

export interface Route {
  projectId: string;
  /** The repos to choose from: the ticket names none. */
  repos?: string[];
  /** The project where the ticket waited for this choice: the Bloqué label goes at once, not at the pass that ends that wait (ORC-291). */
  waitedIn?: string;
  /** The ticket had its « Got it. » there (ORC-536): a wait reconciliation found never had one. */
  waitedAcked?: true;
  /** The Linear team no project takes (ORC-171): the delegation only waits under this project. */
  noRepo?: string;
}

/**
 * The project of a ticket among its Linear team's (`team`, in config order), given the team's tickets
 * the store holds for it (ORC-291). The only project; else the one holding it; else, given `labels`
 * (something to route: a delegation, a mention), the one its `repo:` label names, or the first with the
 * choice to make. Without `labels`, a ticket no project knows has nowhere to go.
 */
export function resolveRoute(team: readonly string[], stored: readonly TicketState[], labels: readonly string[]): Route;
export function resolveRoute(team: readonly string[], stored: readonly TicketState[]): Route | undefined;
export function resolveRoute(team: readonly string[], stored: readonly TicketState[], labels?: readonly string[]): Route | undefined {
  if (team.length === 1) return { projectId: team[0]! };
  const held = stored.find(holds);
  if (held) return { projectId: held.projectId };
  const unrouted = stored.find(isUnrouted);
  const pending = unrouted?.projectId;
  if (!labels) {
    const known = pending ?? stored[0]?.projectId;
    return known ? { projectId: known } : undefined;
  }
  const chosen = team.find((id) => labels.some((l) => namesRepo(l, id)));
  if (chosen) return { projectId: chosen, ...(pending && pending !== chosen ? { waitedIn: pending, ...(unrouted?.acked ? { waitedAcked: true as const } : {}) } : {}) };
  return { projectId: pending ?? team[0]!, repos: [...team] };
}
