import { PAUSED, STOPPED, TAKEN_OVER } from './block-cause.js';
import type { LogicalState } from './types.js';

/**
 * The messages the factory composes in Linear, in English and French (ORC-537). The engine decides in English and keeps the
 * message's key beside the text; the translation is made when it is written, so no decision depends on it.
 */
export type Language = 'en' | 'fr';

/** `agent_language` as the repository's configuration names it: these messages are translated in French alone. */
export const messageLanguage = (agentLanguage: string | undefined): Language => (agentLanguage === 'French' ? 'fr' : 'en');

/** What a stop's answer says of the way back: a reply on the ticket (ORC-196). */
export const RELAUNCH = 'Reply on this ticket to relaunch.';
const RELANCER = 'Répondez sur ce ticket pour relancer.';

const EN = {
  received: () => 'Got it.',
  secretMasked: () => 'Your message contained a secret: the factory masks it, but it is still visible in Linear. Revoke it and delete it from the message.',
  resuming: () => 'Noted, resuming.',
  resumesAfter: (p: { blockers: readonly string[] }) => `Noted: I resume once ${p.blockers.join(', ')} ${p.blockers.length > 1 ? 'are' : 'is'} done.`,
  lookingIntoIt: () => 'Noted, I am looking into it and will answer here.',
  notedDelivered: () => 'Noted, but this ticket is delivered: no step will pick it up again.',
  notedCancelled: () => 'Noted, but this ticket is cancelled: no step will pick it up unless a human moves it out of Canceled.',
  notedNextStep: () => 'Noted, taken into account at the next step.',
  draftingSpec: (p: { version: number }) => `Noted: I am drafting version ${p.version} of the spec.`,
  statusUntracked: () => 'I am not following this ticket.',
  statusState: (p: { state: LogicalState }) => `State: ${p.state}`,
  statusRunning: (p: { job: string }) => `Running: ${p.job}`,
  statusVerifying: () => 'Running: verification',
  statusBlocked: (p: { reason: string }) => `Blocked: ${p.reason}`,
  noReason: () => 'no recorded reason',
  statusWaiting: (p: { blockers: readonly string[] }) => `Waiting for: ${p.blockers.join(', ')} to be done`,
  statusMessages: (p: { count: number }) => `Messages waiting for the agent: ${p.count}`,
  reasonStopped: () => STOPPED,
  reasonPaused: () => PAUSED,
  reasonTakenOver: () => TAKEN_OVER,
  reasonPrClosed: (p: { number: number }) => `PR #${p.number} closed without merge`,
  stoppedQuestion: () => 'Stopped.',
  stopped: () => `Stopped. ${RELAUNCH}`,
  paused: () => `Paused from the dashboard. ${RELAUNCH}`,
  takenOver: () => `Taken over from the dashboard: a human works on the branch in a container of their own, or hands back a bundle the factory checks before any push. ${RELAUNCH}`,
  prClosed: (p: { number: number }) => `PR #${p.number} was closed without merge: I am stopping work on this ticket. ${RELAUNCH}`,
  planUnderstand: () => 'Understand',
  planQuestions: () => 'Questions',
  planSpec: () => 'Spec',
  planTests: () => 'Tests',
  planBuild: () => 'Build',
  planVerify: () => 'Verify',
  planPr: () => 'PR',
  liveCommand: () => 'Running a command',
  liveReading: () => 'Reading the code',
  liveSearching: () => 'Searching the code',
  liveEditing: () => 'Editing files',
  liveSkill: () => 'Following a method skill',
  liveSubagent: () => 'Working with a subagent',
  livePlanning: () => 'Updating its plan',
  liveWeb: () => 'Reading the web',
  liveSubmitting: () => 'Submitting its result',
  liveTool: () => 'Using a tool',
  liveStep: (p: { step: string }) => `step ${p.step}`,
};

const FR_STATES: Record<LogicalState, string> = {
  todo: 'à faire',
  spec: 'spécification',
  dev: 'développement',
  ai_review: 'relecture IA',
  human_review: 'relecture humaine',
  ready: 'prêt',
  done: 'terminé',
  cancelled: 'annulé',
};

