import type { BusEvent, SeqEvent } from '../server/events.js';

export type Listener = (e: SeqEvent) => void;

/** Typed in-process event bus. Every event gets an increasing seq (D-37). */
export class EventBus {
  private seq = 0;
  private listeners = new Set<Listener>();

  emit(e: BusEvent): SeqEvent {
    const ev = { ...e, seq: ++this.seq } as SeqEvent;
    for (const l of [...this.listeners]) {
      try {
        l(ev);
      } catch {
        /* a broken listener must not break the emitter */
      }
    }
    return ev;
  }

  subscribe(fn: Listener): () => void {
    this.listeners.add(fn);
    return () => this.listeners.delete(fn);
  }

  get lastSeq(): number {
    return this.seq;
  }
}
