// Keep a bounded list of immutable snapshots. References to unchanged steps
// can be shared, including when an entire branch is reordered.
export interface History<T> {
  previous: T[];
  value: T;
  next: T[];
}

export function initial<T>(value: T): History<T> {
  return { previous: [], value, next: [] };
}

export function revise<T>(h: History<T>, value: T): History<T> {
  return h.value === value ? h : { previous: [...h.previous.slice(-39), h.value], value, next: [] };
}

export function travel<T>(h: History<T>, way: "previous" | "next"): History<T> {
  const from = h[way];
  if (!from.length) return h;
  const to = way === "previous" ? "next" : "previous";
  return {
    ...h,
    value: from[from.length - 1],
    [way]: from.slice(0, -1),
    [to]: [...h[to], h.value],
  };
}

export type DesignKind = "swarm" | "workflow" | "role" | "trigger" | "schedule";
export function designPrefix(host: string, kind: DesignKind) {
  return JSON.stringify([host, kind]) + ".";
}