const FR: { [K in keyof typeof EN]: (typeof EN)[K] } = {
  received: () => 'Bien reçu.',
  secretMasked: () => 'Votre message contenait un secret : la factory le masque, mais il reste visible dans Linear. Révoquez-le et supprimez-le du message.',
  resuming: () => 'C’est noté, je reprends.',
  resumesAfter: (p) => `C’est noté : je reprendrai quand ${p.blockers.join(', ')} ${p.blockers.length > 1 ? 'seront terminés' : 'sera terminé'}.`,
  lookingIntoIt: () => 'C’est noté, je regarde et je réponds ici.',
  notedDelivered: () => 'C’est noté, mais ce ticket est livré : aucune étape ne le reprendra.',
  notedCancelled: () => 'C’est noté, mais ce ticket est annulé : aucune étape ne le reprendra tant qu’un humain ne l’a pas sorti de Canceled.',
  notedNextStep: () => 'C’est noté, pris en compte à la prochaine étape.',
  draftingSpec: (p) => `C’est noté : je rédige la version ${p.version} de la spec.`,
  statusUntracked: () => 'Je ne suis pas ce ticket.',
  statusState: (p) => `État : ${FR_STATES[p.state]}`,
  statusRunning: (p) => `En cours : ${p.job}`,
  statusVerifying: () => 'En cours : vérification',
  statusBlocked: (p) => `Bloqué : ${p.reason}`,
  noReason: () => 'aucune raison enregistrée',
  statusWaiting: (p) => `En attente : la fin de ${p.blockers.join(', ')}`,
  statusMessages: (p) => `Messages en attente pour l’agent : ${p.count}`,
  reasonStopped: () => 'arrêté à la demande',
  reasonPaused: () => 'mis en pause depuis le tableau de bord',
  reasonTakenOver: () => 'reprise en main depuis le tableau de bord',
  reasonPrClosed: (p) => `PR #${p.number} fermée sans merge`,
  stoppedQuestion: () => 'Arrêté.',
  stopped: () => `Arrêté. ${RELANCER}`,
  paused: () => `Mis en pause depuis le tableau de bord. ${RELANCER}`,
  takenOver: () => `Repris en main depuis le tableau de bord : un humain travaille sur la branche dans son propre conteneur, ou rend un bundle que la factory vérifie avant tout push. ${RELANCER}`,
  prClosed: (p) => `La PR #${p.number} a été fermée sans merge : j’arrête le travail sur ce ticket. ${RELANCER}`,
  planUnderstand: () => 'Comprendre',
  planQuestions: () => 'Questions',
  planSpec: () => 'Spec',
  planTests: () => 'Tests',
  planBuild: () => 'Développement',
  planVerify: () => 'Vérification',
  planPr: () => 'PR',
  liveCommand: () => 'Exécution d’une commande',
  liveReading: () => 'Lecture du code',
  liveSearching: () => 'Recherche dans le code',
  liveEditing: () => 'Modification de fichiers',
  liveSkill: () => 'Application d’une méthode',
  liveSubagent: () => 'Travail avec un sous-agent',
  livePlanning: () => 'Mise à jour de son plan',
  liveWeb: () => 'Lecture du web',
  liveSubmitting: () => 'Envoi de son résultat',
  liveTool: () => 'Utilisation d’un outil',
  liveStep: (p) => `étape ${p.step}`,
};

const CATALOG = { en: EN, fr: FR };

export type MessageKey = keyof typeof EN;

/** A message as the journal keeps it: a catalogue entry and what fills it, or several joined. */
export type Message = { key: MessageKey; params?: Record<string, unknown> } | { parts: Message[]; join: ' ' | '\n' };

type Params<K extends MessageKey> = Parameters<(typeof EN)[K]>[0];
/** A text that fills a message may be a message itself, translated with it. */
type Filled<P> = { [N in keyof P]: string extends P[N] ? P[N] | Message : P[N] };

export function say<K extends MessageKey>(key: K, ...params: [Params<K>] extends [undefined] ? [] : [Filled<Params<K>>]): Message {
  return params.length ? { key, params: params[0] as Record<string, unknown> } : { key };
}

const isMessage = (v: unknown): v is Message => v !== null && typeof v === 'object' && ('key' in v || 'parts' in v);

export function render(m: Message, language: Language): string {
  if ('parts' in m) return m.parts.map((p) => render(p, language)).join(m.join);
  const params = m.params && Object.fromEntries(Object.entries(m.params).map(([k, v]) => [k, isMessage(v) ? render(v, language) : v]));
  return (CATALOG[language][m.key] as (p: unknown) => string)(params);
}

/** A text the factory writes, in English, with the message it words. */
export const worded = (msg: Message): { body: string; msg: Message } => ({ body: render(msg, 'en'), msg });

/** The text to write: translated only when the message words all of `body`, so nothing added to it is ever lost. */
export function inLanguage({ body, msg }: { body: string; msg?: Message }, language: Language): string {
  return msg && language !== 'en' && render(msg, 'en') === body ? render(msg, language) : body;
}
