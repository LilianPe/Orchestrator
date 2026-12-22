import { newTestsOnly, REFREEZE, type FrozenTests } from '../checks/freeze.js';
import { mdCode } from '../checks/markdown.js';
import type { JobSpec, ReviewLens, Workflow } from './workflow.js';
import { allowed, DEFAULT_MATRIX, refusalMessage, type AuthzAction, type AuthzMatrix, type Channel } from './authz.js';
import { beforeInProgress, blockingFix, delegatedJob, hasHumanRounds, hasReviewLoop, humanRoundJob, jobEntering, nextOf, publishesReview, reactionJob, specStep, statusReached, type ReactionLink } from './chain.js';
import { deadLetterReason, deadLetterTried, heldMessage, isRefusedNotice, liftDeadLetterBlock, REPAIR_LABELS, repairedEvent } from './dead-letter.js';
import type { AgentOutput, ConflictCase, FrozenConflict } from './agent-output.js';
import { blockFacts, stillBlockedAck } from './block-comment.js';
import { AGENT_QUESTION, causeOf, CLARIFY_EXPIRED, isTakenOver, NO_ASSESSMENT, PAUSED, RED_NO_VERDICT, REPO_CONFIG_REFUSED, STOPPED, TAKEN_OVER, type BlockKind } from './block-cause.js';
import { LIFT_ON_WAIT, type Decision, type Effect } from './decision.js';
import { CLASS_PATHS, needsRefreeze, type ClassifiedDiff } from './diff-class.js';
import { asksForChange, awaitsAgent, commandOf, forAgent, STOP_COMMAND } from './human-message.js';
import { factoryDefault } from '../presets/factory-default.js';
import { FANTOME_APPROVER } from '../presets/fantome.js';
import { frozenConflictEdge } from '../presets/preset.js';
import { PRODUCT_NAME } from '../product.js';
import { CUT_RELAUNCHES, CUT_WINDOW_MS } from '../store/types.js';
import { heldByOther, isOwnMoveEcho, pendingOf, reduce, samePending } from './reduce.js';
import { blockingTotal, isBlocking } from './review.js';
import { holds, isNoRepo, isUnrouted, repoLabel, unroutedReason } from './routing.js';
import { guardFindings } from './intake-checks.js';
import { CHANGES, formatSpec, REJECT, SPEC_COMMANDS, specCheck, type SpecVersion } from './spec.js';
import { higherRisk, type Blocker, type ClarifyQuestion, type DecidedEvent, type EventPayloads, type EventType, type FactoryEvent, type FeedbackItem, type InputKind, type LogicalState, type MessageKind, type PendingJob, type RunOutcome, type Taint, type TicketState, type VerifyFailure, exitOf } from './types.js';

type StartRun = Extract<Effect, { kind: 'start_run' }>;

/** What a stop's answer says of the way back: a reply on the ticket (ORC-196). */
const RELAUNCH = 'Reply on this ticket to relaunch.';

/**
 * The mark of a run started from untrusted content (I12, ORC-274), carried by its `start_run` and its run record. Only its
 * presence is read: it sets `TicketState.untrustedSince` (ORC-338), from which the repository's `sensitive_paths` are
 * refused. What every run is refused is `FORBIDDEN_PATHS`. Kept a list, not a flag, as the journals record it in decisions.
 */
export const SENSITIVE_PATHS: readonly string[] = ['.github/**', '.factory/**', '.claude/**', 'CODEOWNERS', '.env*'];

const BUILT_IN = new Set<EventType>([
  'control.pause', 'control.resume', 'control.stop', 'control.bundle', 'bundle.refused', 'run.finished', 'run.lost', 'verify.passed', 'verify.failed', 'verify.errored', 'verify.lost', 'publish.done', 'publish.refused', 'timer.fired', 'pr.opened',
  'effect.done', 'effect.failed', 'dead_letter.added', 'agent.asked', 'blockers.done',
]);

function empty(): Decision {
  return { events: [], effects: [], timers: [], trace: [] };
}

/** The ticket's work stops: the run in flight, the check awaited, the waiting job and the timers (`stop_run` clears them). */
function cancelWork(out: Decision, why: string): Decision {
  out.trace.push(why);
  out.events.push({ type: 'work.cancelled' });
  out.effects.push({ kind: 'stop_run' });
  return out;
}

/** The ticket's work stops and it is blocked for `reason` until a human relaunches it; `body` tells the session: a stop is an answer, not an escalation. */
function stop(out: Decision, reason = STOPPED, body = `Stopped. ${RELAUNCH}`, kind: BlockKind = 'stopped'): Decision {
  out.events.push({ type: 'work.cancelled' }, { type: 'ticket.blocked', reason, kind });
  out.effects.push({ kind: 'stop_run' }, { kind: 'activity', type: 'response', body });
  return out;
}

/**
 * Whether the ticket moves to `to`, the status of the step the chain reaches (ORC-382): not to the status it is in, nor back to the
 * spec's from a later one (a ticket delegated again In Progress keeps it through its intake and its spec, ORC-422).
 */
const movesTo = (ticket: TicketState | undefined, to: LogicalState | undefined): to is LogicalState =>
  !!to && to !== ticket?.logical && !(to === 'spec' && ticket && ticket.logical !== 'todo');

/**
 * The end of the job's step (`nextOf`): the move to the status of the step it reaches, what the step posts, and the job of
 * that step (ORC-123: `tests` starts `dev`). Without a run that ended (the spec's gate passed, ORC-212), there is nothing to post.
 */
function success(out: Decision, at: { event: FactoryEvent; ticket: TicketState | undefined; workflow: Workflow }, job: JobSpec, runId?: string, output?: AgentOutput, gatePassed = false): Decision {
  const end = nextOf(at.workflow, job, gatePassed);
  const next = end.run;
  // An end that would start the AI review with nothing new for it moves nothing and starts nothing (ORC-170).
  const idle = !job.lens && next?.lens ? nothingToReview(at) : undefined;
  if (idle) out.trace.push(`review: nothing new at the end of ${job.name} (${idle}), the ticket stays where it is`);
  const stays = !!idle;
  // A fix of the review loop ends in AI Review already (ORC-184): no move to the state the ticket is in.
  if (!stays && movesTo(at.ticket, end.move)) out.effects.push({ kind: 'move', to: end.move });
  // `review`: the findings, published by the `review` effect (`reviewEnd`); nothing of the lens's summary goes to Linear.
  if (end.post && end.post !== 'review' && runId) out.effects.push({ kind: 'post_output', style: end.post, runId, ...(output ? { output } : {}) });
  if (idle === NO_PR && at.event.type === 'publish.done' && at.event.payload.empty && !at.ticket?.blocked && !awaitsAgent(at.ticket?.humanInbox ?? [])) return nothingDone(out, at.workflow, job.name);
  if (next && !stays) startNext(out, at.event, at.ticket, next);
  // A move owed by an earlier job is made by this end too (`publish.done`), unless nothing new goes to the review.
  else handOver(out, at, job, stays ? at.ticket?.logical : (end.move ?? at.ticket?.owedMove ?? undefined));
  return out;
}

/**
 * Nothing new for the AI review at the end of `job` (ORC-170): no PR to post its findings on, or the ticket is in Human Review
 * and this end leaves the commit shown there, already reviewed. An answer that commits nothing is no work to review again.
 * Out of Human Review (the review loop, or a human's move, which keeps `reviewSha`), the end is judged again: a fix that
 * contests without committing included.
 */
function nothingToReview({ event, ticket }: { event: FactoryEvent; ticket: TicketState | undefined }): string | undefined {
  const sha = event.type === 'publish.done' || event.type === 'verify.passed' ? event.payload.sha : undefined;
  if (!ticket?.prNumber) return NO_PR;
  return sha && ticket.logical === 'human_review' && sha === ticket.reviewSha ? `${sha.slice(0, 12)} already reviewed` : undefined;
}

const NO_PR = 'no PR';

/**
 * An end with no PR whose publication found nothing committed (ORC-170): the work left nothing, not even a PR to review, and
 * the ticket would sit in its status with nothing running. It is blocked on a question to a human instead, which a reply
 * answers. Not when the human's feedback already waits for the agent (the end hands it over, as any end does), nor over a
 * block already there (the caller): a relayed question alone waits for the reply, as on any block.
 */
function nothingDone(out: Decision, workflow: Workflow, job: string): Decision {
  const reason = `The run ${job} ended without a commit: there is no PR, and nothing to review.`;
  const question = 'What should I do: relaunch it with more detail, change the ticket, or close it?';
  return block(out, workflow, { kind: 'question', reason, job, tried: [`Started the run ${job}: it committed nothing.`], question });
}

/**
 * The step boundary with no step behind it (ORC-180): the factory's work ended, and messages wait for the agent. It
 * is resumed on them by the job the workflow answers a reply with, on the ticket as this end leaves it, once its
 * outputs are posted. The boundary with a step behind it carries them itself (`Daemon.launch`). Not on a job of
 * the questions queue, whose end is no step of the ticket; not behind a pending job, which the end of the run starts.
 * A question relayed while a step that does not resume the session ran (the AI review) resumes it too, as no round of
 * human review: it answers a question (ORC-374).
 */
function handOver(out: Decision, at: { event: FactoryEvent; ticket: TicketState | undefined; workflow: Workflow }, job: JobSpec, leaves: LogicalState | undefined): void {
  const { event, ticket, workflow } = at;
  if (job.queue !== 'dev' || !ticket?.delegated || heldWork(ticket)) return;
  const feedback = awaitsAgent(ticket.humanInbox);
  if (!feedback && !relayWaits(out, ticket)) return;
  const after = { ...ticket, logical: leaves ?? ticket.logical };
  const next = replyJob(event, after, workflow);
  if (!next) return;
  out.trace.push(`human inbox: handed over to ${next.name} at the end of ${job.name}`);
  resume(out, event, after, workflow, next, feedback);
}

/**
 * Starts `next` on what waits for the agent that implements: a round of human review when it reads human feedback
 * (`humanRound`, ORC-190), none for relayed questions alone, which it answers: no review (ORC-374). Those start the
 * workflow's relay job in its place, light (ORC-375). Only the Rapide level has none, where nobody asks: `next` then.
 */
function resume(out: Decision, event: FactoryEvent, ticket: TicketState, workflow: Workflow, next: JobSpec, feedback: boolean): void {
  if (feedback) return humanRound(out, ticket, workflow, next, () => startRun(out, event, ticket, next, { input: next.input }));
  const job = workflow.relayJob ? workflow.jobs[workflow.relayJob]! : next;
  startRun(out, event, ticket, job, { input: job.input });
}

/** The job a reply starts on `ticket` (`replyReaction`). */
function replyJob(event: FactoryEvent, ticket: TicketState, workflow: Workflow): JobSpec | undefined {
  return replyReaction(event, ticket, workflow)?.job;
}

/** A relayed question this decision leaves on the ticket (ORC-374): the end of the run it was handed to answers it (`relayAnswers`). */
function relayWaits(out: Decision, ticket: TicketState): boolean {
  return !!out.events.reduce<TicketState | undefined>((t, e) => reduce(t, e), ticket)?.relayed?.length;
}

/**
 * The end of `intake` (ORC-206): its assessment is recorded, then the guard before In Progress. Within a run the risk
 * never goes down (I4) and the visual proof only hardens to `required`; a new run starts from neither (`newRun`). A
 * ticket not complete enough, by intake's judgement or by the deterministic checks of its launch, does not start: `clarify` asks its questions (ORC-210), and nothing moves to In
 * Progress meanwhile. A complete one « blocked by » a ticket not done waits for it (ORC-363).
 */
function intakeEnd(out: Decision, at: { event: FactoryEvent; ticket: TicketState | undefined; workflow: Workflow }, job: JobSpec, p: EventPayloads['run.finished']): Decision {
  const a = p.output?.intake;
  if (!a) {
    const reason = NO_ASSESSMENT;
    return block(out, at.workflow, { kind: 'failed', reason, job: job.name, tried: [`Started the run ${job.name}: its result has no \`intake\` field.`] });
  }
  // The code to reuse is the last assessment's (ORC-207): one that found none clears what an earlier one found.
  const reuse = a.reuse?.length || at.ticket?.reuse?.length ? { reuse: a.reuse ?? [] } : {};
  out.events.push({ type: 'ticket.patched', patch: { size: a.size, risk: higherRisk(at.ticket?.risk, a.risk), ...(a.screen ? { visualProof: 'required' as const } : {}), ...reuse } });
  const checks = p.pickup ?? [];
  // A probable duplicate or a ticket out of scope (ORC-207) goes to the guard as a failed check does: a question, never dropped.
  const findings = guardFindings(a);
  const asked: ClarifyQuestion[] = a.complete ? [] : a.missing.map((m) => (typeof m === 'string' ? { question: m, options: [] } : m));
  // The Rapide level (ORC-231): nobody answers a closed ticket, nor moves its blockers. What the guard would ask is assumed, to be
  // written in the spec, and the work goes on.
  if (rapide(at.workflow)) {
    const unasked = [...checks, ...findings, ...asked.map((q) => (q.options.length ? `${q.question} (options: ${q.options.join(', ')})` : q.question))];
    if (unasked.length) out.events.push({ type: 'ticket.patched', patch: { assumed: unasked.map((q) => `Unasked: ${q}`) } });
    return success(out, at, job, p.runId);
  }
  if (!checks.length && !findings.length && a.complete) {
    // Complete, but « blocked by » a ticket not done (ORC-363): what it would start waits for it.
    const { run: next, post } = nextOf(at.workflow, job);
    if (!next || !p.blockedBy?.length) return success(out, at, job, p.runId);
    // Its assessment is posted now. The status of what it starts (the spec's, unless factory.yml turns it off, ORC-382, ORC-457) waits for its start.
    if (post && post !== 'review') out.effects.push({ kind: 'post_output', style: post, runId: p.runId, ...(p.output ? { output: p.output } : {}) });
    return waitFor(out, p.blockedBy, pendingOf({ job: next.name, input: next.input }));
  }
  // Incomplete: the questions come first, blocked by a ticket or not; intake runs again after the last answer and comes back here.
  // A failed check is a fact, not a question: the ticket's to complete, answered freely, within the 3 questions.
  const completeIt: ClarifyQuestion[] = checks.length ? [{ question: `${checks.join(' ')} Can you complete the ticket, then reply here?`, options: [] }] : [];
  // Intake's findings (ORC-207), one question: a human confirms or lifts them, and intake reads the ticket again with the answer.
  const confirm: ClarifyQuestion[] = findings.length ? [{ question: `${findings.join(' ')} Is this right? Answer here, or change the ticket and reply.`, options: [] }] : [];
  return clarify(out, at.event, job, [...completeIt, ...confirm, ...asked].slice(0, CLARIFY_MAX));
}

/** At most this many questions at once (MVP doc; 5 is EVP 1's). */
const CLARIFY_MAX = 3;
/** The reminder of the questions still open, then the block (ORC-210), on the decision's clock. */
export const CLARIFY_REMIND_MS = 24 * 3_600_000;
export const CLARIFY_EXPIRE_MS = 72 * 3_600_000;

/**
 * The question `n` of `questions` as the session shows it: picked in its options (`select`), or answered in the human's
 * own words, in the session (a comment on the ticket is not read while it waits).
 */
function askEffect(questions: readonly ClarifyQuestion[], n: number, head = ''): Effect {
  const { question, options } = questions[n]!;
  const rank = questions.length > 1 ? `Question ${n + 1}/${questions.length}: ` : '';
  const pick = options.length > 0;
  const body = `${head}${rank}${question}\n${pick ? 'Pick an option, or answer here in your own words.' : 'Answer here in your own words.'}`;
  return { kind: 'activity', type: 'elicitation', body, ...(pick ? { options } : {}) };
}

/**
 * `clarify` (ORC-210): the guard's questions, one elicitation of the ticket's session at a time, the next once one is
 * answered: Linear sends a picked option back as a plain reply, so the one on screen is the one it answers. The reminder
 * at 24 h and the block at 72 h are armed. The ticket waits, not blocked: the requester may answer as well as the team
 * (`answer_clarify`).
 */
function clarify(out: Decision, event: FactoryEvent, job: JobSpec, questions: ClarifyQuestion[]): Decision {
  out.events.push({ type: 'ticket.patched', patch: { clarify: { job: job.name, questions, at: event.at, answered: 0 } } });
  out.effects.push(askEffect(questions, 0));
  out.timers.push(
    { kind: 'clarify.remind', slot: 'clarify.remind', ms: CLARIFY_REMIND_MS, payload: { at: event.at } },
    { kind: 'clarify.expire', slot: 'clarify.expire', ms: CLARIFY_EXPIRE_MS, payload: { at: event.at } },
  );
  out.trace.push(`clarify: ${questions.length} question(s) asked after ${job.name}`);
  return out;
}

type Clarifying = TicketState & { clarify: NonNullable<TicketState['clarify']> };

/**
 * Whether a reply of the ticket's own session answers its `clarify` questions: while they wait. A question back
 * (`kind: question`) is none: it takes the question path, the questions stay open.
 */
function answersClarify(ticket: TicketState | undefined, kind?: MessageKind): ticket is Clarifying {
  return !!ticket?.clarify && !ticket.blocked && kind !== 'question';
}

/**
 * An authorized reply to the `clarify` questions (ORC-210), already kept for the agent: it answers the question on
 * screen, and becomes a decision of the ticket unless unsigned (I12: no run reads it as settled). The next question
 * follows; once each has its answer, the job that asked them reads the ticket again with them.
 */
function clarifyAnswer(out: Decision, event: FactoryEvent<'session.prompted'>, ticket: Clarifying, workflow: Workflow): Decision {
  const { questions, answered, job } = ticket.clarify;
  const decision = { question: questions[answered]!.question, answer: event.payload.body, author: event.payload.author, ...(event.actor ? { authorId: event.actor } : {}), at: event.at };
  const decisions = event.taint === 'untrusted' ? {} : { decisions: [...(ticket.decisions ?? []), decision] };
  const open = questions.length - answered - 1;
  out.events.push({ type: 'ticket.patched', patch: { ...decisions, clarify: open ? { ...ticket.clarify, answered: answered + 1 } : null } });
  if (open) {
    out.trace.push(`clarify: answered, ${open} question(s) still open`);
    out.effects.push(askEffect(questions, answered + 1));
    return out;
  }
  const next = workflow.jobs[job];
  // A version is frozen with the ticket (ORC-149): the job that asked is in it, unless the journal was written by another.
  out.trace.push(next ? `clarify: answered, ${job} reads the ticket again` : `clarify: answered, but ${job} is not in the workflow: nothing starts`);
  if (next) startRun(out, event, ticket, next, { input: 'feedback' });
  return out;
}

/**
 * A `clarify` timer (ORC-210). Only the round that armed it, still waiting: one answered or ended since (a block, an
 * undelegation, a move: `reduce`), or asked again since, does nothing. At 24 h the questions still open are asked again;
 * at 72 h the ticket is blocked on the job that asked them, which a reply relaunches (ORC-196).
 */
function clarifyTimer(out: Decision, fired: { kind: 'clarify.remind' | 'clarify.expire'; payload: { at?: number } }, ticket: TicketState | undefined, workflow: Workflow): Decision {
  const c = ticket?.clarify;
  if (!c || c.at !== fired.payload.at || ticket.blocked || !ticket.delegated) {
    out.trace.push(`timer.fired ${fired.kind}: no question of this round waits`);
    return out;
  }
  if (fired.kind === 'clarify.remind') {
    out.effects.push(askEffect(c.questions, c.answered, 'Reminder, still waiting for your answer. '));
    return out;
  }
  const open = c.questions.slice(c.answered);
  const asked = open.map((q) => q.question).join(' ');
  const reason = `${CLARIFY_EXPIRED} ${asked}`;
  return block(out, workflow, {
    kind: 'question',
    reason,
    job: c.job,
    step: 'clarify',
    tried: [`Asked ${c.questions.length} question(s) in the session, and again after 24 h.`],
    question: asked,
  });
}

/** What the session hears of a wait on blockers (ORC-363): what it waits for, and that nothing is asked. */
export function waitingBody(blockers: readonly Blocker[]): string {
  const them = blockers.length > 1;
  const list = blockers.map((b) => `${b.identifier} (${b.stateName})`).join(', ');
  return `This ticket is « blocked by » ${list} in Linear: I am waiting for ${them ? 'them' : 'it'} to be Done before starting, and will start on my own then. Nothing to answer; take the relation off to start without waiting.`;
}

/** The wait on blockers as the ticket records it (ORC-363): `start` is made once they are done. */
export const waitingOn = (blockers: readonly Blocker[], start: PendingJob) =>
  ({ type: 'ticket.patched', patch: { waitingOn: { blockers: blockers.map((b) => b.identifier), start } } }) as const;

/** Why the wait on blockers holds back `job` (ORC-363): any dev work but the start it waits for, which `blockers.done` makes. */
const heldByWait = (ticket: TicketState | undefined, job: JobSpec): string | undefined =>
  ticket?.waitingOn && job.queue === 'dev' ? `waiting on ${ticket.waitingOn.blockers.join(', ')}` : undefined;

/**
 * The ticket waits on the tickets it is « blocked by » that are not done (ORC-363): no block and no question, a thought in its
 * session. `blockers.done`, from the reconciliation, makes `start` then.
 */
function waitFor(out: Decision, blockers: readonly Blocker[], start: PendingJob): Decision {
  out.events.push(waitingOn(blockers, start));
  out.effects.push({ kind: 'activity', type: 'thought', body: waitingBody(blockers) });
  out.trace.push(`waiting on ${blockers.map((b) => b.identifier).join(', ')}: ${start.job} starts once done`);
  return out;
}

/**
 * The end of an AI review lens (ORC-183): its findings kept on the published commit it read (`verifiedSha`, what its
 * launch cloned), and published with the other lens's by the last lens of the step (`publishesReview`); then the job's end (`nextOf`).
 * A lens that handed back no findings list, or a ticket with no published commit, is blocked: a silent review is no review.
 *
 * The review loop (ORC-184): each lens's blocking findings are counted on the commit, and once the lens that publishes ends
 * with one standing, the fix of the review's failure edge starts in place of its end (`blockingFix`), one round of the review and CI loop; past
 * the bound, the ticket is blocked. A preset whose review has no failure edge goes on to Human Review.
 */
function reviewEnd(out: Decision, at: { event: FactoryEvent; ticket: TicketState | undefined; workflow: Workflow }, job: JobSpec, lens: ReviewLens, p: EventPayloads['run.finished']): Decision {
  const findings = p.output?.findings;
  const { ticket, workflow } = at;
  const sha = ticket?.verifiedSha;
  if (!findings || !sha) {
    const reason = sha ? `The AI review ${job.name} returned no findings list.` : `The AI review ${job.name} has no published commit to review.`;
    return block(out, workflow, { kind: 'failed', reason, job: job.name, tried: [`Started the run ${job.name} (${lens} lens).`] });
  }
  const publishes = publishesReview(workflow, job);
  out.effects.push({ kind: 'review', runId: p.runId, lens, sha, findings, ...(publishes ? { publish: true as const } : {}) });
  if (!hasReviewLoop(workflow)) return success(out, at, job, p.runId, p.output);
  // Each lens's count on the commit, the lens that publishes reading their sum.
  const counts = { ...(ticket?.reviewBlocking?.sha === sha ? ticket.reviewBlocking.counts : {}), [lens]: findings.filter(isBlocking).length };
  // What the fix contested of the previous round, its lenses have read now: the findings standing are this review's.
  out.events.push({ type: 'ticket.patched', patch: { reviewBlocking: { sha, counts }, ...(publishes && ticket?.contested ? { contested: null } : {}) } });
  const blocking = publishes ? blockingTotal(counts) : 0;
  const fix = blockingFix(workflow, job);
  if (!fix || !blocking) return success(out, at, job, p.runId, p.output);
  if (refused(ticket, fix)) {
    out.trace.push(`review: ${fix.name} refused, the PR is merged`);
    return out;
  }
  return loopRound(out, ticket, workflow, 'ciFixAttempts', () => startRun(out, at.event, ticket, fix, { input: fix.input }), (bound) => {
    out.trace.push(`review: ${fix.name} bound ${bound} reached`);
    const reason = `The AI review still has ${blocking} blocking finding${blocking === 1 ? '' : 's'} on ${sha.slice(0, 12)}, and the review and CI loop has used its ${bound} runs: I am not starting ${fix.name}.`;
    return block(out, workflow, {
      kind: 'limit',
      reason,
      job: fix.name,
      attempts: bound,
      tried: [`${bound} run(s) of the review and CI loop (fix-ci, fix-review, rebase).`, `AI review of ${sha.slice(0, 12)}: ${blocking} blocking finding(s), published on the PR.`],
    });
  });
}

