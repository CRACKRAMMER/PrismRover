import { expect, it } from "vitest";
import { acceptsRole, roleCopy, roleDefinition, type RoleDraft } from "./roleDraft.logic";

const v: RoleDraft = {
  name: " Analyst ",
  description: " Dashboards ",
  icon: "",
  systemPrompt: " Help. ",
  provider: "codex",
  model: "fixture",
  profileId: "previous",
  policy: "auto",
  repoId: "r",
  enabled: true,
  id: "bot",
  threadId: "active",
  updatedAt: "v2",
  firstPrompt: "never auto-send",
};
it("reusable roles carry definition fields and no home thread or initial request", () => {
  expect(acceptsRole(v)).toBe(true);
  expect(acceptsRole({ ...v, updatedAt: undefined })).toBe(false);
  expect(acceptsRole({ ...v, policy: "admin" })).toBe(false);
  const saved = roleDefinition(v);
  expect(saved).toMatchObject({
    id: "bot",
    updatedAt: "v2",
    name: "Analyst",
    profileId: "",
    enabled: true,
  });
  expect(saved).not.toHaveProperty("firstPrompt");
  expect(saved).not.toHaveProperty("threadId");
  const copy = roleCopy(v);
  expect(copy).toMatchObject({
    id: undefined,
    updatedAt: undefined,
    threadId: undefined,
    enabled: false,
  });
  expect(acceptsRole(copy)).toBe(true);
});
