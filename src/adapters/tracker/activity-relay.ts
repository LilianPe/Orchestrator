import { render, say, type Language, type MessageKey } from '../../core/messages.js';
import type { RunStreamEvent } from '../runner/types.js';
import type { ActivityInput } from './types.js';

/**
 * What the live feed says of a tool, in the factory's words (ORC-214): a closed table, never the tool's parameters (a command,
 * a path, a search, which the agent writes) nor the name of a tool outside it.
 */
type LiveKey = Extract<MessageKey, `live${string}`>;
const TOOL_LABELS: Record<string, LiveKey> = {
  Bash: 'liveCommand',
  Read: 'liveReading',
  Grep: 'liveSearching',
  Glob: 'liveSearching',
  LS: 'liveReading',
  Edit: 'liveEditing',
  MultiEdit: 'liveEditing',
  Write: 'liveEditing',
  NotebookEdit: 'liveEditing',
  Skill: 'liveSkill',
  Task: 'liveSubagent',
  Agent: 'liveSubagent',
  TodoWrite: 'livePlanning',
  WebFetch: 'liveWeb',
  WebSearch: 'liveWeb',
  mcp__factory__submit_result: 'liveSubmitting',
};
const OTHER_TOOL: LiveKey = 'liveTool';
const LABELS = [...new Set([...Object.values(TOOL_LABELS), OTHER_TOOL])];
const label = (key: LiveKey, language: Language = 'en'): string => render({ key }, language);

/**
 * The agent's thoughts are not relayed: what it says of its work reaches Linear only through what the factory composes of its result.
 * The dashboard's live feed of a run shows the same (ORC-301).
 */
export function composedActivity(ev: RunStreamEvent, step: string): ActivityInput | undefined {
  if (ev.kind !== 'tool') return undefined;
  return { type: 'action', action: label(TOOL_LABELS[ev.name] ?? OTHER_TOOL), parameter: render(say('liveStep', { step }), 'en'), ephemeral: true };
}

/** A composed activity as written to the Linear session (ORC-537); the dashboard's feed stays in English. */
export function activityIn(a: ActivityInput, step: string, language: Language): ActivityInput {
  const key = a.type === 'action' ? LABELS.find((k) => label(k) === a.action) : undefined;
  if (language === 'en' || a.type !== 'action' || !key) return a;
  return { ...a, action: label(key, language), parameter: render(say('liveStep', { step }), language) };
}

/** The live feed of a run in its Linear session: at most one composed activity (what the agent does, at which step) per interval, the latest. */
export class ActivityRelay {
  private last = Number.NEGATIVE_INFINITY;
  private pending: ActivityInput | undefined;
  private timer: NodeJS.Timeout | undefined;
  private sending: Promise<void> = Promise.resolve();

  constructor(
    private send: (a: ActivityInput) => Promise<void>,
    private step: string,
    private intervalMs = 2000,
    private now: () => number = Date.now,
  ) {}

  push(ev: RunStreamEvent): void {
    const a = composedActivity(ev, this.step);
    if (a) this.pushActivity(a);
  }

  /** An activity already composed (`composedActivity`), as the daemon does once for the dashboard too (ORC-301). */
  pushActivity(a: ActivityInput): void {
    this.pending = a;
    const wait = this.last + this.intervalMs - this.now();
    if (wait <= 0) this.fire();
    else if (!this.timer) {
      this.timer = setTimeout(() => {
        this.timer = undefined;
        this.fire();
      }, wait);
    }
  }

  private fire(): void {
    const a = this.pending;
    if (!a) return;
    this.pending = undefined;
    this.last = this.now();
    this.sending = this.sending.then(() => this.send(a)).catch(() => undefined);
  }

  async flush(): Promise<void> {
    if (this.timer) clearTimeout(this.timer);
    this.timer = undefined;
    this.pending = undefined;
    await this.sending;
  }
}