/**
 * The end of `spec_draft` (ORC-212), then `spec_check`. A spec that fails it goes back to the job with what is wrong,
 * `limits.specCheckReturns` times, then the ticket is blocked. One that passes is a new version, without approval:
 * published in the session, it waits for a validator (`spec_review`, a human gate always at the MVP).
 */
function specEnd(out: Decision, at: { event: FactoryEvent; ticket: TicketState | undefined; workflow: Workflow }, job: JobSpec, p: EventPayloads['run.finished']): Decision {
  const { event, ticket, workflow } = at;
  const spec = p.output?.spec;
  const problems = specCheck(spec, ticket?.decisions ?? []);
  if (!spec || problems.length) {
    const used = ticket?.specCheckReturns ?? 0;
    const listed = problems.map((x) => `- ${x}`).join('\n');
    if (used < workflow.limits.specCheckReturns) {
      out.events.push({ type: 'ticket.patched', patch: { specCheckReturns: used + 1 } });
      // A session of its own (`session: new`): the refused draft goes with what is wrong, never the ticket's session.
      const inputText = spec ? `${listed}\n\nYour spec as it was refused:\n\n${formatSpec(spec)}` : listed;
      startRun(out, event, ticket, job, { input: 'spec_check', inputText });
      return out;
    }
    const reason = `The spec does not pass spec_check after ${used + 1} draft(s) of ${job.name}.`;
    return block(out, workflow, { kind: 'failed', reason, job: job.name, step: 'spec_check', attempts: used + 1, tried: problems });
  }
  const version = (ticket?.spec?.version ?? 0) + 1;
  // Nobody reviews it at the Rapide level (ORC-231): the preset approves the version, with what the level assumed written in `assumed`.
  const approved = rapide(workflow);
  const written: SpecVersion = approved
    ? { job: job.name, version, spec: { ...spec, assumed: [...new Set([...(spec.assumed ?? []), ...(ticket?.assumed ?? [])])] }, at: event.at, approval: { author: FANTOME_APPROVER, at: event.at } }
    : { job: job.name, version, spec, at: event.at };
  out.events.push({ type: 'ticket.patched', patch: { spec: written, ...(ticket?.specCheckReturns ? { specCheckReturns: 0 } : {}) } });
  // What the drafts read is in this spec now (ORC-516): the steps that follow work on it.
  const drafted = ticket?.humanInbox.filter((i) => i.drafting) ?? [];
  if (drafted.length) out.events.push({ type: 'feedback.consumed', items: drafted });
  if (approved) {
    out.trace.push(`spec_review: version ${version} approved by ${FANTOME_APPROVER} (level rapide), ${written.spec.assumed!.length} assumption(s)`);
    return success(out, at, job, p.runId);
  }
  out.effects.push({ kind: 'publish_spec', version, spec, ...(ticket?.risk ? { risk: ticket.risk } : {}) });
  out.trace.push(`spec_review: version ${version} published, waiting for a validator`);
  return out;
}

/** The spec being drafted again: its approval gone, it waits for the next version, which a start in the queue does not show. */
const redrafted = ({ approval: _, ...spec }: SpecVersion): SpecVersion => ({ ...spec, drafting: true });

/**
 * `/approve`, `/changes <comment>` and `/reject` (ORC-212): the spec gate, reserved for a designated validator, never
 * the run's initiator (`validate_spec`, ORC-186), in the ticket's session, where the spec is published. Checked even
 * without resolved roles: a gate never opens by default. Approving starts the step after the gate (`tests`); a
 * `/changes` drafts a new version, `limits.specChanges` rounds at most before a block, and stops the work in flight
 * when the version it changes was approved: the run starts again from the review. A `/reject` blocks on the draft.
 */
function specCommand(out: Decision, event: FactoryEvent<'command'>, ticket: TicketState | undefined, workflow: Workflow, matrix: AuthzMatrix): Decision {
  const { name, body, linearSessionId, author } = event.payload;
  const arg = commandOf(body) ?? '';
  const channel: Channel = !!ticket?.linearSessionId && linearSessionId === ticket.linearSessionId ? 'linear_session' : 'linear';
  if (!authorize(out, { ...event, roles: event.roles ?? [] }, ticket, 'validate_spec', channel, matrix)) return out;
  const answer = (text: string) => out.effects.push({ kind: 'activity', type: 'response', body: text, linearSessionId });
  const spec = ticket?.delegated && !ticket.blocked ? ticket.spec : undefined;
  const job = spec && workflow.jobs[spec.job];
  // Kept as any reply (I6), the factory's own: an accepted change goes to the drafting agent apart (`specChanges`).
  if (ticket && event.payload.kind) keepMessage(out, event, 'session');
  if (!ticket || !spec || !job) {
    answer(ticket?.blocked ? 'No spec waits for review: the ticket is blocked. Reply in this thread, without a command, and the step it is blocked at starts again.' : 'No spec waits for review on this ticket.');
    return out;
  }
  if (spec.drafting) {
    answer('A new version of the spec is being drafted: wait for it.');
    return out;
  }
  if (name === CHANGES) return specChanges(out, event, ticket, workflow, { spec, job, answer });
  if (spec.approval) {
    answer(`Version ${spec.version} of the spec is already approved, by ${spec.approval.author}.`);
    return out;
  }
  // `/approve 2`: the version read, which must be the one waiting.
  if (/^\d+$/.test(arg) && Number(arg) !== spec.version) {
    answer(`Version ${arg} is not the one waiting for review: version ${spec.version} is. Read it, then reply \`${name}\` again.`);
    return out;
  }
  if (name === REJECT) {
    const reason = `Spec version ${spec.version} rejected by ${author}.`;
    answer(`${reason} I stop here; reply in this thread to have it drafted again.`);
    return block(out, workflow, { kind: 'stopped', reason, job: job.name, step: 'spec_review', tried: [`Published version ${spec.version} of the spec.`], question: 'What should the spec say instead? Reply here and I will draft it again.' });
  }
  out.events.push({ type: 'ticket.patched', patch: { spec: { ...spec, approval: { author, ...(event.actor ? { authorId: event.actor } : {}), at: event.at } }, ...(ticket.specChanges ? { specChanges: 0 } : {}) } });
  out.trace.push(`spec_review: version ${spec.version} approved by ${event.actor}`);
  answer(`Spec version ${spec.version} approved by ${author}: its acceptance criteria become the tests.`);
  // The approval is the gate passing: the chain goes on past `spec_review`.
  return success(out, { event, ticket, workflow }, job, undefined, undefined, true);
}

/** `/changes <comment>`: the comment goes to the drafting agent through the human inbox (ORC-180), as an instruction. */
function specChanges(out: Decision, event: FactoryEvent<'command'>, ticket: TicketState, workflow: Workflow, at: { spec: SpecVersion; job: JobSpec; answer: (text: string) => void }): Decision {
  const { spec, job, answer } = at;
  const comment = event.payload.body.trim();
  if (!comment) {
    answer('Say what to change: `/changes <comment>`.');
    return out;
  }
  const used = ticket.specChanges ?? 0;
  const bound = workflow.limits.specChanges;
  if (used >= bound) {
    const reason = `The spec was changed ${bound} times without approval.`;
    return block(out, workflow, { kind: 'limit', reason, job: job.name, step: 'spec_review', attempts: bound, tried: [`${bound} rounds of /changes.`], question: 'Can the ticket be settled first? Reply here and I will draft the spec again.' });
  }
  keepMessage(out, event, 'session', { body: comment, kind: 'instruction' });
  // A change to the approved spec during the run (ORC-212): the work on it stops, a start still in the queue too
  // (`stop_run`), and the run starts again from the review.
  if (spec.approval) {
    out.events.push({ type: 'work.cancelled' });
    out.effects.push({ kind: 'stop_run' });
  }
  out.events.push({ type: 'ticket.patched', patch: { specChanges: used + 1, spec: redrafted(spec) } });
  out.trace.push(`spec_review: changes asked by ${event.actor}, round ${used + 1} of ${bound}`);
  answer(`Noted: I am drafting version ${spec.version + 1} of the spec.`);
  // Its own session (`session: new`): the draft and the comment are in its prompt, the ticket's session is not resumed.
  startRun(out, event, ticket, job, { input: 'feedback' });
  return out;
}

/**
 * The `red` check found no red for the right reason (ORC-123). In measure mode the run goes on, and the decision's
 * trace says what the check would have blocked, a step outside the tests (`scope`) included: measuring never blocks.
 * But a criterion of the approved spec without its red test (`criteria`, ORC-502) goes back to the job in both modes, on the
 * same counter; once it is spent, measure mode goes on. In blocking mode, the job goes back with the verdict, `red.attempts` checks at most, then the ticket is blocked.
 * A check that could not run (`infra`), or that the repository's `.factory/config.yml` gives nothing to run (`repo_config`, ORC-495), is no
 * verdict: blocked in both modes, the agent never resumed for it.
 */
function redFailed(out: Decision, at: { event: FactoryEvent<'verify.failed'>; ticket: TicketState | undefined; workflow: Workflow }, job: JobSpec, red: NonNullable<JobSpec['red']>): Decision {
  const { red: cause = 'error', failures, runId } = at.event.payload;
  // A correction of a frozen test conflict runs on code already written (ORC-499): its red is measured, whatever the mode.
  const correcting = at.ticket?.frozenConflict?.report !== undefined;
  const used = at.ticket?.redAttempts ?? 0;
  const retry = used + 1 < red.attempts;
  // A criterion of the spec without its red test (ORC-502) goes back to `tests` in measure mode too, while the counter lasts.
  if (!RED_NO_VERDICT.has(cause) && (correcting || (red.mode === 'measure' && !(cause === 'criteria' && retry)))) {
    out.trace.push(`red: would have blocked (${cause}), ${correcting ? 'a frozen test correction' : 'measure mode'}: the run goes on`);
    return frozenThenSuccess(out, at, job, runId, undefined, at.event.payload.frozen, at.event.payload.frozenTouched);
  }
  if (at.ticket?.blocked) return keepsBlock(out, job.name);
  // The repository's to fix (ORC-495): its `.factory/config.yml` gives the check nothing to run, which no attempt of the agent changes.
  if (cause === 'repo_config') return block(out, at.workflow, { kind: 'repo_config', reason: `${REPO_CONFIG_REFUSED}${failures[0]?.output ?? ''}`, job: job.name, step: 'red', tried: triedFailures(failures) });
  if (cause === 'infra') {
    const reason = `The red check of ${job.name} could not run: infrastructure failure, not the agent's fault.`;
    return block(out, at.workflow, { kind: 'infra', reason, job: job.name, step: 'red', tried: triedFailures(failures) });
  }
  if (retry) {
    out.events.push({ type: 'ticket.patched', patch: { redAttempts: used + 1 } });
    startRun(out, at.event, at.ticket, job, { input: 'verify_failures', inputText: JSON.stringify(failures), resume: true });
    return out;
  }
  const reason = `Red not verified after ${red.attempts} attempts of ${job.name}.`;
  return block(out, at.workflow, { kind: 'red', ...failedChecks(reason, failures), job: job.name, step: 'red', attempts: red.attempts });
}

/** `tests` refusing twice a frozen test conflict `build` reported (ORC-499): the test holds, a human settles it. */
const FROZEN_REFUSALS = 2;

/** The conflict `build` reported (ORC-499), as the prompt of `tests` shows it. */
function formatFrozenConflict(c: FrozenConflict): string {
  return [
    `The \`build\` step reports that these frozen tests cannot pass: ${c.tests.map(mdCode).join(', ')}.`,
    `Why: ${c.why}`,
    `Criterion of the spec at stake: ${c.criterion}`,
    `Correction it proposes: ${c.fix}`,
  ].join('\n');
}

/**
 * A frozen test the step that writes code cannot pass (ORC-499): back to the step that writes the tests, the conflict in its prompt,
 * on the preset's `frozenConflict` edge. Undefined when the preset has none, or its counter is spent: the question goes to a human.
 */
function frozenConflictReturn(out: Decision, event: FactoryEvent, ticket: TicketState | undefined, workflow: Workflow, job: JobSpec, conflict: FrozenConflict): Decision | undefined {
  const step = workflow.preset.steps.find((s) => s.id === job.step);
  const tests = step && frozenConflictEdge(step, workflow.preset) ? reactionJob(workflow, 'frozenConflict') : undefined;
  if (!tests) return undefined;
  const used = ticket?.frozenConflict ?? { returns: 0, refusals: 0 };
  if (used.returns >= workflow.limits.frozenConflicts || used.refusals >= FROZEN_REFUSALS) return undefined;
  const report = formatFrozenConflict(conflict);
  out.events.push({ type: 'ticket.patched', patch: { frozenConflict: { returns: used.returns + 1, refusals: used.refusals, report } } });
  out.trace.push(`frozen test conflict reported by ${job.name}: back to ${tests.name} (${used.returns + 1}/${workflow.limits.frozenConflicts})`);
  startRun(out, event, ticket, tests, { input: 'frozen_conflict', inputText: report });
  return out;
}

/**
 * The end of `tests` sent a frozen test conflict (ORC-499). A refusal (the test holds against the spec) resumes the step that writes
 * code with it, the second one blocks; a correction goes through the red check, its judgement kept for the freeze
 * (`frozenCorrection`). Undefined: the end goes on as any end of `tests`.
 */
function frozenVerdict(out: Decision, event: FactoryEvent, ticket: TicketState, workflow: Workflow, job: JobSpec, output: AgentOutput | undefined): Decision | undefined {
  const { returns, refusals, report = '' } = ticket.frozenConflict!;
  const verdict = output?.frozen_verdict;
  const build = nextOf(workflow, job).run;
  if (verdict?.verdict !== 'refused' || !build) {
    if (verdict) out.events.push({ type: 'ticket.patched', patch: { frozenConflict: { returns, refusals, report, judgement: verdict.why } } });
    return undefined;
  }
  out.events.push({ type: 'ticket.patched', patch: { frozenConflict: { returns, refusals: refusals + 1 } } });
  if (refusals + 1 >= FROZEN_REFUSALS) {
    const reason = `The ${job.name} step refused ${FROZEN_REFUSALS} times to change a frozen test ${build.name} cannot pass: it holds against the spec. Its last word: ${verdict.why}`;
    const question = `Can you settle it: change the test (a designated maintainer sends ${REFREEZE} once it is fixed), or say here how the code must meet it?`;
    return block(out, workflow, { kind: 'question', reason, job: build.name, tried: [`Sent the conflict ${build.name} reported back to ${job.name}, ${refusals + 1} times.`], question });
  }
  out.trace.push(`frozen test conflict: ${job.name} refuses, ${build.name} resumes with its verdict`);
  const text = `${report}\n\nThe \`${job.name}\` step judged the tests against the approved spec and keeps them as they are: ${verdict.why}\nThe code must change to pass them.`;
  startRun(out, event, ticket, build, { input: 'frozen_verdict', inputText: text, resume: true });
  return out;
}

/**
 * The red check read the tests after a correction `tests` made to a frozen test (ORC-499). A frozen file leaves the freeze only
 * through a human (I3): on \`factory/default\` the freeze keeps it, takes in the new tests alone, and the ticket waits for a designated
 * maintainer's \`/refreeze\`, with the judgement and the files; at the Rapide level (\`factory/fantome\`), where nobody answers, the
 * preset approves the change itself, as it approves its spec. A correction that touched no frozen file or harness needs neither.
 * `touched`: the frozen files and harness the correction changed or deleted, as the red check read them (`frozenChanges`).
 * Undefined: no correction under way.
 */
function frozenCorrection(out: Decision, at: { event: FactoryEvent; ticket: TicketState | undefined; workflow: Workflow }, job: JobSpec, frozen: FrozenTests | undefined, touched: readonly string[] | undefined): Decision | undefined {
  const { ticket, workflow } = at;
  const c = ticket?.frozenConflict;
  if (c?.report === undefined) return undefined;
  out.events.push({ type: 'ticket.patched', patch: { frozenConflict: { returns: c.returns, refusals: c.refusals } } });
  const old = ticket?.frozenTests;
  if (!old || !frozen) return undefined;
  const changed = new Set(touched);
  const build = nextOf(workflow, job).run;
  // `build` resumes its session with what became of its report: the tests it must pass now. On a ticket blocked meanwhile, the
  // block keeps it for its lift (`startNext`), as any end of the red check.
  const resume = (): Decision => {
    // No judgement: `tests` ended without a `frozen_verdict`, so nothing says it corrected anything.
    const what = c.judgement ? `corrected the tests: ${c.judgement}` : 'gave no verdict on the report.';
    const text = `${c.report}\n\nThe \`${job.name}\` step ${what}\nThe tests frozen now are the ones to pass.`;
    if (build && ticket?.blocked) startNext(out, at.event, ticket, build);
    else if (build) startRun(out, at.event, ticket, build, { input: 'frozen_verdict', inputText: text, resume: true });
    return out;
  };
  if (rapide(workflow)) {
    // What the correction changed, and nothing else: a frozen file or harness the branch changed before it keeps its print, and the
    // freeze its commit, so that `factory/tests-gelés` still reads every change since the first freeze.
    const files = { ...newTestsOnly(frozen).files, ...old.files };
    for (const p of changed) {
      const print = frozen.files[p];
      if (print === undefined) delete files[p];
      else files[p] = print;
    }
    out.trace.push(`frozen test conflict: ${FANTOME_APPROVER} refreezes ${changed.size} files changed at ${frozen.sha}`);
    out.events.push({ type: 'ticket.patched', patch: { frozenTests: { ...old, files, ...frozenDecisions(ticket), ...frozenCriteria(ticket, old.criteria), refrozenBy: FANTOME_APPROVER } } });
    return resume();
  }
  // The new tests alone: a frozen file or harness touched keeps its print, and no harness comes in without a refreeze.
  freeze(out, ticket, newTestsOnly({ ...frozen, files: Object.fromEntries(Object.entries(frozen.files).filter(([p]) => !changed.has(p))) }));
  if (changed.size === 0) return resume();
  // Already blocked: it keeps its reason and gets no second notice, and build waits for its lift, where `factory/tests-gelés`
  // names the frozen files the correction touched.
  if (ticket?.blocked) return resume();
  const name = build?.name ?? job.name;
  const files = [...changed].map(mdCode).join(', ');
  const reason = `A frozen test ${name} could not pass: the ${job.name} step corrected it.${c.judgement ? ` Its judgement: ${c.judgement}` : ''} The freeze changes only with a designated maintainer's ${REFREEZE}.`;
  // `/refreeze` reads every frozen file and harness at the branch head (`withFreeze`), not only these: the question says so.
  const question = `Can a designated maintainer review the change to ${files} at commit ${mdCode(frozen.sha)}, check that no other frozen file or harness changed since the freeze (${REFREEZE} takes them all as the branch head has them), then send ${REFREEZE} and reply here to resume ${name}?`;
  return block(out, workflow, { kind: 'question', reason, job: name, tried: [`Sent the conflict ${name} reported back to ${job.name}, which corrected the tests.`], question });
}

/** The end of a red check that lets the run go on: the freeze, unless a correction of a frozen test is under way (ORC-499), then the build. */
function frozenThenSuccess(out: Decision, at: { event: FactoryEvent; ticket: TicketState | undefined; workflow: Workflow }, job: JobSpec, runId: string, output: AgentOutput | undefined, frozen: FrozenTests | undefined, touched?: readonly string[]): Decision {
  const held = frozenCorrection(out, at, job, frozen, touched);
  if (held) return held;
  // A correction's read (`touched` given, ORC-499) holds every harness: whose return was dropped meanwhile, a freeze already there
  // takes its new tests alone. Only that read: an older row is replayed as it was decided.
  freeze(out, at.ticket, frozen && touched !== undefined && at.ticket?.frozenTests ? newTestsOnly(frozen) : frozen);
  return success(out, at, job, runId, output);
}

/**
 * A check that failed on a ticket blocked meanwhile (ORC-416): the launch would refuse its fix, so none starts and no attempt
 * is counted, and the block there stays, a dead letter's that `factory run repair` lifts included.
 */
function keepsBlock(out: Decision, job: string): Decision {
  out.trace.push(`verify.failed on ${job}: the ticket is blocked, no fix started, its block kept`);
  return out;
}

/**
 * Records the freeze read after `red` (ORC-131), once the run goes on to the build. A freeze already there keeps its
 * commit and fingerprints, the new files are added: only a maintainer's `/refreeze` takes a file out of the freeze (I3).
 */
function freeze(out: Decision, ticket: TicketState | undefined, frozen: FrozenTests | undefined): void {
  if (!frozen) return;
  const old = ticket?.frozenTests;
  const decisions = frozenDecisions(ticket);
  // The old freeze keeps its rules (ORC-342): its harness is the one it was made with.
  out.events.push({ type: 'ticket.patched', patch: { frozenTests: { ...(old ? { ...old, files: { ...frozen.files, ...old.files } } : frozen), ...decisions, ...frozenCriteria(ticket, old?.criteria) } } });
}

/**
 * The acceptance criteria of the approved spec (ORC-212), frozen with the tests that translate them. As the files, a later
 * freeze adds the new ones to those already frozen: the tests of a criterion changed since stay frozen until `/refreeze`.
 */
function frozenCriteria(ticket: TicketState | undefined, kept: readonly string[] = []): { criteria?: readonly string[] } {
  const approved = ticket?.spec?.approval ? (ticket.spec.spec.criteria ?? []) : [];
  const criteria = [...kept, ...approved.filter((c) => !kept.includes(c))];
  return criteria.length ? { criteria } : {};
}

/** The answers to `clarify` (ORC-210), frozen with the tests they decided: the ticket's, as they are at the freeze or the refreeze. */
const frozenDecisions = (ticket: TicketState | undefined) => (ticket?.decisions?.length ? { decisions: ticket.decisions } : {});

/** A run in the ticket's worktree goes through `factory/tests-gelés` once frozen (ORC-131), verify commands or not. */
export function goesThroughFreeze(ticket: TicketState | undefined, job: JobSpec): boolean {
  return !!ticket?.frozenTests && job.workspace === 'worktree';
}

/**
 * A diff of the verification configuration (ORC-198) whose class asks a designated maintainer's `/refreeze`, with a path the
 * freeze of a `/refreeze` does not hold: publication waits. Once refrozen, `factory/tests-gelés` holds those files as approved.
 */
function unapprovedConfig(ticket: TicketState | undefined, diffClass: ClassifiedDiff): boolean {
  const frozen = ticket?.frozenTests;
  // Each path in a maintainer's freeze, where the check holds it; one outside (`.factory/**`, a workflow) was never approved.
  // The fantome's own refreeze of a frozen test correction (ORC-499) is no maintainer's.
  const byMaintainer = !!frozen?.refrozenBy && frozen.refrozenBy !== FANTOME_APPROVER;
  return needsRefreeze(diffClass.class, factoryDefault.approvers) && !(byMaintainer && diffClass.paths.every((p) => p in frozen.files));
}

/** The block of a refused publication: no job of its own, what relaunches it is a job that writes (`owedMove`), the reaction's. */
function publicationBlock(reason: string, job: string): Block {
  return { kind: 'other', reason, step: 'publish', tried: [`Publication of the commit of ${job}.`] };
}

/** The block of a diff of the verification configuration held before publication (ORC-198): a refused publication, its relaunch the same. */
function configGate(diffClass: ClassifiedDiff, job: string): Block {
  const named = diffClass.paths.slice(0, CLASS_PATHS).map(mdCode).join(', ') + (diffClass.paths.length > CLASS_PATHS ? `, and ${diffClass.paths.length - CLASS_PATHS} more` : '');
  const reason = `Publication held: this diff changes the verification configuration (${named}). A designated maintainer reviews it and sends ${REFREEZE}, which freezes it as it is.`;
  return publicationBlock(reason, job);
}

