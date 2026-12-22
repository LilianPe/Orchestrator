import { describe, expect, it } from 'vitest';
import { assessment, chainHarness, delegate, drafted, REQUESTER, result, SPEC, toBuild } from '../helpers/chain.js';

/** A reply to a ticket blocked at `intake` may carry guidance: the first writing step after it gets it too (ORC-516). */
const GUIDANCE = 'Stream the rows, ignore the XLSX case.';
const HEADING = '## Feedback to address';
const DESCRIPTION = 'Export the audits as CSV.\n\nAcceptance criteria:\n1. A CSV button downloads the list.';
const BLOCKED = { output: { ...result('Stuck.'), status: 'blocked' as const, question: 'Which list should I export?' } };
const DEV = { events: [{ kind: 'text' as const, text: 'Done.' }] };

type Harness = ReturnType<typeof chainHarness>;
const skills = (h: Harness) => h.runner.requests.map((r) => r.prompt.split('\n')[0]);
const reply = (h: Harness, body: string, kind: 'instruction' | 'command', taint?: 'untrusted') =>
  h.send('session.prompted', { linearSessionId: 'ls-1', body, author: 'Armand', ack: true, kind }, 'REL-1', { actor: REQUESTER, ...(taint ? { taint } : {}) });

async function blockedAtIntake(patch: (h: Harness) => void = () => {}) {
  const h = chainHarness();
  patch(h);
  h.tracker.addIssue({ identifier: 'REL-1', title: 'Export CSV', description: DESCRIPTION });
  h.runner.enqueue(BLOCKED);
  await delegate(h);
  expect(await h.ticket()).toMatchObject({ blocked: true, blockedJob: 'intake' });
  return h;
}

