import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import { Journal, statusLine } from './Journal.js';
import type { JournalTicketView } from './types.js';

const at = (s: number) => Date.UTC(2026, 10, 30, 9, 0, s);
const entry = (id: string, type: string, label: string, s: number, kept = false) => ({ id, type, at: at(s), label, kept });

const working: JournalTicketView = {
  projectId: 'p', ticketId: 'ORC-1', title: 'Export', status: { kind: 'working', step: 'spec' },
  steps: [
    { step: null, entries: [entry('d', 'ticket.delegated', 'Delegated to the factory', 0)] },
    { step: 'intake', entries: [entry('e1', 'effect.done', 'intake started', 1), entry('f', 'run.finished', 'intake ended: success, 3 turns', 2)] },
    { step: 'spec', entries: [entry('e2', 'effect.done', 'spec started', 3)] },
  ],
};
const blocked: JournalTicketView = {
  projectId: 'replay', ticketId: 'ORC-2', title: 'Import', status: { kind: 'blocked', step: 'dev', reason: 'The CI failed three times on the same test.' },
  steps: [{ step: 'dev', entries: [entry('e3', 'effect.done', 'kept (replay), not sent: block comment', 4, true)] }],
};

const page = (tickets: JournalTicketView[]) => renderToStaticMarkup(createElement(Journal, { tickets, logs: [] }));
const text = (html: string) => html.replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ');

describe('the journal of the dashboard (ORC-496)', () => {
  it('heads each ticket with where it is now, before its events (criteria 1 and 3)', () => {
    const t = text(page([working, blocked]));
    expect(t).toContain('ORC-1 Export p At work: spec');
    expect(t).toContain('ORC-2 Import replay Blocked at dev: The CI failed three times on the same test.');
    expect(t.indexOf('At work: spec')).toBeLessThan(t.indexOf('Delegated to the factory'));
  });

  it('groups the events by step, each said in words first and its technical type second', () => {
    const t = text(page([working]));
    expect(t).toMatch(/intake .*intake started effect\.done .*intake ended: success, 3 turns run\.finished .*spec .*spec started effect\.done/);
    expect(t).toContain('Delegated to the factory ticket.delegated');
  });

  it('shows a kept effect of a replay as such (criterion 2)', () => {
    const html = page([blocked]);
    expect(html).toMatch(/<li class="kept"[^>]*>.*kept \(replay\), not sent: block comment/);
  });

  it('says each status in words', () => {
    expect(statusLine({ kind: 'checking', step: 'dev' })).toBe('Checking: dev');
    expect(statusLine({ kind: 'starting', step: 'dev' })).toBe('Starting: dev');
    expect(statusLine({ kind: 'queued', step: 'spec' })).toBe('Queued: spec');
    expect(statusLine({ kind: 'done' })).toBe('Done');
    expect(statusLine({ kind: 'cancelled' })).toBe('Cancelled');
    expect(statusLine({ kind: 'waiting', state: 'human_review' })).toBe('Waiting in human_review');
    expect(statusLine({ kind: 'blocked', step: null, reason: 'Stopped on request' })).toBe('Blocked: Stopped on request');
  });

  it('puts the factory’s own events under the factory, with no status line', () => {
    const t = text(page([{ projectId: 'p', ticketId: null, title: null, status: null, steps: [{ step: null, entries: [entry('x', 'control.pause', 'Paused the factory', 5)] }] }]));
    expect(t).toContain('Factory');
    expect(t).toContain('Paused the factory control.pause');
  });

  it('names each ticket’s project, so the same ticket or the factory of two projects stay apart', () => {
    const t = text(page([blocked, { projectId: 'p', ticketId: null, title: null, status: null, steps: [] }]));
    expect(t).toContain('ORC-2 Import replay Blocked');
    expect(t).toContain('Factory p');
  });

  it('says when the journal has nothing yet', () => {
    expect(text(page([]))).toContain('Nothing journaled yet.');
  });
});