/**
 * `/refreeze` (ORC-131): the freeze read at the branch's head before the decision replaces the old one, for a designated
 * maintainer only (ORC-186). Checked even on an event without resolved roles: a freeze never opens by default.
 */
function refreeze(out: Decision, event: FactoryEvent<'command'>, ticket: TicketState | undefined, matrix: AuthzMatrix): Decision {
  if (!authorize(out, { ...event, roles: event.roles ?? [] }, ticket, 'refreeze', 'linear', matrix)) return out;
  if (event.payload.kind) keepMessage(out, event, 'session');
  const { frozen, linearSessionId } = event.payload;
  const answer = (body: string) => out.effects.push({ kind: 'activity', type: 'response', body, linearSessionId });
  if (!frozen) {
    answer('Nothing to refreeze: this ticket has no freeze or no working branch.');
    return out;
  }
  const count = Object.keys(frozen.files).length;
  out.trace.push(`refreeze by ${event.actor}: ${count} files frozen at ${frozen.sha}`);
  // Who refroze (ORC-198): the approval a diff of the verification configuration waits for before publication.
  out.events.push({ type: 'ticket.patched', patch: { frozenTests: { ...frozen, ...frozenDecisions(ticket), ...frozenCriteria(ticket), refrozenBy: event.actor! } } });
  answer(`Refrozen: ${count} files, as of commit ${frozen.sha.slice(0, 12)}. The next verification starts from this freeze.`);
  return out;
}

/** A block, in fields. `job`: the step a reply resumes, and the step the comment names unless `step` says otherwise. */
type Block = Omit<Parameters<typeof blockFacts>[0], 'step'> & { kind: BlockKind } & ({ job: string; step?: string } | { job?: undefined; step: string });

/** What a run's end says of its block: its job is the caller's. */
type RunBlock = Pick<Block, 'kind' | 'reason' | 'tried' | 'question'>;

function block(out: Decision, workflow: Workflow, b: Block): Decision {
  out.events.push({ type: 'ticket.blocked', reason: b.reason, kind: b.kind, ...(b.job ? { job: b.job } : {}) });
  out.effects.push({ kind: 'block_comment', block: blockFacts({ ...b, step: b.step ?? stepOf(workflow, b.job!) }) });
  return out;
}

/**
 * A `settle` that died (ORC-339): its retries spent, a pending job with no run would hold the ticket's messages for
 * good, in silence. The ticket is blocked on that job instead; the job stays pending, all of it (its input, its
 * restrictions), and a reply starts that very job (`startReaction`). Anything else: only logged.
 */
function stuckPending(out: Decision, ticket: TicketState, workflow: Workflow, { error, attempts, queued }: EventPayloads['effect.failed']): Decision {
  const pending = ticket.pendingJob;
  if (!pending || !ticket.delegated || ticket.activeRunId || ticket.verifyingRunId || ticket.blocked || settledTicket(ticket)) return out;
  // Queued before it died (ORC-359): the queue launches it, and its run takes it off the ticket. A block would refuse that start.
  if (queued) {
    out.trace.push(`effect.failed (settle): its pending ${pending.job} is queued, nothing blocked`);
    return out;
  }
  const reason = `Error: the pending ${pending.job} could not be started: ${error}`;
  if (pending.askedBy) out.effects.push({ kind: 'activity', type: 'response', body: reason, linearSessionId: pending.askedBy });
  return block(out, workflow, {
    kind: 'stuck',
    reason,
    job: pending.job,
    tried: [`Starting ${pending.job}, ${attempts} times.`],
    question: 'Can you reply here once the factory is healthy again?',
  });
}

/** A wait for a repo: only an action lifts it, no job of the ticket has started. */
function askForRepo(out: Decision, reason: string, question: string, tried: string): void {
  out.effects.push({ kind: 'block_comment', block: { ...blockFacts({ reason, step: 'intake', tried: [tried], question }), waits: true } });
}

/** Failed checks, the block's fields. */
const failedChecks = (reason: string, failures: VerifyFailure[]) => ({ reason, tried: triedFailures(failures) });

/** The preset step of a job, by its own name when it is out of the preset. */
export const stepOf = (workflow: Workflow, job: string): string => workflow.jobs[job]?.step ?? job;

/** The step of the preset that rebases a ticket's branch on the default branch (ORC-146). */
const REBASE = 'rebase';

/** The check after a job: the ones a fix and a rebase go through have their own steps in the preset. */
const checkOf = (workflow: Workflow, job: string): string => {
  const step = stepOf(workflow, job);
  return step === 'fix' || step === REBASE ? `verify_${step}` : 'verify';
};

/** What each conflict the rebase step stops on says in its block (ORC-146). */
const CONFLICTS: Record<ConflictCase, string> = {
  logic: 'the two sides contradict each other',
  migrations: 'two migrations change the same schema',
  scope: "the resolution goes beyond the ticket's scope",
};

/** An error's message as a sentence of a reason: capitalised, a full stop. */
const sentence = (error: string): string => `${error[0]?.toUpperCase() ?? ''}${error.slice(1)}.`;

const triedFailures = (failures: VerifyFailure[]): string[] => failures.map((f) => `\`${f.command}\` (${exitOf(f)})`);

/**
 * Whether a block keeps the `done` of the code run it caught in flight, checked and published, the ticket still blocked
 * (ORC-403): every kind says, a new one too. A stop, a pause, a take-over, a closed PR and a human's push stopped the run:
 * what it did after is not the factory's to publish, and a push's own check is under way. A question journaled before ORC-400
 * (`asked`) is the run's own: its turn ended on it. A block from before kinds (ORC-345), or of a kind this version does not
 * know, keeps what it decided: dropped.
 */
const KEEPS_DONE = {
  question: true, contested: true, conflict: true, red: true, infra: true, limit: true, loop: true, failed: true, pickup: true, repo_config: true,
  dead_letter: true, other: true, stuck: true, ci_bound: true, budget: true, environment: true,
  stopped: false, paused: false, taken_over: false, pr_closed: false, human_push: false, asked: false,
} satisfies Record<BlockKind, boolean>;

/** Whether the `done` of `job`'s run is kept on `ticket`, blocked meanwhile: an intake, a spec or a lens publishes nothing, dropped as before. */
const keepsDone = (ticket: TicketState, job: JobSpec): boolean => publishes(job) && !!ticket.blockKind && KEEPS_DONE[ticket.blockKind] === true;

/**
 * A dev run's end read through its closed outcome (ORC-289): the `RunOutcome` it decides as, or the block
 * it ends in. Without `attempt` (rows written before it), `outcome` decides as before. `errored` is the
 * infrastructure's: blocked, never handed back to the agent. A success without output stays a success
 * until the job is `structuredOutput` (ORC-191/ORC-192 make every agent submit).
 */
function attemptDecision(p: EventPayloads['run.finished'], job: JobSpec): RunOutcome | RunBlock {
  const question = p.output?.question ?? '';
  switch (p.attempt) {
    case 'succeeded':
      return 'success';
    case 'failed':
      return p.outcome === 'success' && !job.structuredOutput ? 'success' : 'failure';
    case 'timeout':
      return 'limit';
    case 'errored': {
      const reason = `The run ${job.name} was interrupted: infrastructure failure, not the agent's fault.`;
      return { kind: 'infra', reason, tried: [`Started the run ${job.name}: its process stopped without a result.`] };
    }
    case 'needs_input': {
      // A rebase the agent stops on one of the three conflicts a human decides (ORC-146): a block of its own kind.
      // Another step that reports one asks a question: the conflict is the rebase step's, started by its event.
      const conflict = p.output?.reason === 'conflict' && job.step === REBASE ? p.output.conflict : undefined;
      if (conflict) {
        const reason = `Conflict with the default branch left to a human: ${CONFLICTS[conflict]}.`;
        return { kind: 'conflict', reason, tried: [`Started the run ${job.name}: the agent stops the rebase (\`${conflict}\`).`], question: question || undefined };
      }
      return { kind: 'question', reason: "Waiting for an answer to the agent's question.", tried: [`Started the run ${job.name}: the agent asks for a clarification.`], question: question || undefined };
    }
    case 'spec_impossible':
      return {
        kind: 'contested',
        reason: 'The agent disputes the ticket: it cannot honestly be done as written.',
        tried: [`Started the run ${job.name}: the agent returns \`spec_impossible\`.`],
        question: [question, 'Can you fix the ticket, or clarify what is expected?'].filter(Boolean).join(' '),
      };
    default:
      return p.outcome;
  }
}

/**
 * The block of an attempt the detector stopped (ORC-136), judged on the fact journaled with its end against the
 * bound of the frozen workflow. An event without the fact (rows written before it) is no stagnation: the attempt's
 * outcome decides, so a replay decides as it did.
 */
function stagnationBlock(p: EventPayloads['run.finished'], workflow: Workflow): RunBlock | undefined {
  const seen = p.stagnation;
  if (!seen) return undefined;
  if (seen.kind === 'silent') {
    const reason = `The run ${p.job} has written nothing for ${Math.round(seen.silentMs / 60_000)} min: the agent no longer responds, its container is still running.`;
    return { kind: 'limit', reason, tried: [`Stopped the run ${p.job} after ${Math.round(seen.silentMs / 60_000)} min of silence.`] };
  }
  if (seen.count < workflow.limits.repeatedFailures) return undefined;
  const reason = `Loop: same command, same failure, ${seen.count} times, with no code change.`;
  return { kind: 'loop', reason, tried: [`\`${seen.command}\`, ${seen.count} times`] };
}

/**
 * Events a human sends: unblocking the ticket, they give the review and CI loop its whole bound back (ORC-270, ORC-184). A review
 * on the PR never unblocks (ORC-190): authorized, in Human Review, it starts work as a reply does, and gives that bound back
 * when it arms its round (`startReaction`).
 */
const HUMAN_RELAUNCH = new Set<EventType>(['session.prompted', 'ticket.commented', 'status.changed', 'ticket.delegated', 'pr.reviewed']);

/** A human's relaunch of a blocked ticket: those events, and a mention that answers the block (ORC-415). */
const relaunchedByHuman = (event: FactoryEvent, ticket: TicketState): boolean => HUMAN_RELAUNCH.has(event.type) || repliesToBlock(event, ticket);

/** The human review loop starts over with its whole bound (ORC-190); nothing is recorded when its count is already 0 or absent. */
function resetHumanRounds(out: Decision, ticket: TicketState | undefined): void {
  if (ticket?.humanReviewRounds) out.events.push({ type: 'ticket.patched', patch: { humanReviewRounds: 0 } });
}

/** The review and CI loop starts over with its whole bound (ORC-270, ORC-184); nothing is recorded when its count is already 0. */
function resetRedCi(out: Decision, ticket: TicketState | undefined): void {
  if ((ticket?.ciFixAttempts ?? 0) > 0) out.events.push({ type: 'ticket.patched', patch: { ciFixAttempts: 0 } });
}

/**
 * Work starts again on a blocked ticket. Relaunched by a human (a reply, a status change), the
 * red-CI count and the « Loop » guard reset; by a machine event (a timer, red CI itself), it does not, or a timer armed before
 * the block would undo it.
 */
function unblock(out: Decision, event: FactoryEvent, ticket: TicketState): void {
  out.events.push({ type: 'ticket.unblocked' });
  if (relaunchedByHuman(event, ticket)) giveBoundsBack(out, ticket);
}

/** What a human relaunch of a blocked ticket gives back (`unblock`), even when the lift waits on blockers (ORC-432, `startReaction`). */
function giveBoundsBack(out: Decision, ticket: TicketState): void {
  resetRedCi(out, ticket);
  // The human review rounds too (ORC-190): the reply to their own bound relaunches on the feedback it kept.
  resetHumanRounds(out, ticket);
  // The « Loop » guard starts over too (ORC-187); `null`, not undefined, survives the JSON of the journal.
  if (ticket.repeatedFailure) out.events.push({ type: 'ticket.patched', patch: { repeatedFailure: null } });
  // The red loop too (ORC-123).
  if (ticket.redAttempts) out.events.push({ type: 'ticket.patched', patch: { redAttempts: 0 } });
  // The lease's relaunch too (ORC-220), and the relaunches after a cut, which nothing else gives back.
  if (ticket.leaseRelaunches) out.events.push({ type: 'ticket.patched', patch: { leaseRelaunches: 0 } });
  if (ticket.cutRelaunches?.length) out.events.push({ type: 'ticket.patched', patch: { cutRelaunches: [] } });
  // And the relaunches at a usage reset (ORC-340): a human's resume is not blocked again at the first cut.
  if (ticket.usageRelaunches) out.events.push({ type: 'ticket.patched', patch: { usageRelaunches: null } });
  // And the spec's bounds (ORC-212): the draft a reply relaunches gets its return and its rounds back.
  if (ticket.specCheckReturns) out.events.push({ type: 'ticket.patched', patch: { specCheckReturns: 0 } });
  if (ticket.specChanges) out.events.push({ type: 'ticket.patched', patch: { specChanges: 0 } });
  // And the returns to the tests after a frozen test conflict (ORC-499).
  // A return under way is dropped with them: a step the human relaunches is no verdict on it.
  if (ticket.frozenConflict) out.events.push({ type: 'ticket.patched', patch: { frozenConflict: null } });
}

/** The relaunches still in the window at the time of the event: never the clock, so that a replay decides the same. */
function recentCuts(ticket: TicketState, at: number): number[] {
  return (ticket.cutRelaunches ?? []).filter((t) => t > at - CUT_WINDOW_MS);
}

/** The bound of the relaunches after a cut is reached (ORC-220): no agent, and a human hears why. */
function blockOnCuts(out: Decision, workflow: Workflow, job: string, step = stepOf(workflow, job)): Decision {
  const reason = `Too many relaunches after a cut: ${CUT_RELAUNCHES} in ${CUT_WINDOW_MS / 60_000} min.`;
  return block(out, workflow, {
    kind: 'limit',
    reason,
    job,
    step,
    attempts: CUT_RELAUNCHES,
    tried: [`${CUT_RELAUNCHES} automatic relaunches after a cut.`],
    question: `${PRODUCT_NAME} or its runner keeps restarting: is the daemon back (reply "yes" and I will resume)?`,
  });
}

/** How many relaunches an expired lease gets before the ticket is blocked (ORC-220). */
const LEASE_RELAUNCHES = 1;

/**
 * An attempt gone without a result (ORC-220). A dev step starts again from the ticket's session, unless nothing
 * should run on the ticket any more. An expired lease has its own bound of one, and every relaunch counts against
 * the bound of the window, a restart included: no fault of the attempt, but an agent launched all the same. A question
 * is not asked again by itself (ORC-277): its thread is told, once, by an effect.
 */
function attemptLost(out: Decision, event: FactoryEvent<'run.lost'>, ticket: TicketState | undefined, workflow: Workflow): Decision {
  const { job: jobName, runId, cause } = event.payload;
  const job = workflow.jobs[jobName];
  if (!job) return out;
  if (job.queue !== 'dev') {
    const why = cause === 'restart' ? `${PRODUCT_NAME} restarted during my answer.` : 'The runner of my answer no longer responds.';
    out.effects.push({ kind: 'activity', type: 'error', body: `${why} Ask the question again in this thread.`, runId });
    return out;
  }
  if (!ticket?.delegated || ticket.blocked || refusesDevWork(ticket, job)) {
    out.trace.push(`run.lost: ${jobName} not started again, nothing should run on the ticket`);
    return out;
  }
  const used = ticket.leaseRelaunches ?? 0;
  if (cause === 'lease' && used >= LEASE_RELAUNCHES) {
    const reason = `The lease of the run ${jobName} expired ${used + 1} times: the runner no longer responds.`;
    return block(out, workflow, { kind: 'infra', reason, job: jobName, attempts: used + 1, tried: [`${used} relaunch(es) after an expired lease.`] });
  }
  const recent = recentCuts(ticket, event.at);
  if (recent.length >= CUT_RELAUNCHES) return blockOnCuts(out, workflow, jobName);
  out.events.push({ type: 'ticket.patched', patch: { ...(cause === 'lease' ? { leaseRelaunches: used + 1 } : {}), cutRelaunches: [...recent, event.at] } });
  startRun(out, event, ticket, job, { relaunchOf: runId });
  return out;
}

/** Relaunches at a usage reset a step gets in a row (ORC-340): the next cut blocks it. */
export const USAGE_RELAUNCHES = 3;

/**
 * A run the subscription's usage limit stopped, the factory waiting on it (`on_usage_limit: wait`, ORC-340): no failure of the agent,
 * no attempt counted. A question is asked again after the reset, its thread told so. A code step, the ticket's active one, starts
 * again at once as a relaunch of the cut run (ORC-357): the account's hold puts it in line, as every launch on that account, until
 * the reset, `USAGE_RELAUNCHES` times in a row at most. The ticket's pending job stays: it follows the relaunch. Undefined: decided
 * as any other end.
 */
function usageLimitDecision(out: Decision, event: FactoryEvent<'run.finished'>, ticket: TicketState | undefined, workflow: Workflow, limited: { resetAt: number; account?: string }): Decision | undefined {
  const { job: jobName, runId } = event.payload;
  const job = workflow.jobs[jobName]!;
  const at = new Date(limited.resetAt).toISOString();
  if (job.queue === 'questions') {
    const asks = ticket?.usageAsks ?? 0;
    if (asks >= USAGE_RELAUNCHES) {
      // Asked again as many times as a step is relaunched: the thread is told once, and nothing more is armed.
      out.events.push({ type: 'ticket.patched', patch: { usageAsks: null } });
      out.effects.push({ kind: 'activity', type: 'error', body: 'The usage limit is still reached; ask again later.', runId });
      return out;
    }
    out.events.push({ type: 'ticket.patched', patch: { usageAsks: asks + 1 } });
    out.effects.push({ kind: 'activity', type: 'response', body: `The usage limit is reached: I will answer after ${at}.`, runId });
    out.timers.push({ kind: 'usage.reset', slot: `usage.reset:${runId}`, ms: Math.max(0, limited.resetAt - event.at), payload: { job: jobName, runId } });
    return out;
  }
  // Only the ticket's active step reaches here: the result of another attempt is fenced before (`staleAttempt`). A blocked ticket keeps
  // its block; an undelegated or delivered one has no step to resume (`attemptLost` guards the same): decided as any other end.
  if (!ticket || ticket.blocked || !ticket.delegated || refusesDevWork(ticket, job)) return undefined;
  const count = ticket.usageRelaunches?.job === jobName ? ticket.usageRelaunches.count : 0;
  if (count >= USAGE_RELAUNCHES) {
    const reason = `The run ${jobName} reached a limit: the usage limit stopped it ${count + 1} times in a row.`;
    return block(out, workflow, { kind: 'limit', reason, job: jobName, attempts: count + 1, tried: [`${count} relaunch(es) at a usage reset.`] });
  }
  out.events.push({ type: 'ticket.patched', patch: { usageRelaunches: { job: jobName, count: count + 1 } } });
  // A reset already past (a result recover() sends after a long stop) holds nothing: the relaunch goes now.
  out.effects.push({ kind: 'activity', type: 'thought', body: `Usage limit reached; resuming ${limited.resetAt > event.at ? `at ${at}` : 'now'}.` });
  // As a relaunch after a cut (`attemptLost`): the step reads again what the cut run read, in the session of its role.
  startRun(out, event, ticket, job, { relaunchOf: runId });
  out.trace.push(`usage limit: ${jobName} resumes at ${at}`);
  return out;
}

/**
 * The tickets a waiting ticket was « blocked by » are done or no longer linked (ORC-363): the wait ends and its start is made,
 * unless the ticket moved on meanwhile: blocked, undelegated or at work (which ended the wait already), or moved by a human
 * out of the states a delegation starts from. A blocked ticket a human relaunched while it waited (`lift`, ORC-432) has its
 * block lifted and the step that relaunch resumed started in place of the start.
 */
function blockersDone(out: Decision, event: FactoryEvent<'blockers.done'>, ticket: TicketState | undefined, workflow: Workflow): Decision {
  const wait = ticket?.waitingOn;
  // A red CI or a conflict it kept (ORC-464), the ticket still in review; moved out of it, the wait's own start.
  const round = wait?.round && inReview(ticket!.logical) ? wait.round : undefined;
  const lift = wait?.round && !round ? undefined : wait?.lift;
  // Blocked, a human relaunched it while it waited: the block is lifted here, the bounds given back by the relaunch itself.
  const lifting = !!lift && !round && !!ticket?.blocked;
  const start = wait && (lift ?? wait.start);
  const job = start && workflow.jobs[start.job];
  if (wait) out.events.push({ type: 'ticket.patched', patch: { waitingOn: null } });
  const startable = !!ticket && waitStartsFrom(ticket);
  if (!ticket || !start || !job || !startable || refusesDevWork(ticket, job) || (ticket.blocked && !lifting) || ticket.activeRunId || ticket.verifyingRunId) {
    out.trace.push('blockers.done: the ticket no longer waits, nothing started');
    // The ack of the relaunch said it would resume: the human hears it will not. Asked from another thread than the ticket's
    // session, it is said there, which ends it (ORC-540).
    const thread = start?.askedBy !== ticket?.linearSessionId ? start?.askedBy : undefined;
    if (thread) out.effects.push({ kind: 'activity', type: 'response', body: lifting ? LIFT_DROPPED.replace('Reply here', 'Reply on the ticket') : WAIT_DROPPED, linearSessionId: thread });
    else if (lifting) out.effects.push({ kind: 'activity', type: 'thought', body: LIFT_DROPPED });
    return out;
  }
  const starting = { kind: 'activity', type: 'thought', body: `Nothing blocks this ticket any more (${event.payload.blockers.join(', ')} done or no longer linked): starting.` } as const;
  // The round of the review and CI loop the wait kept is counted now that its run starts; past the bound, the ticket is blocked now (I5).
  if (round) {
    const makes = () => {
      out.effects.push(starting);
      startAs(out, event, ticket, job, start);
    };
    return loopRound(out, ticket, workflow, 'ciFixAttempts', makes, (bound) => pastLoopBound(out, workflow, job, bound, round === 'conflict' ? conflictBound(bound) : redCiBound(job, bound)));
  }
  out.effects.push(starting);
  if (lifting) {
    out.events.push({ type: 'ticket.unblocked' });
    // The lift a pending job's start deferred (ORC-435): off the ticket with this decision, as `startPending` takes it.
    if (samePending(ticket.pendingJob, start)) out.events.push({ type: 'pending.cleared', job: start });
  }
  // The status of the step it starts, which the end of intake left to this start (ORC-382).
  const to = job.step !== undefined ? statusReached(workflow, job.step) : undefined;
  if (movesTo(ticket, to)) out.effects.push({ kind: 'move', to });
  // The relaunch the wait kept (`liftOnWait`) is made: the rework measure counts it here, not where it was kept (ORC-440).
  startAs(out, event, ticket, job, start, !!lift);
  return out;
}

const LIFT_DROPPED = 'The tickets this one waited for are done, but it moved on meanwhile: it stays blocked, and nothing resumes. Reply here to resume it.';
const WAIT_DROPPED = 'The tickets this one waited for are done, but it moved on meanwhile: nothing starts.';

/** A run, its check or a job waiting to start: the work whose end is the ticket's next step boundary. */
const workInFlight = (t: TicketState): boolean => !!(t.activeRunId || t.verifyingRunId || t.pendingJob);

/**
 * The answer agent (ORC-182): a job of the questions queue on a clone of the trunk, read-only. The daemon gives its
 * session the answerer's role, and only its `relay` reaches the agent that implements.
 */
export const isAnswerer = (job: JobSpec): boolean => job.queue === 'questions' && job.workspace === 'trunk-readonly';

/** A Linear session that carries questions (read-only answers), not the ticket's dev conversation. */
export function isQuestionSession(ticket: TicketState | undefined, sessionId: string | undefined): boolean {
  if (!ticket || !sessionId) return false;
  if (!ticket.delegated) return true;
  if (ticket.questionSessionIds.includes(sessionId)) return true;
  return !!ticket.linearSessionId && sessionId !== ticket.linearSessionId;
}

