import { describe, expect, it } from "vitest";
import {
  mergeCatalog,
  namedInstance,
  profileAvailable,
} from "./modelCatalog.logic";
const profiles = ["a", "b"].map((id) => ({
  id,
  name: "API " + id,
  model: "shared",
}));
const instances = profiles.map(({ id }) => ({
  id: "inst_api_" + id,
  driver: "api",
  apiProfileId: id,
  enabled: id === "a",
}));
const remote = profiles.map(({ id }) => ({
  id: "live",
  profileId: id,
  instanceId: "inst_api_" + id,
}));

describe("model catalogs stay inside the selected binding", () => {
  it("does not restore disabled profiles from remote or local suggestions", () => {
    expect(profileAvailable("b", instances)).toBe(false);
    const opts = mergeCatalog(
      "api",
      undefined,
      remote,
      [{ id: "saved", profileId: "b" }],
      profiles,
      instances,
    );
    expect(opts.map((o) => o.id)).toEqual(["live", "shared"]);
    expect(opts.every((o) => o.profileId === "a")).toBe(true);
    expect(
      mergeCatalog("api", "inst_api_b", remote, [], profiles, instances),
    ).toEqual([]);
  });
  it("keeps named instances separate and canonicalizes implicit IDs", () => {
    const both = instances.map((i) => ({ ...i, enabled: true }));
    expect(
      mergeCatalog("api", "inst_api_b", remote, [], profiles, both).map(
        (o) => o.profileId,
      ),
    ).toEqual(["b", "b"]);
    expect(namedInstance("inst_api_a")).toBe("");
    expect(namedInstance("inst_default_pi")).toBe("");
    expect(namedInstance("inst_pi_123")).toBe("inst_pi_123");
    const named = [{ driver: "pi", id: "inst_pi_123", enabled: true }];
    const live = [{ id: "base", instanceId: named[0].id }];
    expect(mergeCatalog("pi", undefined, live, [], [], named)).toEqual([]);
    expect(
      mergeCatalog("pi", named[0].id, live, [{ id: "plain" }], [], named),
    ).toMatchObject([{ id: "base", reasoningEfforts: [] }]);
  });
});
