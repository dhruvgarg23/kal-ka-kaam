import type { ReminderEvent } from '../types.ts';

type ReminderListener = (event: ReminderEvent) => void;

/** Tiny in-process workspace-scoped pub/sub for reminder SSE streams. */
export class ReminderHub {
  private readonly listeners = new Map<string, Set<ReminderListener>>();

  subscribe(workspaceId: string, listener: ReminderListener): () => void {
    let set = this.listeners.get(workspaceId);
    if (!set) {
      set = new Set();
      this.listeners.set(workspaceId, set);
    }
    set.add(listener);
    let active = true;
    return () => {
      if (!active) return;
      active = false;
      const current = this.listeners.get(workspaceId);
      if (!current) return;
      current.delete(listener);
      if (current.size === 0) this.listeners.delete(workspaceId);
    };
  }

  publish(workspaceId: string, event: ReminderEvent): void {
    const set = this.listeners.get(workspaceId);
    if (!set) return;
    for (const listener of [...set]) {
      try {
        listener(event);
      } catch {
        // One broken subscriber must not block other streams or the scheduler.
      }
    }
  }

  subscriberCount(workspaceId: string): number {
    return this.listeners.get(workspaceId)?.size ?? 0;
  }
}

export function createReminderHub(): ReminderHub {
  return new ReminderHub();
}