/**
 * The strongest taint of what a run takes in: its event, and the ticket's whole human inbox when the run
 * consumes it, even if a trusted event (a timer, a label) starts it (I12). A command is not given to the
 * agent and counts all the same: the rule is the inbox the run empties, not what a filter lets through.
 * An item without taint was written before ORC-269, when no source marked an event untrusted: it stays
 * trusted, as `upcast` reads a version 1 event, so that replaying the journal gives the same decisions.
 */
function runTaint(event: FactoryEvent, ticket: TicketState | undefined, input: InputKind | undefined): Taint {
  if (event.taint === 'untrusted') return 'untrusted';
  return input === 'feedback' && anyUntrusted(ticket?.humanInbox ?? []) ? 'untrusted' : 'trusted';
}

function anyUntrusted(items: readonly FeedbackItem[]): boolean {
  return items.some((f) => f.taint === 'untrusted');
}

/**
 * The sensitive paths of a run at its launch (I12, ORC-274): when its start was decided with them, or
 * when what the launch reads or empties is untrusted. A launch reads the feedback when it starts, not when
 * `decide` started it: a job kept pending or queued meanwhile reads the replies that came in since.
 * `Daemon.launch` applies it to every start (a `start_run`, the pending job by `settle`, the queue).
 */
export function sensitivePathsAtLaunch(decided: readonly string[] | undefined, read: readonly FeedbackItem[]): readonly string[] | undefined {
  return decided?.length || anyUntrusted(read) ? SENSITIVE_PATHS : undefined;
}

/**
 * Why a dev-queue job may not run on the ticket at all: its PR is merged (I8 b), or it is not delegated.
 * `decide` and `Daemon.startRun` (for the starts `decide` does not see) both apply it.
 */
export function refusesDevWork(ticket: TicketState | undefined, job: JobSpec): 'undelegated' | 'merged' | undefined {
  if (job.queue !== 'dev' || !ticket) return undefined;
  if (ticket.prState === 'MERGED') return 'merged';
  return ticket.delegated ? undefined : 'undelegated';
}

/**
 * A relaunch on the failures of a verify loop that a green check started over since (ORC-362): `verify.passed` resets the
 * `verifyAttempts` its `verify.failed` counted. Kept pending, `decide` takes it off the ticket with that check (ORC-360);
 * already in the queue (`settle` or a start found no slot), `Daemon.startRun` refuses it at its launch. Not the red
 * check's returns: a human relaunch resets their count as well.
 */
export function staleRelaunch(ticket: TicketState, job: JobSpec, input: InputKind | undefined): boolean {
  return input === 'verify_failures' && !job.red && !ticket.verifyAttempts;
}

/** `job` must not start: the ticket's PR is merged (I8 b). */
const refused = (ticket: TicketState | undefined, job: JobSpec): boolean => refusesDevWork(ticket, job) === 'merged';

/** PR `number` is the ticket's open one: neither another PR nor a merged or closed one. */
export const isOpenPr = (ticket: TicketState | undefined, number: number): ticket is TicketState => ticket?.prNumber === number && ticket.prState === 'OPEN';

/** `headSha`, when the source names it, is a head a push left behind since (ORC-466): its verdict says nothing of the PR. */
export const isLeftHead = (ticket: TicketState, headSha: string | undefined): boolean => !!headSha && !!ticket.leftHeads?.includes(headSha);

/** The session a human delegates or writes in: what they ask to start is followed there. */
function askingSession(event: FactoryEvent): string | undefined {
  if (event.type !== 'ticket.delegated' && event.type !== 'session.mentioned' && event.type !== 'session.prompted') return undefined;
  return event.payload.linearSessionId;
}

/**
 * Starts `job`, unless the ticket is delivered (traced only). Every `start_run` of `decide` goes through here, so the rule
 * applies whatever branch starts the run.
 */
function startRun(out: Decision, event: FactoryEvent, ticket: TicketState | undefined, job: JobSpec, run: Omit<StartRun, 'kind' | 'job'>): void {
  if (refused(ticket, job)) {
    out.trace.push(`merged: refused ${job.name}`);
    return;
  }
  const taint = runTaint(event, ticket, run.input ?? job.input);
  // A human message's start says whether it relaunches the ticket's work, read by the rework measure (ORC-440): not the answer agent's.
  const relaunch = MESSAGES.has(event.type) ? { relaunches: job.queue !== 'questions' } : {};
  // Dev work runs in the ticket's session: its start keeps the asker's, where a refusal at launch is said (ORC-540).
  const askedBy = job.queue === 'dev' && !run.linearSessionId ? askingSession(event) : undefined;
  const effect: StartRun = { kind: 'start_run', job: job.name, ...run, ...relaunch, ...(askedBy ? { askedBy } : {}) };
  out.effects.push(taint === 'untrusted' ? { ...effect, sensitivePaths: SENSITIVE_PATHS } : effect);
}

/** The human messages whose start of a run says whether it relaunches the ticket's work (ORC-440): not a command, which relaunches nothing. */
const MESSAGES = new Set<EventType>(['session.prompted', 'session.mentioned', 'ticket.commented']);

/**
 * Starts the step a step's end hands over to. On a blocked ticket the launch refuses a dev job (ORC-403 publishes a run's done
 * there): the block keeps it instead, as the step its lift starts (`handedJob`), not the job it blocked on (ORC-416).
 */
function startNext(out: Decision, event: FactoryEvent, ticket: TicketState | undefined, job: JobSpec): void {
  if (ticket?.blocked && job.queue === 'dev' && !refused(ticket, job)) {
    out.trace.push(`blocked: ${job.name} waits for the block to be lifted`);
    out.events.push({ type: 'ticket.patched', patch: { nextJob: job.name } });
    return;
  }
  startRun(out, event, ticket, job, { input: job.input });
}

/** The step a run's end handed to the block (`startNext`), which the block's lift starts. */
const handedJob = (ticket: TicketState | undefined, workflow: Workflow): JobSpec | undefined => (ticket?.nextJob ? workflow.jobs[ticket.nextJob] : undefined);

/**
 * A lift of the block that starts no step of its own (a dead letter's repair, a green CI) starts the one handed to it (ORC-416),
 * unless the decision starts a run, leaves work in flight (a replayed check, a pending job) or blocks again.
 */
function startHanded(out: Decision, event: FactoryEvent, blocked: TicketState | undefined, workflow: Workflow): void {
  const next = handedJob(blocked, workflow);
  if (!next || out.effects.some((e) => e.kind === 'start_run')) return;
  const left = afterDecision(blocked, event, out);
  if (left && !left.blocked && !workInFlight(left)) startRun(out, event, left, next, { input: next.input });
}

/**
 * The jobs the reactions start with no link of the preset to read them on (ORC-417), by their runtime names: a message while
 * the work goes on, or a reply to a block, takes no edge; the answer agent is out of the preset's steps.
 */
const DEV_FEEDBACK = 'dev-feedback';
const ASK = 'ask';

/** Every workflow but one at the Rapide level has them (`workflowViolations`), or a reaction would start nothing in silence. */
export const UNLINKED_REACTION_JOBS: readonly string[] = [DEV_FEEDBACK, ASK];

/**
 * The default reactions (ORC-392): what a human's event, or a fact of the PR, starts or does once the built-ins have decided
 * it. Each is a function of its own, read on the ticket as the event leaves it, not a table: the `on` rules of the former pack
 * and their `when` grammar are gone. At the Rapide level (ORC-231) only the delegation reacts: a replayed ticket is closed,
 * and nothing a human does on the real one starts any job of its run. The trace names a reaction as the journals recorded
 * its rule (`on.<event>[<index>]`), and an event no reaction answers as `no rule for <event>`.
 */
interface Reaction {
  /** The position of the former pack's rule, in the trace. */
  index: number;
  job: JobSpec;
  /** A message regrouped this long before its job starts (ORC-180); none: at once. */
  debounceMs?: number;
  /** What the run reads, the job's own if absent: red CI's failures, whatever step the preset's `redCi` sends them to (ORC-417). */
  input?: InputKind;
}

const rapide = (workflow: Workflow): boolean => workflow.level === 'rapide';

/** The regrouping of human messages before a round starts (ORC-180): the preset's (ORC-392). */
const regroupMs = (workflow: Workflow): number => workflow.preset.regroup.minutes * 60_000;

/**
 * The job a reaction starts: one of `UNLINKED_REACTION_JOBS` by its name, or the one of a link of the preset. A workflow lacking
 * it is refused at its build (`workflowViolations`): deciding on one is a bug, not a version to honour.
 */
function required(job: JobSpec | null | undefined, which: string): JobSpec {
  if (!job) throw new Error(`the workflow has no job for ${which}, which a reaction starts`);
  return job;
}
const named = (workflow: Workflow, name: string): JobSpec => required(workflow.jobs[name], name);
const linked = (workflow: Workflow, link: ReactionLink): JobSpec => required(reactionJob(workflow, link), link);

/** A reaction that starts `job`: a ticket not delegated only ever gets the questions queue's work. */
function reaction(index: number, job: JobSpec, event: FactoryEvent, ticket: TicketState | undefined, debounceMs?: number): Reaction | undefined {
  if (ticket && !ticket.delegated && event.type !== 'ticket.delegated' && job.queue !== 'questions') return undefined;
  return { index, job, debounceMs };
}

/** The statuses a delegation starts from, the end of a wait too: Todo, Spec and In Progress. */
const STARTABLE: ReadonlySet<LogicalState> = new Set(['todo', 'spec', 'dev']);

/** The delegation, on a ticket not blocked, in a status it starts from (any status at the Rapide level): the chain's entry job. */
function onDelegated(event: FactoryEvent, ticket: TicketState | undefined, workflow: Workflow): Reaction | undefined {
  if (ticket?.blocked || (!rapide(workflow) && !STARTABLE.has(ticket?.logical ?? 'todo'))) return undefined;
  const job = delegatedJob(workflow);
  return job ? reaction(0, job, event, ticket) : undefined;
}

/**
 * A move to AI Review reviews the published commit again: a human's (the review step), and a merge refused for a push since
 * the review (ORC-148), which reads it on the ticket as such a move would leave it.
 */
function reviewAgain(event: FactoryEvent, ticket: TicketState | undefined, workflow: Workflow): Reaction | undefined {
  return reviewsAgain(event, workflow) ? reaction(0, linked(workflow, 'review'), event, ticket) : undefined;
}

/** A move to AI Review, but at the Rapide level: it starts the review again (`reviewAgain`). */
const reviewsAgain = (event: FactoryEvent, workflow: Workflow): boolean => event.type === 'status.changed' && event.payload.to === 'ai_review' && !rapide(workflow);

/**
 * A message for the agent that implements (a reply in its session, an instruction in a mention, a review written on the PR):
 * on a blocked ticket, the reply resumes the blocked step at once (`resumeBlocked`, ORC-196); in Human Review, a round of human
 * feedback, regrouped (`humanFeedback`, ORC-190); In Progress, an instruction during the work, regrouped (`instruction`).
 * Anywhere else it waits in the inbox for the next run.
 */
function replyReaction(event: FactoryEvent, ticket: TicketState | undefined, workflow: Workflow): Reaction | undefined {
  if (rapide(workflow)) return undefined;
  if (ticket?.blocked) return resumeBlocked(event, ticket, workflow);
  if (ticket?.logical === 'human_review') return humanFeedback(event, ticket, workflow);
  if (ticket?.logical === 'dev') return instruction(event, ticket, workflow);
  return undefined;
}

/**
 * The reply to a block, in the ticket's session or on the ticket (ORC-196): `dev-feedback`, at once. It stands for the step the
 * ticket blocked on, which `startReaction` resumes in its place (`resumedJob`), and for a block with no step of its own.
 */
const resumeBlocked = (event: FactoryEvent, ticket: TicketState, workflow: Workflow): Reaction | undefined => reaction(0, named(workflow, DEV_FEEDBACK), event, ticket);

/**
 * Human feedback in Human Review (ORC-190): a round of the merge gate's fix (`fix-human`), on its counter, once the messages are
 * regrouped. A preset with no round of human review starts nothing, as for a review on the PR (`humanReview`): it waits in the inbox.
 */
const humanFeedback = (event: FactoryEvent, ticket: TicketState, workflow: Workflow): Reaction | undefined =>
  hasHumanRounds(workflow) ? reaction(1, linked(workflow, 'humanFeedback'), event, ticket, regroupMs(workflow)) : undefined;

/**
 * An instruction while the ticket is In Progress (ORC-180): `dev-feedback` resumes the session once regrouped, no round of any
 * counter. Not while its active step comes before the one that shows In Progress (ORC-422): a ticket delegated again from
 * In Progress keeps that status through its intake and its spec, where the message waits for the step at work, as in Todo.
 */
const instruction = (event: FactoryEvent, ticket: TicketState, workflow: Workflow): Reaction | undefined =>
  beforeBuild(ticket, workflow, event.at) ? undefined : reaction(2, named(workflow, DEV_FEEDBACK), event, ticket, regroupMs(workflow));

/** The ticket's active step comes before the one that shows In Progress (ORC-422), whatever its status. */
function beforeBuild(ticket: TicketState, workflow: Workflow, at: number): boolean {
  const step = activeStep(ticket, workflow, at);
  return !!step && beforeInProgress(workflow, step);
}

/**
 * The step the ticket is at (ORC-422): of its run, launch, waiting job, `clarify` or wait on blockers; else of its spec while
 * it waits for review or a new draft, or while a delegation again cleared it (`null`). None for a check or nothing at work.
 */
function activeStep(ticket: TicketState, workflow: Workflow, at: number): string | undefined {
  const job = ticket.activeJob ?? heldByOther(ticket, at)?.start.job ?? ticket.pendingJob?.job ?? ticket.clarify?.job ?? ticket.waitingOn?.start.job;
  if (job) return stepOf(workflow, job);
  const spec = ticket.spec;
  if (spec === null) return specStep(workflow);
  return spec && (!spec.approval || spec.drafting) ? stepOf(workflow, spec.job) : undefined;
}

/** A mention asks a question: the answer agent, at once (ORC-182). The memory in writing sleeps (ORC-193): a `retiens` is a message as any other. */
const askQuestion = (event: FactoryEvent, ticket: TicketState | undefined, workflow: Workflow): Reaction | undefined => reaction(0, named(workflow, ASK), event, ticket);

/**
 * Red CI, merge gate included, on a ticket under review and not blocked: the job of the preset's `redCi` (`fix-ci`), a round
 * of the review and CI loop (ORC-184). A conflict of the PR with the default branch, during the work too: the job of the
 * preset's `conflict` (the rebase step), on the same loop (ORC-146); during another step it waits for that work to end (`settle`).
 */
function prFailed(event: FactoryEvent<'pr.checks_failed' | 'pr.conflicted'>, ticket: TicketState | undefined, workflow: Workflow): Reaction | undefined {
  const conflict = event.type === 'pr.conflicted';
  if (ticket?.blocked || !loopReacts(ticket?.logical ?? 'todo', conflict)) return undefined;
  if (conflict) return reaction(0, linked(workflow, 'conflict'), event, ticket);
  const r = reaction(0, linked(workflow, 'redCi'), event, ticket);
  return r && { ...r, input: 'ci_failures' };
}

/** The statuses the review and CI loop reacts in: a red CI in review, a conflict In Progress too (ORC-146). */
const loopReacts = (state: LogicalState, conflict: boolean): boolean => inReview(state) || (conflict && state === 'dev');

const inReview = (state: LogicalState): boolean => state === 'human_review' || state === 'ai_review';

/**
 * Whether the end of the ticket's wait on blockers (`blockersDone`, ORC-363) starts from its status: a red CI or a conflict
 * the wait kept (ORC-464) while the ticket is in review, otherwise a status a delegation starts from.
 */
export const waitStartsFrom = (ticket: TicketState): boolean => (!!ticket.waitingOn?.round && inReview(ticket.logical)) || STARTABLE.has(ticket.logical);

/** The wait without what it kept to make in place of its start (ORC-464): a green CI of the PR, another PR, a relaunch's lift in its place. */
const waitStart = ({ blockers, start }: NonNullable<TicketState['waitingOn']>): NonNullable<TicketState['waitingOn']> => ({ blockers, start });

/** The stop of the ticket's session in Linear: the work stops, the ticket blocked until a reply. The `agent:stop` label no longer (ORC-201). */
function stopped(out: Decision, event: FactoryEvent<'session.stopped'>): Decision {
  reacted(out, event.type);
  return stop(out);
}

/** The reaction traced, at the position of its rule in the former pack. */
const reacted = (out: Decision, type: EventType, index = 0): void => void out.trace.push(`on.${type}[${index}]`);

/** No reaction to the event: it is decided by its built-in alone. */
function noReaction(out: Decision, type: EventType): Decision {
  out.trace.push(`no rule for ${type}`);
  return out;
}

/** The reaction `r` to an event of `type`, traced, then run: its job started by default; none traced as no reaction. */
function traced(out: Decision, type: EventType, r: Reaction | undefined, run: (r: Reaction) => Decision): Decision {
  if (!r) return noReaction(out, type);
  reacted(out, type, r.index);
  return run(r);
}

/**
 * The merged PR (ORC-197), after its built-in stopped the work: Done (a move a human's Done already made writes nothing,
 * ORC-170), then the `after_merge` step, a step of the factory with no agent (the requester told, the changelog entry), then
 * the cleanup.
 */
function merged(out: Decision, event: FactoryEvent<'pr.merged'>, ticket: TicketState | undefined): Decision {
  reacted(out, event.type);
  if (ticket?.logical !== 'done') out.effects.push({ kind: 'move', to: 'done' });
  const { number, url, mergedAt, headSha, mergeSha } = event.payload;
  out.effects.push({ kind: 'after_merge', number, url, at: mergedAt ?? event.at, ...(headSha ? { headSha } : {}), ...(mergeSha ? { mergeSha } : {}) }, { kind: 'cleanup' });
  return out;
}

/**
 * What the event starts or does once its built-in decided it, by its default reaction. A move that starts a run (the review
 * again) is a human action on the run, checked by the matrix. At the Rapide level, only the delegation reacts.
 */
function react(out: Decision, event: FactoryEvent, ticket: TicketState | undefined, workflow: Workflow, matrix: AuthzMatrix): Decision {
  if (rapide(workflow) && event.type !== 'ticket.delegated') return noReaction(out, event.type);
  const start = (r: Reaction | undefined, run = (x: Reaction) => startReaction(out, event, ticket, workflow, x)): Decision => traced(out, event.type, r, run);
  switch (event.type) {
    case 'ticket.delegated':
      return start(onDelegated(event, ticket, workflow));
    case 'status.changed':
      return start(reviewAgain(event, ticket, workflow), (r) =>
        authorize(out, event, ticket, ruleAction(ticket), 'linear', matrix) ? startReaction(out, event, ticket, workflow, r) : out,
      );
    case 'session.prompted':
      return start(replyReaction(event, ticket, workflow));
    case 'ticket.commented':
      return start(ticket?.blocked ? resumeBlocked(event, ticket, workflow) : undefined);
    case 'session.mentioned':
      return start(mentionAnswersBlock(event, ticket) ? resumeBlocked(event, ticket!, workflow) : askQuestion(event, ticket, workflow));
    case 'session.stopped':
      return stopped(out, event);
    case 'pr.checks_failed':
    case 'pr.conflicted':
      return start(prFailed(event, ticket, workflow), (r) => reviewCiLoop(out, r, event, ticket, workflow));
    case 'pr.merged':
      return merged(out, event, ticket);
    default:
      return noReaction(out, event.type);
  }
}

/** A human message of a session, its class told or not. */
type HumanMessage = FactoryEvent<'session.prompted' | 'session.mentioned' | 'command' | 'ticket.commented'>;

/** A command as its author wrote it: the event carries its name apart. */
const commandText = (event: FactoryEvent<'command'>): string => `${event.payload.name} ${event.payload.body}`.trim();

/**
 * Records a human message: it waits in humanInbox for the next run that consumes it (I6), its taint with it (I12).
 * `as`: what of it an agent reads, the comment of a `/changes` (ORC-212).
 */
function keepMessage(out: Decision, event: HumanMessage, source: 'session' | 'thread', as?: { body: string; kind: MessageKind }): void {
  const { author } = event.payload;
  const kind = as?.kind ?? event.payload.kind;
  const body = as?.body ?? (event.type === 'command' && kind ? commandText(event) : event.payload.body);
  out.events.push({ type: 'feedback.appended', item: { author, authorId: event.actor, body, at: event.at, source, taint: event.taint, ...(kind ? { kind } : {}) } });
}

/**
 * Why the regrouping of classified messages ends without a run (ORC-180). Work in flight is not interrupted nor stacked
 * behind: its end is their step boundary. A block that came since waits for a reply: the messages before it answer nothing.
 */
function heldInbox(ticket: TicketState | undefined): string | undefined {
  return heldWork(ticket) ?? (awaitsAgent(ticket?.humanInbox ?? []) ? undefined : 'nothing left to hand over');
}

/** Why the agent that implements is not resumed now, whatever waits for it: its block, or the end of the work in flight. */
function heldWork(ticket: TicketState | undefined): string | undefined {
  // The block first: a pending job a dead settle left on a blocked ticket is no work in flight (ORC-339).
  if (ticket?.blocked) return 'held by the block';
  return ticket && workInFlight(ticket) ? 'held for the end of the work in flight' : undefined;
}

/** A review that asks for something (ORC-190): with words, and not an approval. */
const asksForFix = (p: EventPayloads['pr.reviewed']): boolean => !!p.body.trim() && p.state?.toUpperCase() !== 'APPROVED';

/**
 * A review written on the PR (ORC-190): human review feedback, read through the reply's reaction as a session message is. On the
 * ticket's open PR, asking for something (`asksForFix`), from a writer of the repository (`review_feedback`, on its signed
 * GitHub login; a review whose author was not resolved is not read, as a PR is open to anyone): kept in the inbox, untrusted
 * as GitHub's content is. In Human Review, its reaction (`replyReaction`): `fix-human`, debounced, a round of human
 * feedback. Elsewhere it waits for the end of the work in flight (`handOver`) or the next step's launch; a blocked ticket keeps
 * it, as only a reply in Linear relaunches. A preset with no round of human review (`factory/fantome`) only traces it.
 */
function humanReview(out: Decision, event: FactoryEvent<'pr.reviewed'>, ticket: TicketState | undefined, workflow: Workflow, matrix: AuthzMatrix): Decision {
  const { number, kind, author, body } = event.payload;
  if (!hasHumanRounds(workflow)) {
    out.trace.push('pr.reviewed: no reaction, the preset has no round of human review');
    return out;
  }
  if (!isOpenPr(ticket, number) || !ticket.delegated) {
    out.trace.push(`pr.reviewed: PR #${number} is not the open PR of a ticket at work`);
    return out;
  }
  if (!asksForFix(event.payload)) {
    out.trace.push('pr.reviewed: no feedback to fix (an approval, or no words)');
    return out;
  }
  if (event.roles === undefined || !event.actor) {
    out.trace.push('pr.reviewed: no resolved GitHub author, not read');
    return out;
  }
  if (!authorize(out, event, ticket, 'review_feedback', 'pr', matrix)) return out;
  out.events.push({ type: 'feedback.appended', item: { author, authorId: event.actor, body, at: event.at, source: 'review', taint: event.taint, kind: 'instruction', ...(kind === 'comment' ? { thread: true as const } : {}) } });
  if (ticket.blocked || ticket.logical !== 'human_review') {
    out.trace.push(`pr.reviewed: kept, ${ticket.blocked ? 'a review relaunches no blocked ticket' : 'a round starts in Human Review only'}`);
    return out;
  }
  return regroup(out, event, ticket, workflow);
}

/**
 * The regrouping of a message for the agent that implements (ORC-180), by the reply's reaction (`replyReaction`), whichever
 * session it came from: blocked, it relaunches at once (ORC-196's path); else it arms the debounce, and no reaction leaves it
 * for the next run.
 */
function regroup(out: Decision, event: FactoryEvent<'session.prompted' | 'session.mentioned' | 'pr.reviewed'>, ticket: TicketState | undefined, workflow: Workflow): Decision {
  return traced(out, 'session.prompted', replyReaction(event, ticket, workflow), (r) => startReaction(out, event, ticket, workflow, r));
}

