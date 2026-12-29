export type Location = { worktree: string; chat: string | null };

export function samePlace(a?: Location, b?: Location) {
  return !!a && !!b && a.worktree === b.worktree && a.chat === b.chat;
}

// Host-local, memory-only history. Never resolve an offline or removed target
// against another host and don't record loading states or deleted conversations.
export class ChatHistory {
  private entries: Location[] = [];
  private cursor = -1;

  visit(place: Location) {
    if (samePlace(this.entries[this.cursor], place)) return;
    this.entries = this.entries.slice(0, this.cursor + 1);
    this.entries.push(place);
    if (this.entries.length > 100) this.entries.shift();
    this.cursor = this.entries.length - 1;
  }
  go(step: 1 | -1, valid: (place: Location) => boolean) {
    for (
      let i = this.cursor + step;
      i >= 0 && i < this.entries.length;
      i += step
    ) {
      if (
        valid(this.entries[i]) &&
        !samePlace(this.entries[i], this.entries[this.cursor])
      ) {
        this.cursor = i;
        return this.entries[i];
      }
    }
  }
  lastOther(worktree: string, valid: (place: Location) => boolean) {
    return this.entries
      .slice(0, this.cursor)
      .reverse()
      .find((x) => x.worktree !== worktree && valid(x));
  }
}

export function adjacent(ids: string[], current: string | null, delta: number) {
  if (!ids.length) return;
  const index = current ? ids.indexOf(current) : -1;
  if (index < 0) return ids[delta < 0 ? ids.length - 1 : 0];
  return ids[(index + ids.length + delta) % ids.length];
}
