import { clockTime } from './Flow.js';
import type { UiState } from './state.js';
import type { JournalStatusView, JournalTicketView } from './types.js';

/** Where a ticket is now, in words: the line that heads its part of the journal (ORC-496). */
export function statusLine(s: JournalStatusView): string {
  switch (s.kind) {
    case 'blocked':
      return `Blocked${s.step ? ` at ${s.step}` : ''}: ${s.reason}`;
    case 'working':
      return `At work: ${s.step}`;
    case 'checking':
      return `Checking: ${s.step}`;
    case 'starting':
      return `Starting: ${s.step}`;
    case 'queued':
      return `Queued: ${s.step}`;
    case 'done':
      return 'Done';
    case 'cancelled':
      return 'Cancelled';
    case 'waiting':
      return `Waiting in ${s.state}`;
  }
}

/**
 * The log of the Flow (ORC-496): the daemon's last messages, then the journal by ticket, the one heard of last first, each headed by
 * where it is now, its events in order and cut into steps, each said in words, its type after.
 */
export function Journal({ tickets, logs, failed = false }: { tickets: JournalTicketView[]; logs: UiState['logs']; failed?: boolean }) {
  return (
    <section className="journal">
      <h2>Log</h2>
      {failed && <p className="flow-failed" role="alert">Journal out of date: reading it failed. Retrying within 10 s.</p>}
      {logs.length > 0 && (
        <ul className="logs">
          {logs.slice(0, 5).map((l, i) => (
            <li key={`log-${i}`} className={`log ${l.level}`}>{clockTime(l.at)} {l.message}</li>
          ))}
        </ul>
      )}
      {tickets.length ? (
        <div className="journal-tickets">
          {tickets.map((t) => (
            <article key={`${t.projectId}/${t.ticketId ?? ''}`} className="journal-ticket">
              <h3>{t.ticketId ? <>{t.ticketId} {t.title && <span className="title">{t.title}</span>}</> : 'Factory'} <span className="project">{t.projectId}</span></h3>
              {t.status && <p className={`journal-status ${t.status.kind}`}>{statusLine(t.status)}</p>}
              {t.steps.map((s, i) => (
                <div key={i} className="journal-step">
                  {s.step && <h4>{s.step}</h4>}
                  <ol>
                    {s.entries.map((e) => (
                      <li key={e.id} className={e.kept ? 'kept' : undefined}>
                        <time>{clockTime(e.at)}</time> {e.label} <code>{e.type}</code>
                      </li>
                    ))}
                  </ol>
                </div>
              ))}
            </article>
          ))}
        </div>
      ) : <p className="empty">Nothing journaled yet.</p>}
    </section>
  );
}