/**
 * `/status` or `/stop` (ORC-180), answered by the factory, never by a model. `/stop` stops as the stop signal of its session
 * does. A session opened by this very mention holds no run: on a delegated ticket, it is the ticket's work that it stops.
 */
function factoryCommand(out: Decision, event: FactoryEvent<'session.prompted' | 'session.mentioned' | 'ticket.commented'>, ticket: TicketState | undefined, workflow: Workflow): Decision {
  const { body } = event.payload;
  // A comment has no session of its own: it is answered where it was written (ORC-196).
  const linearSessionId = event.type === 'ticket.commented' ? undefined : event.payload.linearSessionId;
  if (commandOf(body) !== STOP_COMMAND) {
    out.effects.push(linearSessionId ? { kind: 'activity', type: 'response', body: statusAnswer(ticket), linearSessionId } : { kind: 'comment', body: statusAnswer(ticket) });
    return out;
  }
  const session = event.type === 'session.mentioned' && ticket?.delegated ? undefined : linearSessionId;
  if (isQuestionSession(ticket, session)) return stopQuestion(out, session!);
  // As the stop of its session (`react`), with no trace of a reaction.
  return rapide(workflow) ? out : stop(out);
}

/** The stop of a question session: its answer, not the ticket's work. */
function stopQuestion(out: Decision, sessionId: string): Decision {
  out.trace.push('built-in session.stopped (question session)');
  out.effects.push({ kind: 'stop_run', linearSessionId: sessionId }, { kind: 'activity', type: 'response', body: 'Stopped.', linearSessionId: sessionId });
  return out;
}

/**
 * A question the answer agent could not answer from what it read (ORC-182): into the run inbox, for the agent that implements
 * at its next step boundary (`Daemon.launch`), the human told so where they asked. The agents never speak to each other:
 * the engine routes. A ticket no agent implements, not delegated or delivered, has nobody to ask; a blocked one will not ask it
 * (ORC-374), the human hears no answer will come. When nothing is at work, the reply's job starts at once to ask it, as no
 * round of human review unless human feedback waits beside it, which that job reads (`resume`).
 */
function relayQuestion(out: Decision, event: FactoryEvent<'run.finished'>, ticket: TicketState | undefined, workflow: Workflow): Decision {
  const { runId } = event.payload;
  const tell = (body: string) => out.effects.push({ kind: 'activity', type: 'response', body, runId });
  // Delivered or cancelled by a human (ORC-170): no agent implements it any longer, delegated or not.
  const settled = ticket && settledTicket(ticket);
  if (!ticket?.delegated || settled === 'delivered' || settled === 'cancelled') {
    tell(RELAY_NOBODY);
    return out;
  }
  if (ticket.blocked) {
    out.trace.push(`relay: the question of ${runId} is not asked on a blocked ticket`);
    tell(RELAY_BLOCKED);
    return out;
  }
  out.trace.push(`relay: the question of ${runId} waits for the agent that implements`);
  out.events.push({ type: 'relay.added', question: { runId, at: event.at } });
  // The run at work does not get it: the next launch of the ticket session does. With nothing at work, the reply's job
  // launches it now; without one, or waiting on blockers (ORC-363), the launch still to come (spec, clarify, the wait's start).
  const busy = workInFlight(ticket);
  const next = busy ? undefined : replyJob(event, ticket, workflow);
  const now = !!next && !heldByWait(ticket, next);
  if (now) resume(out, event, ticket, workflow, next, asksForChange(ticket.humanInbox));
  const when = now ? 'now' : busy ? 'at the end of its current step' : 'when its next step starts (nothing runs on this ticket now)';
  tell(`The transcript and the code do not answer this: I am asking the agent that implements ${when}, and will relay its answer here.`);
  return out;
}

/**
 * The work on the ticket ends (ORC-374): merged, no longer delegated or cancelled by a human (ORC-170), the questions still
 * relayed leave, each human told in the thread of the question. The run stopped with them then answers none (`relayAnswers`).
 * Work cancelled to go on (a stop, a pause, a spec changed, a check lost) keeps them for the launch that resumes it.
 */
function dropRelayed(out: Decision, ticket: TicketState | undefined): void {
  if (!ticket?.relayed?.length) return;
  for (const r of ticket.relayed) out.effects.push({ kind: 'activity', type: 'response', body: RELAY_DROPPED, runId: r.runId });
  out.events.push({ type: 'relay.dropped' });
}

const RELAY_NOBODY = 'No agent implements this ticket: there is nobody to ask what the transcript and the code do not answer.';
const RELAY_UNANSWERED = 'The agent that implements ended its step without answering your question. Ask it again here if it still matters.';
const RELAY_BLOCKED = 'The transcript and the code do not answer this, and this ticket is blocked: no step will ask the agent that implements, so no answer will come. Ask again here once its work resumes.';
const RELAY_DROPPED = 'The work on this ticket ended before the agent that implements answered your question: no answer will come. Ask again here if it still matters.';

/**
 * The end of a run the relayed questions were handed to (ORC-182): each answer in the thread of its question, then they leave
 * the run inbox. Not a run cut by the usage limit: its relaunch, or the next launch of the session, takes them again.
 */
function relayAnswers(out: Decision, ticket: TicketState | undefined, p: EventPayloads['run.finished']): void {
  const handed = (ticket?.relayed ?? []).filter((r) => r.handedTo === p.runId);
  if (!handed.length || (p.outcome !== 'success' && p.usageLimit)) return;
  for (const r of handed) {
    const answer = p.output?.answers?.find((a) => a.question === r.runId)?.answer;
    out.effects.push({ kind: 'activity', type: 'response', body: answer ? `The agent that implements answers: ${answer}` : RELAY_UNANSWERED, runId: r.runId });
  }
  out.events.push({ type: 'relay.done', runId: p.runId });
}

/** The read-only answer to a question, in its session. */
function askInThread(out: Decision, event: FactoryEvent<'session.prompted'>, ticket: TicketState | undefined, workflow: Workflow): void {
  const ask = workflow.jobs[ASK];
  if (ask) startRun(out, event, ticket, ask, { input: 'thread', inputText: event.payload.body, linearSessionId: event.payload.linearSessionId });
}

/**
 * A reply classified at its arrival (ORC-180). Whatever its class, it enters the human inbox; the class only decides
 * whether an answer starts as well. Only the ticket's dev session relaunches a blocked ticket, and there a reply is a reply: no
 * answer of its own. On a ticket not delegated, the answer is the only reaction there can be. A refused one is not kept.
 */
function classifiedReply(out: Decision, event: FactoryEvent<'session.prompted'>, ticket: TicketState | undefined, workflow: Workflow, matrix: AuthzMatrix): Decision {
  const { kind } = event.payload;
  const thread = isQuestionSession(ticket, event.payload.linearSessionId);
  // A command relaunches nothing: answered under the same right as any reply, blocked or not.
  const relaunches = !thread && !!ticket?.blocked && kind !== 'command';
  if (!authorize(out, event, ticket, relaunches ? 'relaunch_blocked' : 'answer_clarify', 'linear_session', matrix)) return out;
  const answerOnly = thread && (kind === 'question' || !ticket?.delegated);
  if (ticket) keepMessage(out, event, answerOnly ? 'thread' : 'session');
  if (kind === 'command') return factoryCommand(out, event, ticket, workflow);
  if (!thread && answersClarify(ticket, kind)) return clarifyAnswer(out, event, ticket, workflow);
  if (answerOnly || (kind === 'question' && !ticket?.blocked)) {
    out.trace.push(`session.prompted: ${kind}, answered`);
    askInThread(out, event, ticket, workflow);
  }
  if (answerOnly || (thread && ticket?.blocked)) return out;
  return regroup(out, event, ticket, workflow);
}

/** Prefix of the trace of a refused action (ORC-186): the daemon logs it. */
export const AUTHZ_REFUSED = 'authz: refused ';
/** The trace of a decision the authorization matrix refused (ORC-186): its refusal line, else undefined. */
export const authzRefusal = (trace: readonly string[]): string | undefined => trace.find((t) => t.startsWith(AUTHZ_REFUSED));

/**
 * Checks the matrix on the event's signed actor and the roles journaled with it (ORC-186). A refusal is
 * traced and answered where the human acted: in the session of the event when it has one, else in a
 * comment on the ticket; both go through the outbox, keyed by their effect id (ORC-162). An event with
 * neither a signed actor nor a session (a delegation or a move the reconciliation found, a change by an
 * integration) names no human to answer: its refusal is only traced, and logged. An event without
 * resolved roles (the factory's own, or journaled before ORC-186) is not checked.
 */
function authorize(out: Decision, event: FactoryEvent, ticket: TicketState | undefined, action: AuthzAction, channel: Channel, matrix: AuthzMatrix): boolean {
  if (event.roles === undefined) return true;
  const verdict = allowed({ action, channel }, event.actor, ticket, matrix, event.roles);
  if (verdict.ok) return true;
  out.trace.push(`${AUTHZ_REFUSED}${action} to ${event.actor ?? 'an unsigned actor'} (${verdict.reason}, roles: ${event.roles.join(', ') || 'none'})`);
  // The dashboard is no Linear thread (ORC-301), nor is the PR (ORC-190): the refusal is only traced, and logged. A stranger's
  // comment on a public repository is answered by no message in the ticket.
  if (channel === 'dashboard' || channel === 'pr') return false;
  const body = refusalMessage(action, matrix, verdict.reason);
  const sessionId = (event.payload as { linearSessionId?: string }).linearSessionId;
  if (sessionId) out.effects.push({ kind: 'activity', type: 'response', body, linearSessionId: sessionId });
  else if (event.actor) out.effects.push({ kind: 'comment', body });
  return false;
}

/**
 * Whether `decide` may check the matrix on `event` under `workflow` (ORC-186): the daemon resolves
 * the actor's roles, and journals them, only then, so that an event the matrix never checks (a label,
 * a move no reaction starts a run on) does not wait on Linear or GitHub. It may say yes for an event
 * `decide` ends up not checking (the ticket is not read here), never the other way round: an event
 * without roles is not checked.
 */
export function mayCheck(event: FactoryEvent, workflow: Workflow): boolean {
  if (!HUMAN_EVENTS.has(event.type) || (event.type === 'ticket.delegated' && (event.payload.noRepo || event.payload.replay))) return false;
  // A review that asks nothing (an approval, no words) is decided without the matrix: no read of Linear or GitHub for it (ORC-190).
  if (event.type === 'pr.reviewed') return asksForFix(event.payload);
  if (event.type !== 'status.changed') return true;
  // A move to Done may merge (ORC-148): its actor is always checked. A move to AI Review reviews again (`reviewAgain`).
  return event.payload.to === 'done' || reviewsAgain(event, workflow);
}

/** The events a human sends that the matrix may check (`mayCheck`): a cheap filter before any read. */
export const HUMAN_EVENTS: ReadonlySet<EventType> = new Set<EventType>([
  'ticket.delegated', 'session.mentioned', 'command', 'session.prompted', 'ticket.commented', 'status.changed', 'pr.reviewed',
]);

/** A human acting on a run by a move (`reviewAgain`): relaunching it when the ticket is blocked, triggering it otherwise. */
const ruleAction = (ticket: TicketState | undefined): AuthzAction => (ticket?.blocked ? 'relaunch_blocked' : 'trigger');

/** The replies to a blocked ticket: in its session, or on the ticket itself (ORC-196). What makes one a reply is not read here (ORC-180). */
const REPLIES = new Set<EventType>(['session.prompted', 'ticket.commented']);

/**
 * The job a reply resumes (ORC-196): the one the ticket blocked on, in place of the job its reaction names, reading the
 * reply. The reaction stays what lets the reply through (`resumeBlocked`). Its job stays when the blocked one is made to
 * read something else (`fix-ci`, its red checks: `dev-feedback` is the same step).
 */
function resumedJob(reply: boolean, ticket: TicketState | undefined, workflow: Workflow): JobSpec | undefined {
  if (!reply || !ticket?.blockedJob) return undefined;
  const job = workflow.jobs[ticket.blockedJob];
  // The fix of the review loop resumes itself on the reply, then goes back through the review (ORC-184): reading its findings
  // again, it would leave the reply aside.
  return job && (!job.input || job.input === 'feedback' || job.input === 'findings') ? job : undefined;
}

/**
 * A pending job no run will start (ORC-339): no run or check ahead of it, on a ticket blocked on it (a settle that could
 * not start it, `stuckPending`). Only a reply lifts that block, by starting the job at once, or a debounce armed before it.
 * Read by its kind: another block on that job (the red-CI bound on a `fix-ci` kept pending) is not lifted (ORC-360).
 */
export function strandedPending(ticket: TicketState | undefined, workflow: Workflow): PendingJob | undefined {
  const pending = ticket?.pendingJob;
  if (!pending || !ticket.blocked || ticket.blockedJob !== pending.job || ticket.blockKind !== 'stuck' || ticket.activeRunId || ticket.verifyingRunId) return undefined;
  return workflow.jobs[pending.job] ? pending : undefined;
}

/** A reply to a blocked ticket: it resumes the blocked step (ORC-196), a mention that answers the block as well (ORC-415, ORC-426). */
const repliesToBlock = (event: FactoryEvent, ticket: TicketState | undefined): boolean => !!ticket?.blocked && (REPLIES.has(event.type) || mentionAnswersBlock(event, ticket));

/**
 * A mention on a blocked ticket answers the block as a reply does (ORC-415): an instruction resumes the blocked step as an
 * instruction reply does (ORC-426). Not a question (ORC-540): a ping asks without answering, unlike a reply in the ticket's
 * session or on the ticket, so it is answered and the block kept. Nor on a ticket no longer delegated, which no reply resumes,
 * nor a command, which relaunches nothing.
 */
const mentionAnswersBlock = (event: FactoryEvent, ticket: TicketState | undefined): boolean =>
  event.type === 'session.mentioned' && !!ticket?.blocked && ticket.delegated && event.payload.kind !== 'command' && event.payload.kind !== 'question';

/**
 * A reply to a block written on the ticket, a comment (ORC-196) or a mention (ORC-415): under the right to relaunch it, then
 * into the human inbox as any reply, its class and its taint with it (ORC-180, I12): the run that empties it takes them.
 */
function admitReply(out: Decision, event: FactoryEvent<'ticket.commented' | 'session.mentioned'>, ticket: TicketState | undefined, matrix: AuthzMatrix): boolean {
  if (!authorize(out, event, ticket, 'relaunch_blocked', 'linear', matrix)) return false;
  keepMessage(out, event, 'session');
  return true;
}

/**
 * Starts a stranded pending job as it was set pending, its input and restrictions, and takes it off the ticket with this decision.
 * On a ticket waiting on its blockers, the block is kept and the job is the wait's lift (`liftOnWait`), which `blockers.done` starts (ORC-435).
 */
function startPending(out: Decision, event: FactoryEvent, ticket: TicketState, workflow: Workflow, pending: PendingJob): Decision {
  const job = workflow.jobs[pending.job]!;
  if (refused(ticket, job)) return out;
  const waits = heldByWait(ticket, job);
  if (waits) {
    liftOnWait(out, event, ticket, pending);
    out.trace.push(`${pending.job} not started, ${waits}`);
    return out;
  }
  unblock(out, event, ticket);
  // Off the ticket with this decision: the start it makes is the outbox's now, at least once.
  out.events.push({ type: 'pending.cleared', job: pending });
  // A round was counted when it was decided; a human reply gave the rounds back (`unblock`): this start is the first of the new ones (ORC-190).
  if (relaunchedByHuman(event, ticket)) humanRound(out, ticket, workflow, job, () => startAs(out, event, ticket, job, askedAgain(pending, event)));
  else startAs(out, event, ticket, job, pending);
  return out;
}

/**
 * A blocked ticket relaunched while it waits on its blockers keeps its block (ORC-432): `lift`, the step the relaunch resumes, is
 * made in place of the wait's start once they are done, with the block's lift (`blockersDone`); a human gives the bounds back now.
 */
function liftOnWait(out: Decision, event: FactoryEvent, ticket: TicketState, lift: PendingJob): void {
  const human = relaunchedByHuman(event, ticket);
  if (human) giveBoundsBack(out, ticket);
  const kept = human ? askedAgain(lift, event) : lift;
  out.events.push({ type: 'ticket.patched', patch: { waitingOn: { ...waitStart(ticket.waitingOn!), lift: kept } } });
  out.trace.push(`${LIFT_ON_WAIT}: ${lift.job}`);
}

/** A pending job a human relaunches is asked from where they do it: an earlier session was answered by the block, a comment has none (ORC-540). */
function askedAgain({ askedBy: _, ...pending }: PendingJob, event: FactoryEvent): PendingJob {
  const askedBy = askingSession(event);
  return askedBy ? { ...pending, askedBy } : pending;
}

/** Starts `job` as `pending` was set aside: its input and its restrictions. */
function startAs(out: Decision, event: FactoryEvent, ticket: TicketState, job: JobSpec, pending: PendingJob, relaunches = false): void {
  const { job: _, ...run } = pendingOf(pending);
  startRun(out, event, ticket, job, relaunches ? { ...run, relaunches } : run);
}

/**
 * Starts the job of a reaction: the blocked step in its place on a reply (`resumedJob`), a stranded pending job first
 * (`strandedPending`); lifts the block it relaunches; arms its regrouping when it is debounced (never on a blocked ticket).
 */
function startReaction(out: Decision, event: FactoryEvent, ticket: TicketState | undefined, workflow: Workflow, r: Reaction): Decision {
  // The pending job a reply resumes, at once (a debounce armed before the block resumes it when it fires: `timer.fired`).
  const reply = repliesToBlock(event, ticket);
  const pending = reply ? strandedPending(ticket, workflow) : undefined;
  if (pending) return startPending(out, event, ticket!, workflow, pending);
  // The step a run published during the block asked for (ORC-416): it starts as it would have, the reply left in the inbox.
  const handed = reply ? handedJob(ticket, workflow) : undefined;
  // Read again for the run's input: only the blocked step resumed reads the reply.
  const resumed = handed ? undefined : resumedJob(reply, ticket, workflow);
  const job = handed ?? resumed ?? r.job;
  // The ticket keeps its block for a run refused, and for a run of the questions queue, which resumes no step of it (ORC-415).
  const merged = refused(ticket, job);
  const lifts = !merged && !!ticket?.blocked && job.queue !== 'questions';
  // A human who starts work gives the review and CI loop its whole bound back, blocked or not (ORC-184): the count is the run's.
  if (!merged && !ticket?.blocked && HUMAN_RELAUNCH.has(event.type)) resetRedCi(out, ticket);
  // The step it resumes reads the reply: read again for the run's input.
  const input = resumed ? 'feedback' : (r.input ?? job.input);
  // Waiting on its blockers, the ticket starts no dev work for a message or a move: a reply stays in the inbox (ORC-363). A
  // blocked one keeps its block, the step it resumes the wait's lift (`liftOnWait`, ORC-432).
  const waits = heldByWait(ticket, job);
  if (waits) {
    if (lifts) liftOnWait(out, event, ticket!, { job: job.name, ...(input ? { input } : {}) });
    out.trace.push(`${job.name} not started, ${waits}`);
    return out;
  }
  if (lifts) unblock(out, event, ticket!);
  if (r.debounceMs && !merged) {
    const inbox = ((event.type === 'session.prompted' || event.type === 'session.mentioned') && !!event.payload.kind) || event.type === 'pr.reviewed';
    out.timers.push({ kind: 'debounce', slot: job.name, ms: r.debounceMs, payload: { job: job.name, ...(inbox ? { inbox: true as const } : {}) } });
  } else {
    // A mention that answers the block is read from the inbox, in the ticket's session, as a reply is (ORC-415).
    const threaded = !reply && (event.type === 'session.mentioned' || event.type === 'command');
    const run = { input, inputText: threaded ? event.payload.body : undefined, linearSessionId: threaded ? event.payload.linearSessionId : undefined };
    humanRound(out, ticket, workflow, job, () => startRun(out, event, ticket, job, run));
  }
  return out;
}

/**
 * `start` of `job`, a round of human review feedback when the job runs on the `human_review` counter (ORC-190, `fix-human`):
 * a round of `loopRound` on `humanReviewRounds`, apart from the review and CI loop's `ciFixAttempts`. Past
 * `limits.humanReviewRounds`, the ticket is blocked instead, the feedback left in its inbox for the reply that relaunches it.
 * A start refused anyway (merged PR) is no round: `refusesDevWork`, the only refusal of a job that writes code.
 */
function humanRound(out: Decision, ticket: TicketState | undefined, workflow: Workflow, job: JobSpec, start: () => void): void {
  if (!humanRoundJob(workflow, job) || refused(ticket, job)) {
    start();
    return;
  }
  loopRound(out, ticket, workflow, 'humanReviewRounds', start, (bound) => {
    out.trace.push(`human review: ${job.name} bound ${bound} reached`);
    const reason = `The ${bound} rounds of human review feedback are used: I am not starting ${job.name} on the new feedback.`;
    return block(out, workflow, {
      kind: 'limit',
      reason,
      job: job.name,
      attempts: bound,
      tried: [`${bound} round(s) of human review feedback (${job.name}), each through verify and the AI review.`],
    });
  });
}

/**
 * One round of a bounded loop (I5), on its counter of the ticket. `ciFixAttempts`, the review and CI loop: the preset's
 * `review_ci`, one count per run. Red CI's `fix-ci` (ORC-270), the rebase step on a conflict (ORC-146) and the fix of an AI
 * review with a blocking finding (ORC-184) all count on it. Only another PR or a human relaunch (`unblock`) starts it over: a
 * green CI does not, or a review that keeps finding would loop for good between its fix and the CI. `humanReviewRounds`, the
 * human review loop (ORC-190, `humanRound`). `start` runs and is counted while the count is under the bound, `past` decides
 * otherwise. The count is the one this decision leaves: a human relaunch in it gave the bound back.
 */
function loopRound(out: Decision, ticket: TicketState | undefined, workflow: Workflow, key: 'ciFixAttempts' | 'humanReviewRounds', start: () => void, past: (bound: number) => Decision): Decision {
  const patched = out.events.findLast((e): e is Extract<DecidedEvent, { type: 'ticket.patched' }> => e.type === 'ticket.patched' && e.patch[key] !== undefined);
  const used = patched?.patch[key] ?? ticket?.[key] ?? 0;
  const bound = workflow.limits[key];
  if (used >= bound) return past(bound);
  start();
  out.events.push({ type: 'ticket.patched', patch: { [key]: used + 1 } });
  return out;
}

/**
 * The reaction to red CI or to a conflict with the default branch (`prFailed`): a round of the review and CI loop
 * (`loopRound`). Once the count reaches the bound, the next red CI or conflict blocks the ticket instead of starting its
 * job. Only the ticket's open PR reaches here (ORC-466): a merged one's is neither counted nor blocked. On a ticket waiting on its
 * blockers (ORC-363), neither yet: the wait keeps it (`roundOnWait`).
 */
function reviewCiLoop(out: Decision, r: Reaction, event: FactoryEvent<'pr.checks_failed' | 'pr.conflicted'>, ticket: TicketState | undefined, workflow: Workflow): Decision {
  const { job } = r;
  // `startReaction` runs the job a red CI or a conflict names: on a blocked ticket none reaches here (`prFailed`).
  const waits = heldByWait(ticket, job);
  if (waits) return roundOnWait(out, event, ticket!, r, waits);
  return loopRound(out, ticket, workflow, 'ciFixAttempts', () => startReaction(out, event, ticket, workflow, r), (bound) =>
    pastLoopBound(out, workflow, job, bound, event.type === 'pr.conflicted' ? conflictBound(bound, event.payload) : redCiBound(job, bound, event.payload.failures)));
}

/**
 * A red CI or a conflict on a ticket waiting on its blockers (ORC-464): its fix or its rebase is the wait's lift, made by
 * `blockersDone`, where its round is counted, or the ticket blocked past the bound. Blocked now, the wait would end
 * (`endsWait`) and its start be lost. A red CI leaves a conflict kept: the same head raises no conflict again, its rebase would
 * never run. Untrusted, it is made with the sensitive paths (I12). Only in review: In Progress, a conflict would take the place of
 * the start the ticket waits for, whose published head raises it again.
 */
