// M14 Addendum E (E-4): the next-step hint of a board card (pure; no DOM imports).
import type { BoardSnapshot } from './api';

/** E-4: a board card's one-line next step. */
export function nextStepHint(reason: string, snap: BoardSnapshot, entityId: string): string {
  switch (reason) {
    case 'question': {
      const n = snap.questions.filter((q) => q.entityId === entityId).length;
      return `Answer ${n || ''} question${n === 1 ? '' : 's'}`.replace('  ', ' ');
    }
    case 'plan':
      return 'Confirm plan';
    case 'approve':
      return 'Accept plan';
    case 'review':
      return 'Review & merge';
    case 'proposal':
      return 'Review spec proposal';
    case 'verify':
      return 'Verification failed — create follow-ups';
    case 'error': {
      const d = snap.needsYou.find((n) => n.entityId === entityId)?.detail ?? '';
      return /usage limit/i.test(d) ? 'Fix: usage limit' : 'Fix: error';
    }
    default:
      return 'Needs you';
  }
}
