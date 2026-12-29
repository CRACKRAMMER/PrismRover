import { it, expect } from "vitest";
import { commandScope, commandsFor } from "./commandCatalog.logic";

it("scopes late catalogues by host and the selected receiver, including switch-back races", () => {
  const thread = {
    id: "session",
    repoId: "repo",
    worktreeId: "branch",
    provider: "api",
    profileId: "p",
    roleId: "r",
    instanceId: "i",
  };
  const state = {
    activeNodeId: "one",
    activeThreadId: thread.id,
    threads: [thread],
    agentCommands: [
      {
        name: "/private",
        category: "skill" as const,
        provider: "api",
        description: "",
      },
    ],
    agentCommandScope: commandScope("one", thread),
  };
  expect(commandsFor(state, "session")).toBe(state.agentCommands);
  expect(commandsFor(state, "other")).toEqual([]);
  expect(commandsFor({ ...state, activeNodeId: "two" }, "session")).toEqual([]);
  for (const key of Object.keys(thread)) {
    expect(
      commandsFor(
        { ...state, threads: [{ ...thread, [key]: "other" }] },
        "session",
      ),
    ).toEqual([]);
  }
});