function roundOnWait(out: Decision, event: FactoryEvent<'pr.checks_failed' | 'pr.conflicted'>, ticket: TicketState, r: Reaction, waits: string): Decision {
  const wait = ticket.waitingOn!;
  const round = event.type === 'pr.conflicted' ? 'conflict' : 'red_ci';
  const skip = !inReview(ticket.logical) ? 'the start it waits for comes first' : round === 'red_ci' && wait.round === 'conflict' ? 'the rebase it keeps stays' : undefined;
  out.trace.push(`${r.job.name} not started, ${waits}: ${skip ?? 'kept for the end of the wait'}`);
  if (skip) return out;
  const sensitivePaths = runTaint(event, ticket, r.input) === 'untrusted' ? SENSITIVE_PATHS : undefined;
  out.events.push({ type: 'ticket.patched', patch: { waitingOn: { ...wait, lift: pendingOf({ job: r.job.name, input: r.input, sensitivePaths }), round } } });
  return out;
}

/** The review and CI loop past its bound on a red CI or a conflict: the ticket blocked, its run not started. */
function pastLoopBound(out: Decision, workflow: Workflow, job: JobSpec, bound: number, past: RunBlock): Decision {
  out.trace.push(`${past.kind === 'conflict' ? 'conflict' : 'red CI'}: ${job.name} bound ${bound} reached`);
  return block(out, workflow, { ...past, job: job.name, attempts: bound });
}

/** Red CI past the bound: `ci_bound`, which a green CI lifts. */
function redCiBound(job: JobSpec, bound: number, failures: readonly string[] = []): RunBlock {
  const reason = `CI still failing after ${bound} attempts of ${job.name}.`;
  return {
    kind: 'ci_bound',
    reason,
    tried: failures.length ? failures.map((f) => `\`${f}\``) : [`${bound} run(s) of ${job.name}.`],
  };
}

/**
 * A conflict past the bound (ORC-146): a block of the conflict's own kind, which a green CI says nothing of. One the wait kept
 * (ORC-464) no longer has its head and base at hand.
 */
function conflictBound(bound: number, at?: { number: number; baseRef: string; headSha: string }): RunBlock {
  const reason = `Conflict with ${at?.baseRef ?? 'the default branch'}, and the review and CI loop has used its ${bound} runs: I am not starting a rebase.`;
  return {
    kind: 'conflict',
    reason,
    tried: [...(at ? [`PR #${at.number} conflicts with ${at.baseRef} at ${at.headSha.slice(0, 12)}.`] : []), `${bound} run(s) of the review and CI loop (fix-ci, rebase).`],
  };
}

/**
 * The failed check seen again (ORC-187): same job, same failed commands and exit codes, same worktree content.
 * The output is left out, as it carries times and paths. Without a fingerprint of the worktree, nothing is tracked.
 */
function repeatedFailure(ticket: TicketState | undefined, payload: EventPayloads['verify.failed']): { signature: string; count: number } | undefined {
  if (!payload.tree) return undefined;
  const signature = `${payload.job}|${payload.tree}|${payload.failures.map((f) => `${f.command}:${f.exitCode}`).join(',')}`;
  const previous = ticket?.repeatedFailure;
  return { signature, count: previous?.signature === signature ? previous.count + 1 : 1 };
}

/**
 * The pseudo-ticket that carries a project's reconciliation timer (ORC-185): timers live per ticket, keyed by the
 * ticket alone, so each project has its own (`_reconcile.<project>`) and their keys never collide.
 */
export const reconcileTicket = (projectId: string): string => `_reconcile.${projectId}`;
export const isReconcileTicket = (ticketId: string | undefined): boolean => !!ticketId?.startsWith('_reconcile.');
/** The reconciliation's cadence (ORC-185): a safety net behind the webhooks. */
export const RECONCILE_MS = 5 * 60_000;

/** No publication without a green `verify` on the same commit (I1, ORC-151): a commit since asks for its own. */
export function mayPublish(ticket: Pick<TicketState, 'verifiedSha'> | undefined, sha: string): boolean {
  return ticket?.verifiedSha === sha;
}

/** The factory publishes what a job wrote and `verify` found green (ORC-125). The tests step comes before the code: its commit waits for `dev`'s. */
function publishes(job: JobSpec): boolean {
  return !!job.repoChecks && !job.red;
}

/** The check of a human's push (ORC-159): no run made the commit, so the check's id names it, and the push's time. */
const SHA = '[0-9a-f]{4,64}';
const PUSH_CHECK = new RegExp(`^push-(${SHA})-\\d+$`);
export const pushCheckId = (sha: string, at: number): string => `push-${sha}-${at}`;
/** The commit a check of a human's push verifies; undefined for the check of a run. */
const pushedHead = (runId: string): string | undefined => PUSH_CHECK.exec(runId)?.[1];

/** The job whose checks a human's push goes through (ORC-159): the first the factory publishes. */
function pushCheckJob(workflow: Workflow): JobSpec | undefined {
  return Object.values(workflow.jobs).find((j) => publishes(j) && j.workspace === 'worktree');
}

/**
 * A human pushed to the ticket's branch (ORC-159). The agent's work pauses: the run in flight stops, the check or the
 * publication awaited and the waiting job go with it, and the ticket is blocked on the job the push interrupted, which a
 * human's reply resumes. `verify` starts again from the pushed commit, as the forge holds it, in a fresh clone; its verdict
 * is told then (`pushChecked`). A push of the commit `verify` last found green is the factory's own publication: nothing
 * pauses. Nor does a ticket the factory does not work on (not delegated, delivered, stopped, its PR closed): the reactions decide.
 * A ticket blocked for another reason keeps it, and its push is checked all the same.
 */
function humanPush(out: Decision, event: FactoryEvent<'push.human'>, state: TicketState | undefined, ticket: TicketState | undefined, workflow: Workflow): Decision | undefined {
  const { sha, author } = event.payload;
  if (sha === state?.verifiedSha) {
    out.trace.push(`push.human: ${sha} is the commit verify last found green, the factory's own publication`);
    return out;
  }
  const job = pushCheckJob(workflow);
  if (!job) return undefined;
  // The commit shown to the reviewer is no longer the branch's: no approval from before the push passes a gate (I2).
  if (state?.reviewSha) out.events.push({ type: 'ticket.patched', patch: { reviewSha: null } });
  // A take-over (ORC-234) is held as a stop, and its bundle the factory pushed is the human's push, as any.
  const settled = ticket && settledTicket(ticket);
  const takenOver = settled === 'stopped' && isTakenOver(ticket);
  if (!ticket?.delegated || (settled && !takenOver) || ticket.prState === 'CLOSED' || !PUSH_CHECK.test(pushCheckId(sha, event.at))) return undefined;
  if (!ticket.blocked || ticket.blockKind === 'human_push' || takenOver) {
    cancelWork(out, `push.human: ${author} pushed ${sha.slice(0, 12)}, the agent's work paused`);
    // A push on a paused ticket keeps the job the first one interrupted.
    const resumes = ticket.blockKind === 'human_push' ? ticket.blockedJob : state?.activeJob && workflow.jobs[state.activeJob]?.queue === 'dev' ? state.activeJob : (state?.pendingJob?.job ?? ticket.blockedJob);
    out.events.push({ type: 'ticket.blocked', reason: `${pushed(sha)}: the agent's work is paused while verify checks it.`, kind: 'human_push', ...(resumes ? { job: resumes } : {}) });
  } else {
    // Its block, and the pending job a reply to it resumes, stay: only the run in flight stops.
    out.trace.push(`push.human: ${author} pushed ${sha.slice(0, 12)}, the ticket stays blocked for its own reason`);
    out.effects.push({ kind: 'stop_run' });
  }
  const runId = pushCheckId(sha, event.at);
  out.events.push({ type: 'verify.started', runId });
  out.effects.push({ kind: 'run_verify', runId, job: job.name, head: sha });
  return out;
}

const pushed = (sha: string): string => `A human pushed ${sha.slice(0, 12)} to the ticket's branch`;

/**
 * The verdict of `verify` on a human's push (ORC-159). Green, the pushed commit is the one verified last: what a
 * publication or a merge may carry. Either way the ticket stays paused and the human hears the verdict: a reply resumes
 * the interrupted job on top of the push; a commit that fails waits for another push, or for a designated maintainer's
 * `/refreeze` when it changes a frozen test. A ticket a human relaunched meanwhile, or blocked for another reason, goes on as it is.
 */
function pushChecked(out: Decision, event: FactoryEvent<'verify.passed' | 'verify.failed' | 'verify.errored'>, head: string, ticket: TicketState | undefined, workflow: Workflow): Decision {
  if (event.type === 'verify.passed') out.events.push({ type: 'ticket.patched', patch: { verifiedSha: event.payload.sha ?? head } });
  if (!ticket?.blocked || ticket.blockKind !== 'human_push') {
    out.trace.push(`${event.type} on the push of ${head.slice(0, 12)}: the ticket ${ticket?.blocked ? 'is blocked for another reason' : 'was relaunched meanwhile'}`);
    return out;
  }
  const at = ticket.blockedJob ? { job: ticket.blockedJob, step: 'verify' } : { step: 'verify' };
  const resume = 'reply to resume the agent: it rebases its work on top of your commits, and never pushes over them.';
  if (event.type === 'verify.errored') {
    // Still the push's block: a next push replaces it, and its verdict is told.
    // A refusal of the repository's config is told once, in the reason; a breakdown's error stays in what was tried.
    const { cause, error } = event.payload;
    const refused = cause === 'repo_config';
    const why = refused ? `. ${REPO_CONFIG_REFUSED}${error}` : cause === 'environment' ? `: a failure of the environment, not of the push. ${sentence(error)}` : ': infrastructure failure.';
    const reason = `The verification of ${head.slice(0, 12)}, pushed by a human, could not run${why}`;
    const tried = cause ? 'Started the verification of the pushed commit.' : `Started the verification of the pushed commit: ${error}`;
    return block(out, workflow, { kind: 'human_push', reason, ...at, tried: [tried] });
  }
  if (event.type === 'verify.failed') {
    const reason = `${pushed(head)}: verify fails on it.`;
    return block(out, workflow, { kind: 'human_push', ...failedChecks(reason, event.payload.failures), ...at, question: `Push a fix (it is checked again), or have a designated maintainer send /refreeze if it changes a frozen test on purpose; then ${resume}` });
  }
  const reason = `${pushed(head)}: verify passed on it, in a fresh clone. The agent's work is paused.`;
  return block(out, workflow, { kind: 'human_push', reason, ...at, tried: [`Checked the pushed commit ${head.slice(0, 12)} in a fresh clone of the forge: green.`], question: `Shall I go on? Move the ticket to AI Review to have your commits reviewed, or ${resume}` });
}

/**
 * The ticket goes back to Human Review (ORC-148): nothing merged, `reason` answered in the ticket. `ifDone`: the move
 * follows a merge and may be retried long after it, so it is made only on a ticket still in Done in Linear (ORC-515), and
 * the answer does not claim it.
 */
function backToReview(out: Decision, reason: string, o: { ifDone?: true } = {}): Decision {
  out.trace.push(`not merged: ${reason}`);
  // The commit under review stays the one shown: a head pushed since is never taken as reviewed.
  const back = o.ifDone ? 'The ticket goes back to Human Review, unless it has left Done since.' : 'The ticket goes back to Human Review.';
  out.effects.push({ kind: 'move', to: 'human_review', keepReviewSha: true, ...(o.ifDone ? { ifDone: true as const } : {}) }, { kind: 'comment', body: `${reason} ${back}` });
  return out;
}

/**
 * A human moved the ticket of an open PR to Done (ORC-148): the factory merges, on the commit shown in Human Review,
 * only if the signed actor may merge (matrix, `done_merge`); the merge effect then checks the forge itself (head
 * still that commit, its checks green), as only the forge knows them for that commit. Otherwise nothing is merged and
 * the ticket goes back to Human Review with the reason. A move with no resolved actor never merges: the matrix
 * lets an unchecked event through, a merge must not.
 */
function doneMerge(out: Decision, event: FactoryEvent<'status.changed'>, state: TicketState, matrix: AuthzMatrix, workflow: Workflow): Decision {
  // No signed actor (Linear's GitHub integration after a merge on GitHub, the reconciliation): no human decision.
  if (event.roles === undefined || !event.actor) {
    out.trace.push('done: no signed actor, no merge');
    return out;
  }
  if (!authorize(out, event, state, 'done_merge', 'linear', matrix)) {
    out.effects.push({ kind: 'move', to: 'human_review', keepReviewSha: true });
    return out;
  }
  if (!state.reviewSha) {
    // Only the end of the factory's own work in Human Review records one (a review, a dev run): a reply, a refusal do not.
    return backToReview(out, 'I am not merging: no reviewed commit is recorded for this ticket (the factory records one only at the end of its own work, an AI review or a dev run that brings the ticket back to Human Review, and only if the head of the PR is the commit that work ended on; a move back to Human Review after a refusal records none). Move the ticket to AI Review: the AI review brings it back to Human Review on the head of the PR, which becomes the reviewed commit. Commits pushed by a human first need a reply in this thread, so that the agent takes them in and the factory verifies and publishes them: the AI review reads only what the factory published.');
  }
  if (!mayPublish(state, state.reviewSha)) {
    return backThroughAiReview(out, event, state, workflow, `I am not merging: the reviewed commit (${state.reviewSha.slice(0, 12)}) has no green verification, the last one is on ${state.verifiedSha?.slice(0, 12) ?? 'no commit'}.`);
  }
  out.trace.push(`done: merge PR #${state.prNumber} on ${state.reviewSha}`);
  out.effects.push({ kind: 'merge', sha: state.reviewSha });
  return out;
}

/**
 * The factory's merge refused (ORC-148). For a push since the review, the new commits go through the AI review again:
 * the ticket moves to AI Review and the job a move to AI Review starts (`reviewAgain`) starts here, as a move by the
 * factory emits no `status.changed`; its success shows the new head in Human Review, the commit the next Done merges.
 * Only that job starts. Any other refusal, a blocked ticket (it waits for a human) or a workflow with no AI
 * review goes back to Human Review, the reviewed commit kept. A refusal that arrives once a human moved the ticket on
 * from Done (an effect replayed late, as the factory knows it or as the merge just read it in Linear, `leftDone`) is only
 * answered: the ticket stays where the human put it. A PR known merged
 * meanwhile (on GitHub) is delivered: nothing is answered.
 */
function mergeRefused(out: Decision, event: FactoryEvent<'pr.merge_refused'>, ticket: TicketState | undefined, workflow: Workflow): Decision {
  const refused = `I did not merge PR #${event.payload.number}: ${event.payload.reason}.`;
  if (ticket?.prState === 'MERGED') {
    // Merged on GitHub meanwhile: delivered, nothing to answer nor to move.
    out.trace.push(`not merged: ${event.payload.reason}, but the PR is merged`);
    return out;
  }
  if (event.payload.leftDone || ticket?.logical !== 'done') {
    out.trace.push(`not merged: ${event.payload.reason}, the ticket left where it is`);
    out.effects.push({ kind: 'comment', body: refused });
    return out;
  }
  // The move back may be retried long after the merge read the ticket in Done (ORC-515).
  return event.payload.headMoved ? backThroughAiReview(out, event, ticket, workflow, refused, { pushed: true, ifDone: true }) : backToReview(out, refused, { ifDone: true });
}

/**
 * New commits go through the AI review again, which shows the head in Human Review. A blocked ticket (it waits for a human), or
 * one at the Rapide level, goes back to Human Review. So does a push since the review (`pushed`): the review reads only what the
 * factory published (ORC-183), it can neither take the push in nor verify it, which the implementer's feedback run does.
 */
function backThroughAiReview(out: Decision, event: FactoryEvent, ticket: TicketState, workflow: Workflow, refused: string, o: { pushed?: true; ifDone?: true } = {}): Decision {
  // The reaction to a human's move from Done to AI Review, read on the ticket as it would then be.
  const moved: FactoryEvent<'status.changed'> = { ...event, type: 'status.changed', payload: { from: 'done', to: 'ai_review' } } as FactoryEvent<'status.changed'>;
  const job = reviewAgain(moved, { ...ticket, logical: 'ai_review' }, workflow)?.job;
  if (!job || ticket.blocked) return backToReview(out, refused, o);
  if (o.pushed) return backToReview(out, `${refused} ${PUSH_NOT_REVIEWED}`, o);
  out.trace.push(`not merged: ${refused}, back to the AI review`);
  out.effects.push({ kind: 'move', to: 'ai_review' }, { kind: 'comment', body: `${refused} The new commits go through the AI review again.` });
  startRun(out, event, ticket, job, { input: job.input });
  return out;
}

/** A push since the review, which today's AI review never reads (ORC-183): how its commits reach a merge. */
export const PUSH_NOT_REVIEWED = 'The AI review reads only the commits the factory published, and these were pushed since: reply in this thread so that the agent takes them in and the factory verifies them, then move the ticket to AI Review to have them reviewed.';

const FENCED = 'fenced: ';

export function isFenced(d: Decision): boolean {
  return d.trace[0]?.startsWith(FENCED) ?? false;
}

/** A result whose attempt is no longer active: the dev run or the verification it reports on was replaced or stopped. */
function staleAttempt(state: TicketState | undefined, event: FactoryEvent, workflow: Workflow): string | undefined {
  if (event.type === 'verify.passed' || event.type === 'verify.failed' || event.type === 'verify.errored' || event.type === 'verify.lost' || event.type === 'publish.done' || event.type === 'publish.refused') {
    const { runId } = event.payload;
    return runId === state?.verifyingRunId ? undefined : `${event.type} for run ${runId}, awaited ${state?.verifyingRunId ?? 'none'}`;
  }
  if ((event.type === 'run.finished' || event.type === 'run.lost') && workflow.jobs[event.payload.job]?.queue === 'dev') {
    const { runId } = event.payload;
    return runId === state?.activeRunId ? undefined : `${event.type} for run ${runId}, active ${state?.activeRunId ?? 'none'}`;
  }
  return undefined;
}

/**
 * The end of the dev run in flight when the PR was merged: traced, never acted on (I8 b). Its verification
 * cannot follow: pr.merged cancels the one awaited, so a later verify.* is fenced as stale.
 */
function afterMerge(state: TicketState | undefined, event: FactoryEvent, workflow: Workflow): string | undefined {
  if (state?.prState !== 'MERGED' || event.type !== 'run.finished') return undefined;
  return workflow.jobs[event.payload.job]?.queue === 'dev' ? `merged: ignored run.finished for run ${event.payload.runId}` : undefined;
}

/** Delivered (`done`, PR merged), cancelled or stopped by a human (its reason stays): a failure blocks it no more. */
export function settledTicket(ticket: TicketState): string | undefined {
  if (ticket.logical === 'done' || ticket.prState === 'MERGED') return 'delivered';
  if (ticket.logical === 'cancelled') return 'cancelled';
  return ticket.blocked && causeOf(ticket.blockKind) === 'stopped' ? 'stopped' : undefined;
}

/**
 * A dead-lettered event repaired by `factory run repair` (ORC-175). The block of that event is lifted
 * first (`reduce` does the same), then a `replay` decides the event again on the unblocked ticket; a
 * `force` records its facts (by `reduce`) without its decision, a `skip` drops it.
 */
function repair(state: TicketState | undefined, event: FactoryEvent<'dead_letter.repaired'>, workflow: Workflow): Decision {
  const { eventId, action, by } = event.payload;
  const base = liftDeadLetterBlock(state, eventId);
  const lifted = base !== state;
  const repaired = repairedEvent(event);
  const out = action === 'replay' && repaired ? decide(base, repaired, workflow) : empty();
  // Pushed, not put first: the trace of a replayed event keeps its fence first (`isFenced`).
  out.trace.push(`built-in dead_letter.repaired: ${action} ${eventId}`);
  // The step a run published during the block asked for (ORC-416), unless the replay blocked again or left work of its own.
  if (lifted) startHanded(out, event, state, workflow);
  if (lifted) out.effects.push({ kind: 'activity', type: 'response', body: `Event ${eventId} repaired by ${by} (${REPAIR_LABELS[action]}): the ticket is unblocked.` });
  return out;
}

/** The ticket as `event` and the decision `out` leave it. */
const afterDecision = (state: TicketState | undefined, event: FactoryEvent, out: Decision): TicketState | undefined =>
  out.events.reduce<TicketState | undefined>((t, e) => reduce(t, e), reduce(state, event));

/** Events that trigger the agent (ORC-186): a delegation, a mention, a command. */
const TRIGGERS = new Set<EventType>(['ticket.delegated', 'session.mentioned', 'command']);

/** What the factory answers a trigger within 10 s (ORC-171); `acknowledge: reaction` puts a reaction in place of its comment (ORC-380). */
export const ACK_BODY = 'Got it.';

/**
 * The ack of a trigger the webhook brought, first of its decision (ORC-171): a delegation gets the comment, and the
 * plan when it starts a run; any other trigger only the session's. An event already answered in its session (a
 * refusal, a run already active) gets no ack: nothing was taken. An event no webhook brought has no one waiting, and
 * a row journaled before ORC-171 asks for none: it replays as it was decided. A delegation that follows one with nothing
 * run since (ORC-536) writes no comment (`silent`): its session alone is answered. The ack of a delegation on a ticket still
 * blocked says why.
 */
function acknowledge(out: Decision, event: FactoryEvent, state: TicketState | undefined): void {
  const { ack, linearSessionId, kind, commentId, waitedAcked } = event.payload as { ack?: true; linearSessionId?: string; kind?: MessageKind; commentId?: string; waitedAcked?: true };
  if (!ack || !linearSessionId) return;
  if (out.effects.some((e) => e.kind === 'activity' && e.linearSessionId === linearSessionId)) return;
  // A command of a reply is answered by what it does: `/stop` says so in the ticket's session, whichever one it came from.
  if (event.type === 'session.prompted' && kind === 'command') return;
  const delegation = event.type === 'ticket.delegated';
  const plan = delegation && out.effects.some((e) => e.kind === 'start_run');
  // A mention keeps the ack of a trigger (ORC-171), but the one that answers a block: it resumes (ORC-415).
  let body = kind === 'instruction' || (event.type === 'session.prompted' && kind) || mentionAnswersBlock(event, state) ? messageAck(out, state) : ACK_BODY;
  // `waitedAcked`: out of a wait held in another project, where the comment was written, on the same ticket.
  const silent = delegation && (!!state?.acked || !!waitedAcked);
  if (delegation) {
    const after = afterDecision(state, event, out);
    // Blocked before it, or answered with no comment: the ack is where the person who delegated reads that nothing starts.
    if (after?.blocked && (silent || state?.blocked)) body = `${ACK_BODY} ${stillBlockedAck(after.blockReason)}`;
  }
  if (delegation && !state?.acked) out.events.push({ type: 'ticket.patched', patch: { acked: true } });
  out.effects.unshift({
    kind: 'ack',
    body,
    linearSessionId,
    ...(delegation ? (silent ? { silent: true as const } : { comment: true as const }) : {}),
    ...(plan ? { plan: true as const } : {}),
    ...(commentId ? { commentId } : {}),
  });
}

/**
 * Said to whoever left a secret in a message: masked here, it stays in Linear (ORC-180). With the ack; with no ack to
 * carry it (a refusal, a command, a `/refreeze`, a comment), on its own.
 */
function noticeMasked(out: Decision, event: FactoryEvent): void {
  const { masked, linearSessionId } = event.payload as { masked?: true; linearSessionId?: string };
  if (!masked) return;
  const notice = 'Your message contained a secret: the factory masks it, but it is still visible in Linear. Revoke it and delete it from the message.';
  const ack = out.effects.find((e) => e.kind === 'ack');
  if (ack) ack.body = `${ack.body} ${notice}`;
  else if (linearSessionId) out.effects.push({ kind: 'activity', type: 'response', body: notice, linearSessionId });
  // A comment has no session: told where it was written (ORC-196).
  else out.effects.push({ kind: 'comment', body: notice });
}

