// Negative & positive unit tests verifying all 5 architectural invariant rules actually catch drift.
import assert from "node:assert/strict";
import test from "node:test";
import {
  checkAccessMatrix,
  checkDestructiveCheckoutGuards,
  checkEventWhitelist,
  checkProtocolParity,
  checkZeroProdUnwraps,
  runAllInvariants,
} from "./check-invariants.mjs";

test("live repository passes all 5 architectural invariants", () => {
  const res = runAllInvariants(process.cwd());
  assert.equal(res.ok, true, `Unexpected violations:\n${res.errors.join("\n")}`);
  assert.ok(res.stats.registeredMethods >= 195);
  assert.ok(res.stats.destructiveGuardsChecked >= 5);
});

test("Rule 1 catches missing Rust METHOD_*, missing TS RpcMethodMap, and missing EVENT_*", () => {
  const errors = checkProtocolParity({
    registeredMethods: new Map([
      ["demo.ok", ["apps/proverd/src/rpc.rs"]],
      ["demo.unlisted", ["apps/proverd/src/rpc.rs"]],
    ]),
    rustProtocol: {
      methods: new Map([["demo.ok", "METHOD_DEMO_OK"]]),
      events: new Map([["demo.ev", "EVENT_DEMO_EV"]]),
    },
    tsProtocol: {
      methods: new Set(["demo.ok", "demo.ghost"]),
      events: new Set(["demo.ev", "demo.extraEv"]),
    },
  });
  assert.ok(errors.some((e) => e.includes("demo.unlisted") && e.includes("methods.rs")));
  assert.ok(errors.some((e) => e.includes("demo.unlisted") && e.includes("schema.ts")));
  assert.ok(errors.some((e) => e.includes("demo.ghost")));
  assert.ok(errors.some((e) => e.includes("demo.extraEv")));
});

test("Rule 2 catches raw string event literals while permitting EVENT_* and MCP notifications/*", () => {
  const errors = checkEventWhitelist({
    rustProtocol: {
      methods: new Map(),
      events: new Map([["thread.event", "EVENT_THREAD_EVENT"]]),
    },
    rustFiles: [
      {
        rel: "crates/rover-agent/src/fake.rs",
        content: `
          fn ok_calls() {
            bus.publish_ephemeral(EVENT_THREAD_EVENT, &v);
            mcp.notify("notifications/initialized", &v);
          }
          fn bad_calls() {
            bus.publish_ephemeral("thread.delta", &v);
            bus.publish_durable("stream", "custom.raw", &v);
          }
          #[cfg(test)]
          mod tests {
            fn ignored_in_tests() {
              bus.publish_durable("test", "event", &1);
            }
          }
        `,
      },
    ],
  });
  assert.equal(errors.length, 2, `Expected 2 violations, got: ${errors.join("; ")}`);
  assert.ok(errors.some((e) => e.includes("thread.delta")));
  assert.ok(errors.some((e) => e.includes("custom.raw")));
});

test("Rule 3 catches unclassified and overlapping RPC methods in access.rs", () => {
  const accessRs = `
    fn is_paired_read_method(m: &str) -> bool { matches!(m, "a.read" | "b.overlap") }
    fn is_paired_control_method(m: &str) -> bool { matches!(m, "b.overlap") }
    pub fn is_local_owner_only_method(m: &str) -> bool { matches!(m, "c.local") }
    pub fn paired_allowlisted_methods() -> &'static [&'static str] { &["a.read", "b.overlap"] }
    pub fn local_owner_only_methods() -> &'static [&'static str] { &["c.local"] }
  `;
  const { errors } = checkAccessMatrix({
    registeredMethods: new Map([
      ["a.read", ["rpc.rs"]],
      ["b.overlap", ["rpc.rs"]],
      ["c.local", ["rpc.rs"]],
      ["d.forgot", ["rpc.rs"]],
    ]),
    accessRs,
  });
  assert.ok(errors.some((e) => e.includes("b.overlap") && e.includes("multiple access buckets")));
  assert.ok(errors.some((e) => e.includes("d.forgot") && e.includes("unclassified")));
});

test("Rule 4 catches destructive checkout RPC missing assert_checkout_idle_for_worktree", () => {
  const { errors } = checkDestructiveCheckoutGuards({
    proverdFiles: [
      {
        rel: "apps/proverd/src/rpc.rs",
        content: `
          server.register_method("worktree.remove", |c, r| async move { assert_checkout_idle_for_worktree(); Ok(()) });
          server.register_method("git.discard", |c, r| async move { assert_checkout_idle_for_worktree(); Ok(()) });
          server.register_method("git.discardHunk", |c, r| async move { assert_checkout_idle_for_worktree(); Ok(()) });
          server.register_method("checkpoint.rollback", |c, r| async move { assert_checkout_idle_for_worktree(); Ok(()) });
          server.register_method("worktree.cleanupExecute", |c, r| async move { Ok(()) });
          server.register_method("racing.restore", |c, r| async move { Ok(()) });
          server.register_method("racing.previewRestore", |c, r| async move { Ok(()) });
        `,
      },
    ],
  });
  assert.equal(errors.length, 2);
  assert.ok(errors[0].includes("worktree.cleanupExecute"));
  assert.ok(errors[1].includes("racing.restore"));
});

test("Rule 5 catches bare .unwrap() in production code while ignoring comments and #[cfg(test)]", () => {
  const errors = checkZeroProdUnwraps({
    rustFiles: [
      {
        rel: "crates/rover-git/src/sample.rs",
        content: `
          // comment mentioning .unwrap() is allowed
          fn prod_bad(x: Option<i32>) -> i32 {
            x.unwrap()
          }
          #[cfg(test)]
          mod tests {
            fn ok_in_test() {
              Some(1).unwrap();
            }
          }
        `,
      },
    ],
  });
  assert.equal(errors.length, 1);
  assert.ok(errors[0].includes("crates/rover-git/src/sample.rs:4"));
});
