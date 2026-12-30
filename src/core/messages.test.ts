import { describe, expect, it } from 'vitest';
import { composedActivity, activityIn } from '../adapters/tracker/activity-relay.js';
import { inLanguage, messageLanguage, render, say, worded } from './messages.js';
import { planIn, startPlan } from './session-plan.js';

describe('the messages the factory composes (ORC-537)', () => {
  it('words a message in French, its parts and the messages that fill it included', () => {
    const status = { join: '\n' as const, parts: [say('statusState', { state: 'human_review' }), say('statusBlocked', { reason: say('reasonStopped') })] };
    expect(render(status, 'en')).toBe('State: human_review\nBlocked: Stopped on request');
    expect(render(status, 'fr')).toBe('État : relecture humaine\nBloqué : arrêté à la demande');
  });

  it('words the reasons of a take-over and of a closed PR as the decisions record them', () => {
    expect(render(say('reasonTakenOver'), 'en')).toBe('Taken over from the dashboard');
    expect(render(say('reasonPrClosed', { number: 12 }), 'en')).toBe('PR #12 closed without merge');
    expect(render(say('reasonPrClosed', { number: 12 }), 'fr')).toBe('PR #12 fermée sans merge');
  });

  it('leaves a free text that fills a message as it is', () => {
    expect(render(say('statusBlocked', { reason: 'CI still failing.' }), 'fr')).toBe('Bloqué : CI still failing.');
  });

  it('translates in French only, and only the body its message words', () => {
    const e = worded(say('received'));
    expect(inLanguage(e, 'en')).toBe('Got it.');
    expect(inLanguage(e, 'fr')).toBe('Bien reçu.');
    expect(inLanguage({ body: 'Got it. And more.', msg: e.msg }, 'fr')).toBe('Got it. And more.');
    expect(inLanguage({ body: 'Got it.' }, 'fr')).toBe('Got it.');
  });

  it('takes French from the repository’s language, and English from any other', () => {
    expect(messageLanguage('French')).toBe('fr');
    expect(['German', 'auto', undefined].map(messageLanguage)).toEqual(['en', 'en', 'en']);
  });

  it('names the plan’s steps in French', () => {
    expect(planIn(startPlan(), 'en')).toEqual(startPlan());
    expect(planIn(startPlan(), 'fr').map((s) => s.content)).toEqual(['Comprendre', 'Questions', 'Spec', 'Tests', 'Développement', 'Vérification', 'PR']);
    expect(planIn(startPlan(), 'fr')[0]!.status).toBe('inProgress');
  });

  it('words the live feed in French, the step’s name kept', () => {
    const a = composedActivity({ kind: 'tool', name: 'Read' } as Parameters<typeof composedActivity>[0], 'dev')!;
    expect(activityIn(a, 'dev', 'en')).toEqual(a);
    expect(activityIn(a, 'dev', 'fr')).toEqual({ type: 'action', action: 'Lecture du code', parameter: 'étape dev', ephemeral: true });
  });
});