/** The sign of life of a message (ORC-180): what will come of it, as this decision has it. */
function messageAck(out: Decision, state: TicketState | undefined): string {
  if (out.events.some((e) => e.type === 'ticket.unblocked')) return 'Noted, resuming.';
  const blockers = state?.waitingOn?.blockers;
  if (blockers && out.events.some((e) => e.type === 'ticket.patched' && e.patch.waitingOn?.lift)) return `Noted: I resume once ${blockers.join(', ')} ${blockers.length > 1 ? 'are' : 'is'} done.`;
  if (out.effects.some((e) => e.kind === 'start_run' && e.input === 'thread')) return 'Noted, I am looking into it and will answer here.';
  const settled = state && settledTicket(state);
  if (settled === 'delivered') return 'Noted, but this ticket is delivered: no step will pick it up again.';
  // Kept all the same: a human move out of Canceled resumes the ticket, and its next step reads the message.
  if (settled === 'cancelled') return 'Noted, but this ticket is cancelled: no step will pick it up unless a human moves it out of Canceled.';
  return 'Noted, taken into account at the next step.';
}

/** `/status` (ORC-180): the state of the ticket as the projection has it, with no model. */
function statusAnswer(ticket: TicketState | undefined): string {
  if (!ticket) return 'I am not following this ticket.';
  const lines = [`State: ${ticket.logical}`];
  if (ticket.activeJob) lines.push(`Running: ${ticket.activeJob}`);
  else if (ticket.verifyingRunId) lines.push('Running: verification');
  if (ticket.blocked) lines.push(`Blocked: ${ticket.blockReason ?? 'no recorded reason'}`);
  if (ticket.waitingOn) lines.push(`Waiting for: ${ticket.waitingOn.blockers.join(', ')} to be done`);
  lines.push(`Messages waiting for the agent: ${forAgent(ticket.humanInbox).length}`);
  return lines.join('\n');
}

/**
 * A delegation on a Linear team no project takes (ORC-171): blocked, whoever delegated (no repo, no role to check),
 * or asked again when already waiting: a wait for a repo with none to choose from (`awaitingRepo: []`). Told by the
 * standard comment (ORC-196), which says that only an action lifts it.
 */
function noRepoBlock(out: Decision, state: TicketState | undefined, event: FactoryEvent<'ticket.delegated'>, team: string): Decision {
  const reason = `No repository known for the Linear team ${team}: add a project for it to the configuration, restart, then delegate this ticket again.`;
  if (!isNoRepo(state)) out.events.push({ type: 'ticket.blocked', reason, kind: 'pickup' }, { type: 'ticket.patched', patch: { awaitingRepo: [] } });
  askForRepo(out, reason, 'Can you add a project for this team, restart, then delegate this ticket again?', `Delegation on the team ${team}, which no project takes.`);
  // A new ticket: `blockedLabel` sees no state before it and puts no label.
  if (!state) out.effects.push(blockedLabelChange(false, true)!);
  return out;
}

/**
 * Pure: the same state, event, workflow and matrix always give the same decision. The authorization
 * `matrix` (ORC-186) is the default one until the `factory/default` preset declares it (ORC-187).
 */
export function decide(state: TicketState | undefined, event: FactoryEvent, workflow: Workflow, matrix: AuthzMatrix = DEFAULT_MATRIX): Decision {
  const out = decideEvent(state, event, workflow, matrix);
  // A dead notice or label means the tracker is down: nothing more is written to it (no loop, ORC-150).
  const trackerDown = event.type === 'effect.failed' && ['activity', 'publish_spec', 'labels', 'block_comment'].includes(event.payload.kind);
  // An undelegation that lifts a repo choice while the issue's ticket in its repo is blocked leaves the label (ORC-291).
  const keepLabel = event.type === 'ticket.undelegated' && event.payload.keepLabel;
  if (!trackerDown && !keepLabel) blockedLabel(out, state, event);
  // Come from a wait in another project: the label goes now, not at the pass that ends that wait.
  if ((event.payload as { waitedIn?: string }).waitedIn && !afterDecision(state, event, out)?.blocked) {
    out.effects.push(blockedLabelChange(true, false)!);
  }
  if (event.type === 'ticket.delegated') newRun(out, state, workflow);
  endTakeOver(out, state, event);
  acknowledge(out, event, state);
  // A comment decide did not read (no reply awaited, refused) is not the factory's to answer.
  if (event.type !== 'ticket.commented' || out.events.some((e) => e.type === 'feedback.appended')) noticeMasked(out, event);
  return out;
}

/**
 * A ticket that leaves its take-over (ORC-234) in this decision, relaunched, pushed to, stopped for another reason, or
 * cleaned up: its container is closed first, before an agent's opens on the worktree.
 */
function endTakeOver(out: Decision, state: TicketState | undefined, event: FactoryEvent): void {
  if (!isTakenOver(state)) return;
  const after = afterDecision(state, event, out);
  if (!isTakenOver(after) || out.effects.some((e) => e.kind === 'cleanup')) out.effects.unshift({ kind: 'close_take_over' });
}

/**
 * The boundary of a run (ORC-365): a delegation whose decision starts a dev run starts a new run, which takes its risk and
 * its visual proof from its own assessment, not from the last run's (I4): they are cleared (`null`) until it assesses.
 * A delegation that starts nothing (refused, a run active, a blocked ticket, one waiting on its blockers) leaves the run
 * as it is; a ticket never assessed has nothing to clear, and patches nothing.
 */
function newRun(out: Decision, state: TicketState | undefined, workflow: Workflow): void {
  const starts = out.effects.some((e) => e.kind === 'start_run' && workflow.jobs[e.job]?.queue === 'dev');
  if ((state?.risk || state?.visualProof) && starts) out.events.push({ type: 'ticket.patched', patch: { risk: null, visualProof: null } });
}

/** Label put next to the status while the factory waits for a human (ORC-170). */
export const BLOCKED_LABEL = 'Bloqué';

/** The labels the connection to Linear creates in a team: `Bloqué` alone, no `agent:*` label any longer (ORC-201). */
export const FACTORY_LABELS: readonly string[] = [BLOCKED_LABEL];

/**
 * The label follows the ticket's blocked flag from before the event to after the decision, however it
 * changed: a block or unblock decided here, or a lift made by `reduce` itself (a repair, a cancellation).
 */
function blockedLabel(out: Decision, state: TicketState | undefined, event: FactoryEvent): void {
  if (!state) return;
  const after = afterDecision(state, event, out);
  const label = blockedLabelChange(state.blocked, after?.blocked ?? false);
  if (label) out.effects.push(label);
}

/** The `labels` effect that keeps the label in step with a change of the blocked flag, if it changed. */
export function blockedLabelChange(before: boolean, after: boolean): Extract<Decision['effects'][number], { kind: 'labels' }> | undefined {
  if (before === after) return undefined;
  return after ? { kind: 'labels', add: [BLOCKED_LABEL], remove: [] } : { kind: 'labels', add: [], remove: [BLOCKED_LABEL] };
}

/** What a ticket waiting for its repo still handles as usual: the wait's own end, a question run's end, a dead letter. All else is fenced. */
const PAST_THE_WAIT = new Set<EventType>(['ticket.delegated', 'ticket.undelegated', 'run.finished', 'dead_letter.added']);

/** A ticket's wait for its repo is over: its block lifted, the field cleared. */
const END_OF_WAIT = [{ type: 'ticket.unblocked' }, { type: 'ticket.patched', patch: { awaitingRepo: null } }] as const;

/**
 * A ticket whose repo is to be chosen (ORC-291): an event that carries the choice (`repos`) or reaches a ticket
 * blocked for it. A delegation blocks it, whatever blocked it before: `repos` means no project holds it, and under
 * another reason it would hold this one. Already waiting, it is asked again; a mention, a command, a reply or a stop
 * is answered with the same question; anything else fenced decides nothing, so that no rule starts work in a repo
 * picked by default. `undefined`: the event is not such a one, a delegation without `repos` among them: its label
 * names this repo, where it was waiting.
 */
