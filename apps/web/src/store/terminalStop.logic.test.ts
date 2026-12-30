import { afterEach, expect, it, vi } from "vitest";
import { sameTerminal, stopStatus, waitForTerminalExit } from "./terminalStop.logic";

const terminal = { id: "pty", createdAt: "first", status: "running" as const };
const target = { transport: {}, activeNodeId: "host", id: terminal.id, createdAt: terminal.createdAt };
type Snapshot = Parameters<typeof stopStatus>[0];

function fixture() {
  let state: Snapshot = { ...target, ptySessions: [terminal] };
  const listeners = new Set<() => void>();
  return {
    getState: () => state,
    subscribe(listener: () => void) {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    update(patch: Partial<Snapshot>) {
      state = { ...state, ...patch };
      for (const listener of listeners) listener();
    },
    listeners,
  };
}

afterEach(() => vi.useRealTimers());

it("recognizes exit on either side of the stop response without leaving listeners", async () => {
  vi.useFakeTimers();
  const source = fixture();
  const finished = waitForTerminalExit(source, target);
  expect(source.listeners.size).toBe(1);
  source.update({ ptySessions: [{ ...terminal }] });
  expect(source.listeners.size).toBe(1);
  source.update({ ptySessions: [{ ...terminal, status: "exited" }] });
  await finished;
  expect(stopStatus(source.getState(), target)).toBe("exited");
  await waitForTerminalExit(source, target);
  expect(source.listeners.size).toBe(0);
  expect(vi.getTimerCount()).toBe(0);
});

it("drops an outstanding stop on host, connection or terminal replacement", async () => {
  vi.useFakeTimers();
  for (const patch of [
    { activeNodeId: "another" },
    { transport: {} },
    { ptySessions: [] },
    { ptySessions: [{ ...terminal, createdAt: "second", status: "exited" as const }] },
  ]) {
    const source = fixture();
    const finished = waitForTerminalExit(source, target);
    source.update(patch);
    await finished;
    expect(stopStatus(source.getState(), target)).toBe("detached");
    expect(source.listeners.size).toBe(0);
    expect(vi.getTimerCount()).toBe(0);
  }
  expect(sameTerminal(target, { ...target })).toBe(true);
  for (const patch of [{ transport: {} }, { activeNodeId: "other" }, { id: "other" }, { createdAt: "later" }])
    expect(sameTerminal(target, { ...target, ...patch })).toBe(false);
});

it("never declares a running terminal dead on timeout", async () => {
  vi.useFakeTimers();
  const source = fixture();
  const finished = waitForTerminalExit(source, target, 50);
  await vi.advanceTimersByTimeAsync(50);
  await finished;
  expect(stopStatus(source.getState(), target)).toBe("running");
  expect(source.listeners.size).toBe(0);
  expect(vi.getTimerCount()).toBe(0);
});
