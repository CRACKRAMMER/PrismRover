import { expect, it } from "vitest";
import type { AgentInfo } from "@prism-rover/protocol";
import { agentAvailable, agentNotice } from "./agentAvailability";

const agy: AgentInfo = {
  id:"agy", label:"Antigravity", protocol:"acp", custom:false, available:true,
  readOnly:true, supportsMcp:false, supportsModel:true, supportsPolicy:false,
};
it("does not infer access from installed binaries on an older host", () => {
  expect(agentAvailable(agy,"work")).toBe(false);
  expect(agentNotice(agy,"work",true)).toContain("升级");
  expect(agentAvailable({...agy,id:"codex"},"work")).toBe(true);
});
it("uses worktree IDs without implicitly authorizing new branches", () => {
  const restricted = {...agy,allowedWorktrees:["test"]};
  expect(agentAvailable(restricted,"test")).toBe(true);
  expect(agentAvailable(restricted,"other")).toBe(false);
  expect(agentAvailable(restricted,null)).toBe(false);
  expect(agentNotice(restricted,"other",false)).toContain("not authorized");
});
