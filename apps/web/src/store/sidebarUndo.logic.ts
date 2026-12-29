// Keep one short-lived inverse per window. An older RPC response must
// never replace the undo for an action initiated more recently.
export type SidebarChange =
  | { kind: "mark"; threadId: string; previous: boolean; revision: number }
  | {
      kind: "pin";
      field: "pinnedRepoIdsByHost" | "pinnedThreadIdsByHost";
      before: string[];
      after: string[];
    };

export class SidebarUndo {
  private version = 0;
  private pending?: { host: string; at: number; change: SidebarChange };
  clear() {
    this.pending = undefined;
    this.version++;
  }
  begin(host: string) {
    this.clear();
    const ticket = this.version;
    return (change: SidebarChange, now = Date.now()) => {
      if (ticket !== this.version) return;
      this.pending = { host, at: now, change };
      this.version++;
    };
  }
  take(host: string, now = Date.now()) {
    const last = this.pending;
    this.clear();
    if (last && last.host === host && now >= last.at && now - last.at < 5000)
      return last.change;
  }
}