function unrouted(state: TicketState | undefined, event: FactoryEvent, workflow: Workflow, matrix: AuthzMatrix): Decision | undefined {
  const repos = (event.payload as { repos?: string[] }).repos;
  if (!repos && (!isUnrouted(state) || PAST_THE_WAIT.has(event.type))) return undefined;
  const out = empty();
  const choices = repos ?? state!.awaitingRepo!;
  const body = unroutedReason(choices);
  const sessionId = (event.payload as { linearSessionId?: string }).linearSessionId;
  if (event.type === 'ticket.delegated' && repos) {
    if (!isUnrouted(state)) out.events.push({ type: 'ticket.blocked', reason: body, kind: 'pickup' }, { type: 'ticket.patched', patch: { awaitingRepo: repos } });
    askForRepo(out, body, `Which repository: ${choices.map((r) => `\`${repoLabel(r)}\``).join(' or ')}? Add its label to the ticket, then delegate it again.`, 'Delegation on a team with several repositories, without a label naming one.');
    // A new ticket: `blockedLabel` sees no state before it and puts no label.
    if (!state) out.effects.push(blockedLabelChange(false, true)!);
    return out;
  }
  // Kept for the run that follows the choice (I6), if the matrix would have let it in: nothing is refused here.
  if ((event.type === 'session.prompted' || event.type === 'session.mentioned' || event.type === 'command') && event.payload.kind) {
    const asked = event.type === 'session.prompted' ? ({ action: 'answer_clarify', channel: 'linear_session' } as const) : ({ action: 'trigger', channel: 'linear' } as const);
    // As `authorize` reads it, its refusal left out: nothing is refused here.
    if (event.roles === undefined || allowed(asked, event.actor, state, matrix, event.roles).ok) keepMessage(out, event, 'thread');
  }
  // A team with no repo has no choice to ask for.
  if (sessionId && choices.length > 0 && ['session.mentioned', 'command', 'session.prompted', 'session.stopped'].includes(event.type)) {
    out.effects.push({ kind: 'activity', type: 'response', body, linearSessionId: sessionId });
  }
  out.trace.push(`${event.type}: repo to choose first`);
  return out;
}

function decideEvent(state: TicketState | undefined, event: FactoryEvent, workflow: Workflow, matrix: AuthzMatrix): Decision {
  if (event.type === 'dead_letter.repaired') return repair(state, event, workflow);
  const out = empty();
  const fence = staleAttempt(state, event, workflow);
  if (fence) {
    out.trace.push(`${FENCED}${fence}`);
    return out;
  }
  const merged = afterMerge(state, event, workflow);
  if (merged) {
    out.trace.push(merged);
    return out;
  }
  // Rules read the ticket as it is once the event's own facts are recorded (new status, delegation…).
  let ticket = reduce(state, event);
  // No ticket out of it (an issue deleted meanwhile, ORC-302): nothing to block or to ask.
  const waiting = ticket && unrouted(state, event, workflow, matrix);
  if (waiting) return waiting;
  // Before the wait's end below: delegated again, a team with still no repo has chosen nothing.
  if (event.type === 'ticket.delegated' && event.payload.noRepo) return noRepoBlock(out, state, event, event.payload.noRepo);
  if (event.type === 'ticket.delegated' && isUnrouted(ticket)) {
    // Its repo chosen by this delegation, whose session is the ticket's from now on.
    const { linearSessionId } = event.payload;
    for (const e of [...END_OF_WAIT, ...(linearSessionId ? [{ type: 'session.linked' as const, linearSessionId }] : [])]) {
      out.events.push(e);
      ticket = reduce(ticket, e);
    }
  }
  if (BUILT_IN.has(event.type)) out.trace.push(`built-in ${event.type}`);
  if (event.type === 'status.changed' && event.payload.cancelled) {
    // A ticket cancelled by a human (ORC-170): its work stops, and nothing waits for an answer (`reduce`
    // drops the block and the pending replies). A ticket the factory does not work on has nothing to stop.
    if (!state?.delegated) {
      out.trace.push('status.changed: ticket cancelled, not delegated: nothing to stop');
      return out;
    }
    cancelWork(out, 'status.changed: ticket cancelled, work cancelled');
    dropRelayed(out, ticket);
    return out;
  }
  // The late webhook of the factory's own move decides nothing (ORC-148: the move to AI Review after a push must not
  // start a second review).
  if (isOwnMoveEcho(state, event)) {
    out.trace.push(`status.changed: already ${state?.logical}, the echo of the factory's own move`);
    return out;
  }
  // A Done from Human Review only: during dev or the AI review it is no review decision, and the reactions apply as before.
  const reviewed = state?.delegated && state.logical === 'human_review' && state.prNumber !== undefined && state.prState === 'OPEN';
  if (event.type === 'status.changed' && event.payload.to === 'done' && reviewed) {
    return doneMerge(out, event, state, matrix, workflow);
  }
  if (event.type === 'command' && event.payload.name === REFREEZE) return refreeze(out, event, ticket, matrix);
  if (event.type === 'command' && SPEC_COMMANDS.includes(event.payload.name)) return specCommand(out, event, ticket, workflow, matrix);
  if (TRIGGERS.has(event.type)) {
    // The event's facts stay recorded (Linear did delegate, the session exists): only the factory's answer is refused.
    if (!authorize(out, event, ticket, 'trigger', 'linear', matrix)) return out;
    // One active run per ticket (ORC-171): a new delegation stacks no job behind it, and its initiator stays. A pending
    // job alone is no run: a crash can leave one behind. What no webhook brought since ORC-171
    // replays as it was decided; found by the reconciliation, the matrix refuses it above.
    if (event.type === 'ticket.delegated' && event.payload.ack && (state?.activeRunId || state?.verifyingRunId)) {
      out.trace.push('ticket.delegated: a run is active, none started');
      const sessionId = event.payload.linearSessionId;
      if (sessionId) out.effects.push({ kind: 'activity', type: 'response', body: 'A run is already in progress on this ticket: I am not starting a second one.', linearSessionId: sessionId });
      return out;
    }
    // The run's initiator, and its requester: who delegated it, as Linear signed it and the matrix allowed it.
    // Only a checked delegation names one: a row journaled before ORC-186 replays as it was decided.
    if (event.type === 'ticket.delegated' && event.roles !== undefined && event.actor && ticket && ticket.initiatorId !== event.actor) {
      out.events.push({ type: 'ticket.patched', patch: { initiatorId: event.actor } });
    }
    // A delegation starts the ticket's work afresh: the spec of an earlier one, approved or not, is no contract of it (ORC-212).
    if (event.type === 'ticket.delegated' && ticket?.spec) out.events.push({ type: 'ticket.patched', patch: { spec: null, specChanges: 0, specCheckReturns: 0 } });
    // So is a frozen test conflict (ORC-499): a return a stop left under way would read the next `tests` as a correction.
    if (event.type === 'ticket.delegated' && ticket?.frozenConflict) out.events.push({ type: 'ticket.patched', patch: { frozenConflict: null } });
  }
  if (event.type === 'verify.passed' || event.type === 'verify.failed' || event.type === 'verify.errored') {
    const head = pushedHead(event.payload.runId);
    if (head) return pushChecked(out, event, head, ticket, workflow);
  }
  switch (event.type) {
    case 'control.pause':
      out.effects.push({ kind: 'set_paused', paused: true });
      return out;
    case 'control.resume':
      out.effects.push({ kind: 'set_paused', paused: false });
      return out;
    case 'control.stop': {
      const { runId, pause, takeOver } = event.payload;
      if (!authorize(out, event, ticket, takeOver ? 'take_over' : pause ? 'pause_run' : 'stop_run', 'dashboard', matrix)) return out;
      // Aimed at a run (the dashboard's inspection, ORC-301): once it has ended, another may be at work, which this stops not.
      if ((runId || takeOver) && ticket?.activeRunId !== runId) {
        out.trace.push(`control.stop: run ${runId ?? 'none'} is no longer the ticket's, nothing stopped`);
        return out;
      }
      if (takeOver && runId) {
        // The stop first (ORC-234): the human's container opens on a worktree the agent no longer writes.
        out.events.push({ type: 'work.cancelled' }, { type: 'ticket.blocked', reason: TAKEN_OVER, kind: 'taken_over' });
        const body = `Taken over from the dashboard: a human works on the branch in a container of their own, or hands back a bundle the factory checks before any push. ${RELAUNCH}`;
        out.effects.push({ kind: 'stop_run' }, { kind: 'take_over', runId }, { kind: 'activity', type: 'response', body });
        return out;
      }
      return pause ? stop(out, PAUSED, `Paused from the dashboard. ${RELAUNCH}`, 'paused') : stop(out);
    }
    case 'control.bundle':
      if (!authorize(out, event, ticket, 'take_over', 'dashboard', matrix)) return out;
      // A bundle comes back for a take-over only: never a way around the agent's own run and its checks.
      if (!isTakenOver(ticket)) {
        out.trace.push(`control.bundle: ${event.ticketId} is not taken over, its bundle is not taken`);
        return out;
      }
      out.effects.push({ kind: 'publish_bundle', file: event.payload.file, by: event.actor! });
      return out;
    case 'bundle.refused':
      out.effects.push({ kind: 'activity', type: 'response', body: `The bundle handed back is refused, nothing was pushed: ${event.payload.reason}\nHand back another bundle, or ${RELAUNCH.toLowerCase()}` });
      return out;
    case 'run.finished': {
      const { job: jobName, runId, output } = event.payload;
      const job = workflow.jobs[jobName];
      // An attempt that ended gives the lease's relaunch back (ORC-220): only two in a row block.
      if (ticket?.leaseRelaunches && job?.queue === 'dev') out.events.push({ type: 'ticket.patched', patch: { leaseRelaunches: 0 } });
      // Whatever its outcome, the run's end answers the questions relayed to it, or says they got no answer (ORC-182).
      relayAnswers(out, ticket, event.payload);
      if (!job || event.payload.outcome === 'stopped') return out;
      // A run that succeeded is kept, whatever the stream said of the limit on the way.
      const limited = event.payload.outcome !== 'success' ? event.payload.usageLimit : undefined;
      // A step that ended without the limit starts its count of relaunches at the reset again.
      if (!limited && ticket?.usageRelaunches && job.queue === 'dev') out.events.push({ type: 'ticket.patched', patch: { usageRelaunches: null } });
      if (!limited && ticket?.usageAsks && job.queue === 'questions') out.events.push({ type: 'ticket.patched', patch: { usageAsks: null } });
      if (limited) {
        const usage = usageLimitDecision(out, event, ticket, workflow, limited);
        if (usage) return usage;
      }
      const outcome = job.queue === 'dev' ? (stagnationBlock(event.payload, workflow) ?? attemptDecision(event.payload, job)) : event.payload.outcome;
      // A frozen test the code cannot pass goes back to the tests first (ORC-499), while the preset's counter allows.
      const back = typeof outcome === 'object' && outcome.kind === 'question' && output?.frozen_conflict && !ticket?.blocked ? frozenConflictReturn(out, event, ticket, workflow, job, output.frozen_conflict) : undefined;
      if (back) return back;
      // Already blocked (a human's stop, a question journaled before ORC-400…): it keeps its reason and gets no second notice.
      if (typeof outcome === 'object') return ticket?.blocked ? out : block(out, workflow, { ...outcome, job: jobName });
      // A run that ended well on a ticket blocked meanwhile is kept, its block shown still (ORC-403), unless that block dropped it.
      if (event.payload.outcome === 'success' && ticket?.blocked && job.queue === 'dev' && !keepsDone(ticket, job)) return out;
      if (outcome === 'success') {
        if (job.step === 'intake') return intakeEnd(out, { event, ticket, workflow }, job, event.payload);
        if (job.step === 'spec_draft') return specEnd(out, { event, ticket, workflow }, job, event.payload);
        if (job.lens) return reviewEnd(out, { event, ticket, workflow }, job, job.lens, event.payload);
        // The findings the fix of the review loop contests stay open: the next review's lenses read them (ORC-184).
        const review = ticket?.reviewBlocking;
        if (job.input === 'findings' && review && output?.contested?.length) out.events.push({ type: 'ticket.patched', patch: { contested: { sha: review.sha, items: output.contested } } });
        // The answer agent's only: no human question waits on another job of its queue.
        if (isAnswerer(job) && output?.relay) return relayQuestion(success(out, { event, ticket, workflow }, job, runId, output), event, ticket, workflow);
        // The end of the step a frozen test conflict was sent back to (ORC-499): its verdict.
        const verdict = ticket?.frozenConflict?.report !== undefined && job.step === workflow.preset.frozenConflict?.goto ? frozenVerdict(out, event, ticket, workflow, job, output) : undefined;
        if (verdict) return verdict;
        let checked = job;
        if (job.name === workflow.relayJob) {
          // The relay job's answer checks nothing; its commit goes the reply's way, from its check on (ORC-375).
          const reply = event.payload.committed && ticket ? replyJob(event, ticket, workflow) : undefined;
          if (!reply) {
            if (event.payload.committed) out.trace.push(`relay: the commit of ${runId} is left unpublished, no reply rule starts a job in this state`);
            return success(out, { event, ticket, workflow }, job, runId, output);
          }
          checked = reply;
        }
        if (checked.verify.length === 0 && !checked.repoChecks && !checked.red && !goesThroughFreeze(ticket, checked)) return success(out, { event, ticket, workflow }, job, runId, output);
        out.events.push({ type: 'verify.started', runId });
        out.effects.push({ kind: 'run_verify', runId, job: checked.name, ...(output ? { output } : {}) });
        return out;
      }
      if (job.queue === 'questions') {
        out.effects.push({ kind: 'activity', type: 'error', body: 'I could not finish (failure or limit reached).', runId });
        return out;
      }
      const over = outcome === 'limit' ? event.payload.overBudget : undefined;
      if (over) {
        const reason = over === 'tokens' ? `The run ${jobName} spent its token budget (budgets.per_step_tokens, or what the ticket had left).` : `The run ${jobName} spent its turn budget (max_turns of its step).`;
        return block(out, workflow, { kind: 'budget', reason, job: jobName, tried: [`Started the run ${jobName}: stopped at its ${over === 'tokens' ? 'token' : 'turn'} budget.`] });
      }
      const reason =
        outcome === 'limit'
          ? `The run ${jobName} reached a limit (turns, duration or budget).`
          : `The run ${jobName} failed.`;
      return block(out, workflow, { kind: outcome === 'limit' ? 'limit' : 'failed', reason, job: jobName, tried: [`Started the run ${jobName}: ${outcome === 'limit' ? 'stopped at its limit' : 'it failed'}.`] });
    }
    case 'run.lost':
      return attemptLost(out, event, ticket, workflow);
    case 'blockers.done':
      return blockersDone(out, event, ticket, workflow);
    case 'agent.asked': {
      const { question, job, linearSessionId } = event.payload;
      const asker: Effect = { kind: 'activity', type: 'elicitation', body: question, ...(linearSessionId ? { linearSessionId } : {}) };
      // Not delegated: no reply on the ticket would resume it, so nothing blocks it; its thread hears the question (ORC-180).
      if (!ticket?.delegated) {
        if (linearSessionId) out.effects.push(asker);
        return out;
      }
      // A question thread hears it where it was asked; the dev session by the comment only, the one channel of a block.
      if (linearSessionId && linearSessionId !== ticket.linearSessionId) out.effects.push(asker);
      // The job at work is the step a reply resumes; a question run has none on the ticket.
      const at = ticket.activeJob ? { job: ticket.activeJob } : { step: job };
      return block(out, workflow, { kind: 'asked', reason: AGENT_QUESTION, ...at, tried: [`The run ${job} in progress: the agent asks for a clarification.`], question: question || undefined });
    }
    case 'verify.lost': {
      const { runId, job, output } = event.payload;
      const recent = ticket ? recentCuts(ticket, event.at) : [];
      const head = pushedHead(runId);
      if (recent.length >= CUT_RELAUNCHES) {
        // Nothing runs it any more: the ticket must not wait for its verdict, or no later start would pass it.
        out.events.push({ type: 'work.cancelled' });
        // The check of a human's push: its block says it is being checked, and would say so for good.
        const pushCheck = !!head && ticket?.blockKind === 'human_push';
        return ticket?.blocked && !pushCheck ? out : blockOnCuts(out, workflow, job, checkOf(workflow, job));
      }
      out.events.push({ type: 'ticket.patched', patch: { cutRelaunches: [...recent, event.at] } });
      out.effects.push({ kind: 'run_verify', runId, job, ...(output ? { output } : {}), ...(head ? { head } : {}) });
      return out;
    }
    case 'verify.passed': {
      const job = workflow.jobs[event.payload.job];
      if (!job) return out;
      // The commit found green goes out, and the job ends once it is out: until then the ticket stays held, and a stop fences the result. No sha: no commit to publish.
      const toPublish = publishes(job) ? event.payload.sha : undefined;
      const owes = nextOf(workflow, job).move;
      // The class verify read of this commit; a commit found green again keeps the one read of it before (ORC-198).
      const diffClass = event.payload.diffClass ?? (event.payload.sha && event.payload.sha === ticket?.verifiedSha ? ticket.diffClass : undefined);
      const patch = { verifyAttempts: 0, ...(ticket?.repeatedFailure ? { repeatedFailure: null } : {}), ...(ticket?.redAttempts ? { redAttempts: 0 } : {}), ...(event.payload.sha ? { verifiedSha: event.payload.sha } : {}), ...(event.payload.sha && diffClass !== ticket?.diffClass ? { diffClass: diffClass ?? null } : {}), ...(toPublish && owes ? { owedMove: owes } : {}) };
      out.events.push({ type: 'ticket.patched', patch });
      // A relaunch on failures still pending goes with them: settle would start it on a green check, in a loop just started over (ORC-360).
      const pending = ticket?.pendingJob;
      if (pending?.input === 'verify_failures') out.events.push({ type: 'pending.cleared', job: pending });
      if (job.red) return frozenThenSuccess(out, { event, ticket, workflow }, job, event.payload.runId, event.payload.output, event.payload.frozen, event.payload.frozenTouched);
      if (toPublish && diffClass && unapprovedConfig(ticket, diffClass)) return ticket?.blocked ? out : block(out, workflow, configGate(diffClass, job.name));
      if (toPublish) {
        const { runId, output, commands, visualProof, quality, properties } = event.payload;
        out.events.push({ type: 'verify.started', runId });
        // A rebase rewrites the branch (ORC-146): its commit may replace the head the factory published, and that head only.
        const rewrite = job.step === REBASE ? { rewrite: true as const } : {};
        out.effects.push({ kind: 'publish', runId, job: job.name, sha: toPublish, ...(output ? { output } : {}), ...(commands ? { commands } : {}), ...rewrite, ...(visualProof ? { visualProof } : {}), ...(quality ? { quality } : {}), ...(properties ? { properties } : {}) });
        return out;
      }
      return success(out, { event, ticket, workflow }, job, event.payload.runId, event.payload.output);
    }
    case 'publish.done': {
      const job = workflow.jobs[event.payload.job];
      if (!job) return out;
      // Owed by an earlier job of the ticket, whose publication was refused: first, as the job's own would be.
      const owed = ticket?.owedMove;
      const end = nextOf(workflow, job);
      if (owed) {
        out.events.push({ type: 'ticket.patched', patch: { owedMove: null } });
        if (!end.move) out.effects.push({ kind: 'move', to: owed });
      }
      success(out, { event, ticket, workflow }, job, event.payload.runId, event.payload.output);
      // What the owed move came with: `dev`'s AI review (ORC-183), started as that job's own end would have, or the ticket
      // would sit in AI Review with no review.
      const next = owed && !end.run ? jobEntering(workflow, owed) : undefined;
      if (next) startNext(out, event, ticket, next);
      return out;
    }
    case 'publish.refused': {
      const reason = `Publication refused: ${event.payload.reason}`;
      return ticket?.blocked ? out : block(out, workflow, publicationBlock(reason, event.payload.job));
    }
    case 'verify.failed': {
      const used = ticket?.verifyAttempts ?? 0;
      const { failures, job } = event.payload;
      const checked = workflow.jobs[job];
      if (checked?.red) return redFailed(out, { event, ticket, workflow }, checked, checked.red);
      if (ticket?.blocked) return keepsBlock(out, job);
      const repeated = repeatedFailure(ticket, event.payload);
      if (repeated && repeated.count >= workflow.limits.repeatedFailures) {
        out.events.push({ type: 'ticket.patched', patch: { repeatedFailure: repeated } });
        const reason = `Loop: same failure ${repeated.count} times in a row, with no code change.`;
        return block(out, workflow, { kind: 'loop', ...failedChecks(reason, failures), job, step: checkOf(workflow, job), attempts: repeated.count });
      }
      if (used + 1 < workflow.limits.verifyAttempts) {
        out.events.push({ type: 'ticket.patched', patch: { verifyAttempts: used + 1, ...(repeated ? { repeatedFailure: repeated } : {}) } });
        const spec = workflow.jobs[job];
        if (spec) startRun(out, event, ticket, spec, { input: 'verify_failures', inputText: JSON.stringify(failures), resume: true });
        return out;
      }
      const reason = `Checks still failing after ${workflow.limits.verifyAttempts} attempts.`;
      return block(out, workflow, { kind: 'limit', ...failedChecks(reason, failures), job, step: checkOf(workflow, job), attempts: workflow.limits.verifyAttempts });
    }
    case 'verify.errored': {
      // Not a failure of the work: no counter moves, and the agent gets nothing to fix. A human relaunch checks again.
      if (ticket?.blocked) return out;
      const { job, error, cause } = event.payload;
      const at = { job, step: checkOf(workflow, job) };
      if (cause === 'repo_config') return block(out, workflow, { kind: 'repo_config', reason: `${REPO_CONFIG_REFUSED}${error}`, ...at, tried: [`Started the verification of ${job}.`] });
      if (cause === 'environment') {
        const reason = `The checks of ${job} fail on the base commit too: a failure of the environment, not of the agent's work. ${sentence(error)}`;
        return block(out, workflow, { kind: 'environment', reason, ...at, tried: [`Started the verification of ${job}.`] });
      }
      const reason = `The verification of ${job} could not run: infrastructure failure, not the agent's fault.`;
      return block(out, workflow, { kind: 'infra', reason, ...at, tried: [`Started the verification of ${job}: ${error}`] });
    }
    case 'timer.fired': {
      const fired = event.payload;
      if (fired.kind === 'reconcile') {
        // The project's reconciliation (ORC-185): it runs, and the next one is armed, so the cadence lives in the store.
        out.effects.push({ kind: 'reconcile' });
        out.timers.push({ kind: 'reconcile', payload: {}, slot: 'reconcile', ms: RECONCILE_MS });
        return out;
      }
      const cut = fired.kind === 'usage.reset' && fired.payload.job && fired.payload.runId ? { job: workflow.jobs[fired.payload.job], runId: fired.payload.runId } : undefined;
      if (cut?.job) {
        // A question cut by the limit: asked again, from what it read, in its thread (`relaunchOf`). A code step's reset, armed by a
        // version before ORC-357, relaunches it the same way while the wait it recorded then still names its run and nothing runs
        // on the ticket; its launch refuses it on a ticket undelegated, blocked or delivered since.
        const current = cut.job.queue === 'questions' || (ticket?.usageWait?.runId === cut.runId && !ticket.activeRunId && !ticket.verifyingRunId);
        if (current) startRun(out, event, ticket, cut.job, { relaunchOf: cut.runId });
        else out.trace.push(`timer.fired usage.reset: ${cut.job.name} not resumed, the ticket moved on`);
        return out;
      }
      if (fired.kind === 'clarify.remind' || fired.kind === 'clarify.expire') return clarifyTimer(out, fired, ticket, workflow);
      if (fired.kind !== 'debounce') {
        // A usage reset without a job: armed by no version.
        out.trace.push(`timer.fired ${fired.kind}: no rule decides it yet`);
        return out;
      }
      const job = workflow.jobs[fired.payload.job];
      if (!job) return out;
      // A debounce armed before the block of a pending job no settle could start: that very job starts (ORC-339).
      const stranded = ticket?.delegated ? strandedPending(ticket, workflow) : undefined;
      if (stranded) return startPending(out, event, ticket!, workflow, stranded);
      const held = fired.payload.inbox ? heldInbox(ticket) : undefined;
      if (held) {
        out.trace.push(`timer.fired debounce: ${job.name} not started, ${held}`);
        return out;
      }
      // Armed before the wait on blockers began (ORC-363): the wait holds it back as it does a reply.
      const waits = heldByWait(ticket, job);
      if (waits) {
        out.trace.push(`timer.fired debounce: ${job.name} not started, ${waits}`);
        return out;
      }
      // Armed In Progress, before a delegation again took the ticket back to its intake or its spec: the step at work keeps the instruction
      // (ORC-422). A run, a waiting job or a wait on blockers held it above: what is left is a launch, `clarify` or the spec.
      if (job.name === DEV_FEEDBACK && ticket && beforeBuild(ticket, workflow, event.at)) {
        out.trace.push(`timer.fired debounce: ${job.name} not started, the ticket is not at work on the code yet`);
        return out;
      }
      // Armed in Human Review, a round of human feedback starts there only: the ticket moved since (Done, In Progress) keeps the feedback.
      if (humanRoundJob(workflow, job) && ticket?.logical !== 'human_review') {
        out.trace.push(`timer.fired debounce: ${job.name} not started, the ticket left Human Review`);
        return out;
      }
      if (ticket?.blocked && !refused(ticket, job)) unblock(out, event, ticket);
      humanRound(out, ticket, workflow, job, () => startRun(out, event, ticket, job, { input: job.input }));
      return out;
    }
    case 'effect.done':
      // A replay that found its effect already made (ORC-162): nothing to decide, but it stays visible.
      if (event.payload.deduplicated) out.trace.push(`effect ${event.payload.effectId} deduplicated${event.payload.ref ? ` (${event.payload.ref})` : ''}`);
      return out;
    case 'dead_letter.added': {
      // An event without a ticket, or a ticket the factory does not track: the dead letter waits for its repair.
      if (!ticket) return out;
      const { refused } = event.payload;
      if (refused) {
        // The ticket holding it is not at fault: never blocked. A thought leaves its session as it is (a run, a question
        // waiting); the session the refused event came from gets its answer. No session is opened when that one can be told.
        const from = refused.linearSessionId;
        const body = heldMessage(event.payload, refused.projectId, ticket.projectId, ticket.ticketId);
        if (ticket.linearSessionId || !from) out.effects.push({ kind: 'activity', type: 'thought', body });
        if (from && from !== ticket.linearSessionId) out.effects.push({ kind: 'activity', type: 'response', body, linearSessionId: from });
        return out;
      }
      const settled = settledTicket(ticket);
      if (settled) {
        out.trace.push(`dead_letter.added ignored: ticket ${settled}`);
        return out;
      }
      const reason = deadLetterReason(event.payload);
      // Already blocked (another dead letter, a failed effect, the red-CI bound…): that reason stays, so that
      // repairing this event does not lift a block that is not its own. The event is still announced.
      if (ticket.blocked) out.trace.push(`dead_letter.added: ticket already blocked (${ticket.blockReason ?? 'no reason'}), reason kept`);
      else out.events.push({ type: 'ticket.blocked', reason, kind: 'dead_letter', eventId: event.payload.eventId });
      out.effects.push({
        kind: 'block_comment',
        block: blockFacts({ reason, step: stepOf(workflow, ticket.activeJob ?? event.payload.eventType), attempts: event.payload.attempts ?? event.payload.failures, tried: [deadLetterTried(event.payload)], question: `Can a maintainer repair this event: \`factory run repair ${ticket.ticketId}\`?` }),
      });
      return out;
    }
    case 'effect.failed': {
      // `settle` is a step of the shell, not an effect of the workflow: its failure is only logged, unless it leaves a
      // pending job no run will start (ORC-339). Its block says so, and a reply resumes the ticket (ORC-196).
      const { kind, error, eventId } = event.payload;
      if (kind === 'settle') return ticket ? stuckPending(out, ticket, workflow, event.payload) : out;
      if (!ticket) return out;
      if (isRefusedNotice(eventId)) {
        out.trace.push('effect.failed ignored: the notice of a refused event, which blocks nothing');
        return out;
      }
      // Nothing more comes of it: no result will lift the hold `verify.passed` kept.
      if (kind === 'publish' && ticket.verifyingRunId) out.events.push({ type: 'work.cancelled' });
      // A Done whose merge died (ORC-148) is not delivered: the human hears it, the ticket back in Human Review. Once a
      // human took it out of Done meanwhile, the merge was given up: only answered, as a late refusal is.
      if (kind === 'merge' && ticket.prState !== 'MERGED') {
        const failed = `I could not merge PR #${ticket.prNumber}: ${error}.`;
        if (ticket.logical === 'done') return backToReview(out, failed, { ifDone: true });
        out.trace.push(`merge died, the ticket left Done (${ticket.logical}): answered only`);
        out.effects.push({ kind: 'comment', body: failed });
        return out;
      }
      // Nothing left to block: a delivered ticket, or one a human stopped (its reason stays).
      const settled = settledTicket(ticket);
      if (settled) {
        out.trace.push(`effect.failed ignored: ticket ${settled}`);
        return out;
      }
      // The comment of a block died (ORC-196): the tracker is down, the block keeps its reason and its step, shown in the Flow.
      if (kind === 'block_comment' && ticket.blocked) {
        out.trace.push('effect.failed ignored: the comment of a block, which keeps its reason');
        return out;
      }
      // The error notice of a block died: the ticket stays blocked for the reason the notice carried.
      if (eventId.startsWith('effect:') && ticket.blocked) {
        out.trace.push('effect.failed ignored: the notice of a block, which keeps its reason');
        return out;
      }
      const reason = `Error: ${error}`;
      // A start that died on a ticket blocked already (a question, or blocked since) leaves that block (ORC-540).
      if (event.payload.askedBy && ticket.blocked) {
        out.effects.push({ kind: 'activity', type: 'response', body: reason, linearSessionId: event.payload.askedBy });
        return out;
      }
      out.events.push({ type: 'ticket.blocked', reason, kind: 'infra' });
      // The error notice of a failed effect is not noticed again when it fails too: the tracker may be what fails.
      if (!eventId.startsWith('effect:')) out.effects.push({ kind: 'block_comment', block: blockFacts({ reason, step: stepOf(workflow, ticket.activeJob ?? kind), tried: [`The effect ${kind}, ${event.payload.attempts} times.`] }) });
      // A start that died never reached its launch's own notice (ORC-540).
      if (event.payload.askedBy) out.effects.push({ kind: 'activity', type: 'response', body: reason, linearSessionId: event.payload.askedBy });
      return out;
    }
    case 'pr.merged':
      // Delivered: the dev run in flight stops, and nothing pending, queued or debounced starts after the merge.
      // Before the reaction's effects, so its cleanup comes after the stop.
      cancelWork(out, 'built-in pr.merged: work cancelled');
      dropRelayed(out, ticket);
      // And its block lifted.
      if (ticket?.blocked) unblock(out, event, ticket);
      break;
    case 'pr.closed': {
      // Closed without merge (ORC-134): the run is cancelled as by a stop, then the reactions apply. The close
      // of another PR than the ticket's, of one already closed or merged, or of a done ticket cancels nothing.
      const n = event.payload.number;
      if (!ticket || ticket.prNumber !== n || ticket.prState === 'MERGED' || ticket.prState === 'CLOSED' || ticket.logical === 'done') {
        out.trace.push(`pr.closed: PR #${n} is not the open PR of a ticket at work, nothing cancelled`);
        break;
      }
      out.events.push({ type: 'ticket.patched', patch: { prState: 'CLOSED' } });
      // A ticket cancelled by a human is settled (ORC-170): its work already stopped, nothing to block nor to relaunch.
      if (ticket.logical === 'cancelled') {
        // No reaction either: a `stop` would block it, a `move` take it out of Canceled.
        out.trace.push('pr.closed: the ticket is cancelled, only the PR is recorded closed');
        return out;
      }
      out.trace.push('built-in pr.closed: work cancelled');
      stop(out, `PR #${n} closed without merge`, `PR #${n} was closed without merge: I am stopping work on this ticket. ${RELAUNCH}`, 'pr_closed');
      break;
    }
    case 'ticket.undelegated':
      // Its team got a repo, or delegated again with its `repo:` label the ticket went to its repo: here nothing waits any longer (ORC-171, ORC-291).
      // Otherwise taken back by a human (ORC-227): its work is cancelled as a cancel's is (ORC-170), a check, a waiting job and the
      // timers included, which the stop of a run under way does not reach. A blocked ticket keeps its block and its job: its work
      // already ended, by that stop when the reconciliation sent one first.
      if (isUnrouted(ticket)) out.events.push(...END_OF_WAIT);
      else if (state?.delegated && !state.blocked) cancelWork(out, 'built-in ticket.undelegated: work cancelled');
      // Blocked too: nobody implements it any more.
      dropRelayed(out, ticket);
      break;
    case 'label.changed': {
      // Routing is sticky (ORC-291): a ticket at work stays in its repo, whichever repo of the team a label added names.
      const { change, label, otherRepo } = event.payload;
      // The stop label the connection created before ORC-201 may still be in the team: whoever adds it is told how to stop.
      if (change === 'added' && label === 'agent:stop' && ticket?.delegated) {
        out.effects.push({ kind: 'comment', body: `The \`agent:stop\` label stops nothing any longer: to stop the work, press Stop in the agent session, write \`${STOP_COMMAND}\` there, or remove the delegation.` });
      }
      if (change === 'added' && otherRepo && ticket && holds(ticket)) {
        out.effects.push({ kind: 'comment', body: `This ticket stays on the repository ${event.projectId}: the repository does not change along the way. With no branch or PR yet, stop the work, remove the delegation, wait 5 minutes for the reconciliation to see it, then delegate again. Otherwise, open a new ticket for the other repository.` });
      }
      break;
    }
    case 'push.human': {
      const paused = humanPush(out, event, state, ticket, workflow);
      if (paused) return paused;
      break;
    }
    case 'pr.merge_refused':
      return mergeRefused(out, event, ticket, workflow);
    case 'pr.reviewed':
      return humanReview(out, event, ticket, workflow, matrix);
    case 'pr.conflicted':
      // The open PR of the ticket only is rebased (ORC-146): another PR's conflict, or a merged or closed one's, is recorded.
      if (!isOpenPr(ticket, event.payload.number)) {
        out.trace.push(`pr.conflicted: PR #${event.payload.number} is not the open PR of the ticket, nothing started`);
        return out;
      }
      if (isLeftHead(ticket, event.payload.headSha)) {
        out.trace.push(`pr.conflicted: head ${event.payload.headSha} of PR #${event.payload.number} was left behind by a push since, nothing started`);
        return out;
      }
      // A rebase already running or waiting takes the branch onto the base as it is then: a new head still in conflict asks no second one.
      if ([ticket.activeJob, ticket.pendingJob?.job].some((j) => j && stepOf(workflow, j) === REBASE)) {
        out.trace.push('pr.conflicted: a rebase is already running or waiting, nothing started');
        return out;
      }
      break;
    case 'default_branch.pushed':
    case 'ci.run_completed':
      // Facts for the measures (ORC-278): a revert of the ticket's PR, a CI run's duration. Nothing to decide.
      out.trace.push(`${event.type}: recorded for the measures`);
      return out;
    case 'pr.checks_failed':
    case 'pr.checks_passed': {
      // A CI verdict of the ticket's open PR only (ORC-466, ORC-469): another PR's, a merged or closed one's, starts no fix,
      // counts no round and lifts no block; nor one of a head a push, the factory's or a human's, left behind since. A head the
      // ticket never heard of may be a newer one whose push is not decided yet: it is read, as a verdict with no head is.
      const { number, headSha } = event.payload;
      if (!isOpenPr(ticket, number)) {
        out.trace.push(`${event.type}: PR #${number} is not the open PR of the ticket, ignored`);
        return out;
      }
      if (isLeftHead(ticket, headSha)) {
        out.trace.push(`${event.type}: head ${headSha} of PR #${number} was left behind by a push since, ignored`);
        return out;
      }
      if (event.type === 'pr.checks_failed') break;
      // A ticket blocked by the red-CI bound is no longer blocked for a reason that holds: the block is lifted. The count of
      // the review and CI loop stays, one per run (ORC-184): a review that keeps finding would loop between its fix and green CI.
      // No reaction follows, but the step a run published during the block asked for (ORC-416).
      if (ticket.blocked && ticket.blockKind === 'ci_bound') {
        out.events.push({ type: 'ticket.unblocked' });
        if (ticket.toldBlock) out.events.push({ type: 'ticket.patched', patch: { toldBlock: null } });
        startHanded(out, event, ticket, workflow);
      }
      // The fix of a red CI the wait kept fixes nothing any more (ORC-464): the blockers done make the start it waited for.
      if (ticket.waitingOn?.round === 'red_ci') {
        out.events.push({ type: 'ticket.patched', patch: { waitingOn: waitStart(ticket.waitingOn) } });
      }
      break;
    }
    case 'pr.opened': {
      // A new PR (another number) reopens a delivered ticket; the same PR seen again leaves it as it is,
      // unless it was closed: reopened, it is open again (ORC-134).
      const other = event.payload.number !== ticket?.prNumber;
      const reopens = other || ticket?.prState === 'CLOSED';
      // Another PR is another review and CI loop: the count of the previous one does not carry over (ORC-270).
      if (other) resetRedCi(out, ticket);
      // And another round of human review (ORC-190).
      if (other) resetHumanRounds(out, ticket);
      // Nor the red CI or the conflict a wait kept of the previous PR (ORC-464).
      if (other && ticket?.waitingOn?.round) out.events.push({ type: 'ticket.patched', patch: { waitingOn: waitStart(ticket.waitingOn) } });
      out.events.push({
        type: 'ticket.patched',
        patch: { prNumber: event.payload.number, prUrl: event.payload.url, ...(reopens ? { prState: 'OPEN' as const } : {}) },
      });
      out.effects.push({ kind: 'link_pr', url: event.payload.url });
      return out;
    }
    case 'session.stopped': {
      const sessionId = event.payload.linearSessionId;
      if (isQuestionSession(ticket, sessionId)) return stopQuestion(out, sessionId!);
      break;
    }
    case 'ticket.commented':
      // The reply to a block's comment (ORC-196). A ticket that waits for none: between humans.
      if (!ticket?.blocked || !ticket.delegated) {
        out.trace.push('ticket.commented: no reply awaited');
        return out;
      }
      if (!admitReply(out, event, ticket, matrix)) return out;
      // A command relaunches nothing, here as in a session.
      if (event.payload.kind === 'command') return factoryCommand(out, event, ticket, workflow);
      break;
    case 'session.mentioned':
      // An answer to the block (ORC-415): under the right of a reply, kept for the agent the reaction resumes.
      if (mentionAnswersBlock(event, ticket)) {
        if (!admitReply(out, event, ticket, matrix)) return out;
        break;
      }
      // Kept, as any message (ORC-180). One that asks for an action never takes the question path of its reaction.
      if (event.payload.kind && ticket) {
        const order = event.payload.kind === 'instruction' && ticket.delegated;
        keepMessage(out, event, order ? 'session' : 'thread');
        if (event.payload.kind === 'command') return factoryCommand(out, event, ticket, workflow);
        // On a blocked ticket, an instruction answered the block above (ORC-426).
        if (order) return regroup(out, event, ticket, workflow);
      }
      break;
    case 'command':
      if (event.payload.kind && ticket) keepMessage(out, event, 'session');
      break;
    case 'session.prompted':
      if (event.payload.kind) return classifiedReply(out, event, ticket, workflow, matrix);
      if (isQuestionSession(ticket, event.payload.linearSessionId)) {
        // Only who may answer the agent may ask the answering agent a question.
        if (!authorize(out, event, ticket, 'answer_clarify', 'linear_session', matrix)) return out;
        out.trace.push('built-in session.prompted (question session)');
        askInThread(out, event, ticket, workflow);
        return out;
      }
      // In the dev session, a reply relaunches a blocked ticket, or answers the agent; a refused one is not kept.
      if (!authorize(out, event, ticket, ticket?.blocked ? 'relaunch_blocked' : 'answer_clarify', 'linear_session', matrix)) return out;
      // A reply in the dev session is kept whether a reaction starts a job or not (I6).
      if (ticket) keepMessage(out, event, 'session');
      if (answersClarify(ticket)) return clarifyAnswer(out, event, ticket, workflow);
      break;
    default:
      break;
  }
  return react(out, event, ticket, workflow, matrix);
}