describe('guidance in the reply to a ticket blocked at intake (ORC-516)', () => {
  it('is read by intake, then by spec_draft, and not by the steps that work on the approved spec', async () => {
    const h = await blockedAtIntake();
    h.runner.enqueue(assessment(), drafted());
    await reply(h, GUIDANCE, 'instruction');
    await toBuild(h, { build: [DEV] });

    expect(skills(h)).toEqual(['/factory:intake', '/factory:intake', '/factory:spec-draft', '/factory:tests', '/factory:build']);
    const [, intake, spec, tests, build] = h.runner.requests;
    for (const run of [intake, spec]) expect(run!.prompt).toContain(GUIDANCE);
    expect(spec!.prompt).toContain(HEADING);
    for (const run of [tests, build]) expect(run!.prompt).not.toContain(GUIDANCE);
    expect((await h.ticket()).humanInbox.filter((i) => i.kind !== 'command')).toEqual([]);
  });

  it.each(['tests', 'build'])('without a spec, is read by %s', async (step) => {
    const h = await blockedAtIntake((h) => {
      const { preset } = h.project.workflow;
      h.project.workflow.preset = { ...preset, steps: preset.steps.map((s) => (s.id === 'intake' ? { ...s, next: step } : s)) };
    });
    h.runner.enqueue(assessment(), DEV);
    await reply(h, GUIDANCE, 'instruction');

    expect(skills(h).slice(0, 3)).toEqual(['/factory:intake', '/factory:intake', `/factory:${step}`]);
    expect(h.runner.requests[2]!.prompt).toContain(`${HEADING}\n- **Armand**`);
    expect(h.runner.requests[2]!.prompt).toContain(GUIDANCE);
  });

  it.each([
    ['blocks on a question, then is relaunched by a reply', BLOCKED, 'Try again.'],
    ['is refused by spec_check, then redrafts', drafted({ ...SPEC, criteria: [] }), undefined],
  ])('is still read by the draft that succeeds when the first one %s', async (_how, first, again) => {
    const h = await blockedAtIntake();
    h.runner.enqueue(assessment(), first, ...(again ? [] : [drafted()]));
    await reply(h, GUIDANCE, 'instruction', 'untrusted');
    if (again) {
      h.runner.enqueue(drafted());
      await reply(h, again, 'instruction');
    }

    expect(skills(h).slice(2)).toEqual(['/factory:spec-draft', '/factory:spec-draft']);
    const redraft = h.runner.requests[3]!;
    expect(redraft.prompt).toContain(GUIDANCE);
    expect((await h.store.getRun(redraft.runId))?.sensitivePaths).toBeTruthy();
    expect((await h.ticket()).humanInbox).toEqual([]);
  });

  it('keeps its taint in each step that reads it', async () => {
    const h = await blockedAtIntake();
    h.runner.enqueue(assessment(), drafted());
    await reply(h, GUIDANCE, 'instruction', 'untrusted');

    const runs = await Promise.all(h.runner.requests.slice(1).map((r) => h.store.getRun(r.runId)));
    expect(runs.map((r) => [r?.job, !!r?.sensitivePaths])).toEqual([['intake', true], ['spec', true]]);
  });

  it('a command sent while intake runs adds nothing to the spec', async () => {
    const h = chainHarness();
    h.tracker.addIssue({ identifier: 'REL-1', title: 'Export CSV', description: DESCRIPTION });
    h.runner.enqueue({ ...assessment(), hold: true }, drafted());
    await delegate(h);
    await reply(h, '/status', 'command');
    h.runner.release(h.runner.requests[0]!.runId);
    await h.orch.drained();

    expect(skills(h)).toEqual(['/factory:intake', '/factory:spec-draft']);
    expect(h.runner.requests[1]!.prompt).not.toContain(HEADING);
  });

  it('an answer to clarify reaches the spec as a decision only, not twice', async () => {
    const h = chainHarness();
    h.tracker.addIssue({ identifier: 'REL-1', title: 'Export CSV', description: DESCRIPTION });
    const question = 'Which list?';
    h.runner.enqueue(assessment({ complete: false, missing: [question] }));
    await delegate(h);
    expect((await h.ticket()).clarify).toBeTruthy();
    h.runner.enqueue(assessment(), drafted({ ...SPEC, decisions: [{ question, answer: GUIDANCE }] }));
    await reply(h, GUIDANCE, 'instruction');

    const spec = h.runner.requests[2]!.prompt;
    expect(spec).not.toContain(HEADING);
    expect(spec.split(GUIDANCE)).toHaveLength(2);
    expect((await h.ticket()).humanInbox).toEqual([]);
  });

  it('intake is given on each pass only what came in since its last one, one answer per question', async () => {
    const h = chainHarness();
    h.tracker.addIssue({ identifier: 'REL-1', title: 'Export CSV', description: DESCRIPTION });
    const ask = (question: string) => assessment({ complete: false, missing: [question] });
    h.runner.enqueue(ask('Which list?'), ask('Which order?'), assessment(), drafted({ ...SPEC, criteria: [] }), drafted());
    await delegate(h);
    await reply(h, 'The audits.', 'instruction');
    await reply(h, 'Newest first.', 'instruction');

    const second = h.runner.requests[2]!.prompt;
    expect(second).toContain('Newest first.');
    expect(second).not.toContain('The audits.');
  });

  it('a reply that relaunches a blocked draft does not repeat the answers to clarify', async () => {
    const h = chainHarness();
    h.tracker.addIssue({ identifier: 'REL-1', title: 'Export CSV', description: DESCRIPTION });
    const question = 'Which list?';
    const decided = drafted({ ...SPEC, decisions: [{ question, answer: GUIDANCE }] });
    h.runner.enqueue(assessment({ complete: false, missing: [question] }));
    await delegate(h);
    h.runner.enqueue(assessment(), BLOCKED, decided);
    await reply(h, GUIDANCE, 'instruction');
    await reply(h, 'Try again.', 'instruction');

    const redraft = h.runner.requests[3]!.prompt;
    expect(redraft).toContain('Try again.');
    expect(redraft.split(GUIDANCE)).toHaveLength(2);
  });
});
