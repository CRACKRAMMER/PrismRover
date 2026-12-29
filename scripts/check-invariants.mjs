// PrismRover architectural invariant gate (5 hard rules, zero external deps).
// Enforced locally via `npm run invariants:check` and in `.github/workflows/ci.yml`.
import { readdirSync, readFileSync, statSync } from "node:fs";
import { join, relative } from "node:path";
import { pathToFileURL } from "node:url";

const COORD_ONLY_METHODS = new Set([
  "coord.signal.offer",
  "coord.signal.answer",
  "coord.signal.ice",
]);

const DESTRUCTIVE_CHECKOUT_PATTERNS = [
  /^worktree\.remove/,
  /^worktree\.cleanupExecute$/,
  /^git\.discard/,
  /^git\.reset/,
  /^checkpoint\.rollback/,
  /^racing\.restore$/,
];

function walkRsFiles(root, dir, out = []) {
  let entries;
  try {
    entries = readdirSync(dir);
  } catch {
    return out;
  }
  for (const name of entries.sort()) {
    if (name === "target" || name === "node_modules" || name === "examples") continue;
    const full = join(dir, name);
    const st = statSync(full);
    if (st.isDirectory()) {
      walkRsFiles(root, full, out);
    } else if (name.endsWith(".rs")) {
      out.push({ full, rel: relative(root, full).replaceAll("\\", "/") });
    }
  }
  return out;
}

export function stripRustTestSection(source) {
  const idx = source.search(/^\s*#\[cfg\(test\)\]/m);
  return idx === -1 ? source : source.slice(0, idx);
}

function stripRustComments(source) {
  // Remove block comments and line comments while keeping newline count intact.
  return source
    .replace(/\/\*[\s\S]*?\*\//g, (m) => m.replace(/[^\n]/g, " "))
    .replace(/\/\/[^\n]*/g, "");
}

function lineNumberAt(text, offset) {
  let ln = 1;
  for (let i = 0; i < offset; i++) {
    if (text.charCodeAt(i) === 10) ln++;
  }
  return ln;
}

export function extractRegisteredMethods(files) {
  const registered = new Map();
  for (const { rel, content } of files) {
    const prod = stripRustComments(stripRustTestSection(content));
    for (const m of prod.matchAll(/register_method\(\s*"([^"]+)"/g)) {
      const list = registered.get(m[1]) ?? [];
      list.push(rel);
      registered.set(m[1], list);
    }
  }
  return registered;
}

export function parseRustProtocol(methodsRs) {
  const methods = new Map();
  const events = new Map();
  for (const m of methodsRs.matchAll(/pub const (METHOD_[A-Z0-9_]+):\s*&str\s*=\s*"([^"]+)"/g)) {
    methods.set(m[2], m[1]);
  }
  for (const m of methodsRs.matchAll(/pub const (EVENT_[A-Z0-9_]+):\s*&str\s*=\s*"([^"]+)"/g)) {
    events.set(m[2], m[1]);
  }
  return { methods, events };
}

export function parseTsProtocol(schemaTs) {
  const rmmStart = schemaTs.indexOf("export interface RpcMethodMap {");
  const rmmEnd = schemaTs.indexOf("export type RpcMethodName", rmmStart);
  if (rmmStart === -1 || rmmEnd === -1) {
    throw new Error("Unable to locate RpcMethodMap in packages/protocol/schema.ts");
  }
  const rmmBody = schemaTs.slice(rmmStart, rmmEnd);
  const methods = new Set();
  for (const m of rmmBody.matchAll(/^\s*"([^"]+)"\s*:\s*\{/gm)) {
    methods.add(m[1]);
  }

  const pemStart = schemaTs.indexOf("export interface PushEventMap {");
  const pemEnd = schemaTs.indexOf("export type PushEventName", pemStart);
  if (pemStart === -1 || pemEnd === -1) {
    throw new Error("Unable to locate PushEventMap in packages/protocol/schema.ts");
  }
  const pemBody = schemaTs.slice(pemStart, pemEnd);
  const events = new Set();
  for (const m of pemBody.matchAll(/^\s*"([^"]+)"\s*:/gm)) {
    events.add(m[1]);
  }
  return { methods, events };
}

// Rule 1: Bidirectional Rust <-> TS protocol parity
export function checkProtocolParity({ registeredMethods, rustProtocol, tsProtocol }) {
  const errors = [];
  const registeredSet = new Set(registeredMethods.keys());
  const rustMethodSet = new Set(rustProtocol.methods.keys());
  const rustEventSet = new Set(rustProtocol.events.keys());

  for (const m of [...registeredSet].sort()) {
    if (!rustMethodSet.has(m)) {
      errors.push(`[Rule 1] RPC "${m}" registered in daemon but missing METHOD_* in crates/rover-protocol/src/methods.rs`);
    }
    if (!tsProtocol.methods.has(m)) {
      errors.push(`[Rule 1] RPC "${m}" registered in daemon but missing from RpcMethodMap in packages/protocol/schema.ts`);
    }
  }
  for (const m of [...rustMethodSet].sort()) {
    if (!tsProtocol.methods.has(m)) {
      errors.push(`[Rule 1] Rust METHOD_* "${m}" missing from TS RpcMethodMap in packages/protocol/schema.ts`);
    }
    if (!registeredSet.has(m) && !COORD_ONLY_METHODS.has(m)) {
      errors.push(`[Rule 1] Rust METHOD_* "${m}" is neither registered in daemon nor in COORD_ONLY_METHODS`);
    }
  }
  for (const m of [...tsProtocol.methods].sort()) {
    if (!rustMethodSet.has(m)) {
      errors.push(`[Rule 1] TS RpcMethodMap "${m}" missing METHOD_* in crates/rover-protocol/src/methods.rs`);
    }
    if (!registeredSet.has(m) && !COORD_ONLY_METHODS.has(m)) {
      errors.push(`[Rule 1] TS RpcMethodMap "${m}" is not registered in daemon (nor coordinator-only)`);
    }
  }
  for (const e of [...tsProtocol.events].sort()) {
    if (!rustEventSet.has(e)) {
      errors.push(`[Rule 1] TS PushEventMap "${e}" missing EVENT_* in crates/rover-protocol/src/methods.rs`);
    }
  }
  for (const e of [...rustEventSet].sort()) {
    if (!tsProtocol.events.has(e)) {
      errors.push(`[Rule 1] Rust EVENT_* "${e}" missing from TS PushEventMap in packages/protocol/schema.ts`);
    }
  }
  return errors;
}

// Rule 2: Event emission whitelist (no freeform string literals in publish/notify)
export function checkEventWhitelist({ rustFiles, rustProtocol }) {
  const errors = [];
  const validConsts = new Set(rustProtocol.events.values());

  for (const { rel, content } of rustFiles) {
    const prod = stripRustComments(stripRustTestSection(content));
    // Match 1st-arg event methods: publish_ephemeral(arg, ...) or .notify(arg, ...)
    const oneArgRe = /\.(?:publish_ephemeral|notify)\s*\(\s*([^,\n)]+)/g;
    for (const m of prod.matchAll(oneArgRe)) {
      const arg = m[1].trim();
      const ln = lineNumberAt(prod, m.index);
      if (arg.startsWith('"')) {
        const lit = arg.slice(1, arg.indexOf('"', 1));
        if (lit.startsWith("notifications/")) continue; // MCP JSON-RPC protocol notification
        errors.push(`[Rule 2] ${rel}:${ln}: raw string event "${lit}" forbidden; use rover_protocol::EVENT_* constant`);
      } else if (/EVENT_[A-Z0-9_]+/.test(arg)) {
        const name = arg.match(/EVENT_[A-Z0-9_]+/)[0];
        if (!validConsts.has(name)) {
          errors.push(`[Rule 2] ${rel}:${ln}: unknown event constant ${name}`);
        }
      }
    }

    // Match 2nd-arg event methods: publish_durable(stream, arg, ...), publish_with_thread(stream, arg, ...)
    const twoArgRe = /\.(?:publish_durable|publish_with_thread|publish_durable_value)\s*\([^,]+,\s*([^,\n)]+)/g;
    for (const m of prod.matchAll(twoArgRe)) {
      const arg = m[1].trim();
      const ln = lineNumberAt(prod, m.index);
      if (arg.startsWith('"')) {
        const lit = arg.slice(1, arg.indexOf('"', 1));
        errors.push(`[Rule 2] ${rel}:${ln}: raw string durable event "${lit}" forbidden; use rover_protocol::EVENT_* constant`);
      } else if (/EVENT_[A-Z0-9_]+/.test(arg)) {
        const name = arg.match(/EVENT_[A-Z0-9_]+/)[0];
        if (!validConsts.has(name)) {
          errors.push(`[Rule 2] ${rel}:${ln}: unknown durable event constant ${name}`);
        }
      }
    }
  }
  return errors;
}

// Rule 3: Exhaustive, mutually-exclusive 3-way classification in crates/rover-net/src/access.rs
export function checkAccessMatrix({ registeredMethods, accessRs }) {
  const errors = [];
  const prod = stripRustComments(stripRustTestSection(accessRs));

  const extractFnStrings = (fnName) => {
    const start = prod.indexOf(`fn ${fnName}(`);
    if (start === -1) {
      errors.push(`[Rule 3] crates/rover-net/src/access.rs missing function ${fnName}`);
      return new Set();
    }
    const nextFn = prod.indexOf("\nfn ", start + 1);
    const nextPubFn = prod.indexOf("\npub fn ", start + 1);
    const candidates = [nextFn, nextPubFn].filter((i) => i !== -1);
    const end = candidates.length ? Math.min(...candidates) : prod.length;
    const block = prod.slice(start, end);
    const set = new Set();
    for (const m of block.matchAll(/"([^"]+)"/g)) {
      if (set.has(m[1])) {
        errors.push(`[Rule 3] Duplicate method "${m[1]}" in ${fnName}`);
      }
      set.add(m[1]);
    }
    return set;
  };

  const readSet = extractFnStrings("is_paired_read_method");
  const controlSet = extractFnStrings("is_paired_control_method");
  const localOnlySet = extractFnStrings("is_local_owner_only_method");
  const allowlistedVec = extractFnStrings("paired_allowlisted_methods");
  const localVec = extractFnStrings("local_owner_only_methods");

  const allClassified = new Set();
  for (const [label, set] of [
    ["is_paired_read_method", readSet],
    ["is_paired_control_method", controlSet],
    ["is_local_owner_only_method", localOnlySet],
  ]) {
    for (const m of set) {
      if (allClassified.has(m)) {
        errors.push(`[Rule 3] Method "${m}" appears in multiple access buckets (conflict in ${label})`);
      }
      allClassified.add(m);
    }
  }

  for (const m of [...registeredMethods.keys()].sort()) {
    if (!allClassified.has(m)) {
      errors.push(`[Rule 3] Registered RPC "${m}" is unclassified in crates/rover-net/src/access.rs (must be paired_read, paired_control, or local_owner_only)`);
    }
  }
  for (const m of [...allClassified].sort()) {
    if (!registeredMethods.has(m)) {
      errors.push(`[Rule 3] Method "${m}" in access.rs is not registered in daemon`);
    }
  }

  const pairedUnion = new Set([...readSet, ...controlSet]);
  for (const m of pairedUnion) {
    if (!allowlistedVec.has(m)) {
      errors.push(`[Rule 3] Method "${m}" missing from paired_allowlisted_methods()`);
    }
  }
  for (const m of allowlistedVec) {
    if (!pairedUnion.has(m)) {
      errors.push(`[Rule 3] Method "${m}" in paired_allowlisted_methods() is neither read nor control`);
    }
  }
  for (const m of localOnlySet) {
    if (!localVec.has(m)) {
      errors.push(`[Rule 3] Method "${m}" missing from local_owner_only_methods()`);
    }
  }
  for (const m of localVec) {
    if (!localOnlySet.has(m)) {
      errors.push(`[Rule 3] Method "${m}" in local_owner_only_methods() missing from is_local_owner_only_method()`);
    }
  }

  return { errors, counts: { read: readSet.size, control: controlSet.size, localOnly: localOnlySet.size } };
}

// Rule 4: Destructive Git / Worktree / Checkpoint handlers MUST enforce checkout concurrency lock
export function checkDestructiveCheckoutGuards({ proverdFiles }) {
  const errors = [];
  let checked = 0;

  for (const { rel, content } of proverdFiles) {
    const prod = stripRustComments(stripRustTestSection(content));
    const matches = [...prod.matchAll(/register_method\(\s*"([^"]+)"/g)];
    for (let i = 0; i < matches.length; i++) {
      const name = matches[i][1];
      if (!DESTRUCTIVE_CHECKOUT_PATTERNS.some((re) => re.test(name))) continue;
      checked++;
      const start = matches[i].index;
      const end = i + 1 < matches.length ? matches[i + 1].index : prod.length;
      const body = prod.slice(start, end);
      if (!body.includes("assert_checkout_idle_for_worktree(")) {
        const ln = lineNumberAt(prod, start);
        errors.push(`[Rule 4] ${rel}:${ln}: destructive handler "${name}" must invoke assert_checkout_idle_for_worktree(...)`);
      }
    }
  }

  if (checked < 5) {
    errors.push(`[Rule 4] Expected at least 5 destructive checkout handlers to be verified, found ${checked}`);
  }
  return { errors, checked };
}

// Rule 5: Zero bare `.unwrap()` calls in Rust production code (`crates/*/src/` & `apps/proverd/src/`)
export function checkZeroProdUnwraps({ rustFiles }) {
  const errors = [];
  for (const { rel, content } of rustFiles) {
    if (rel.includes("/tests/") || rel.endsWith("_tests.rs") || rel.endsWith("_test.rs")) continue;
    const prod = stripRustComments(stripRustTestSection(content));
    const lines = prod.split("\n");
    for (let i = 0; i < lines.length; i++) {
      if (lines[i].includes(".unwrap()")) {
        errors.push(`[Rule 5] ${rel}:${i + 1}: bare .unwrap() forbidden in production code -> ${lines[i].trim()}`);
      }
    }
  }
  return errors;
}

export function runAllInvariants(rootDir = process.cwd()) {
  const proverdRs = walkRsFiles(rootDir, join(rootDir, "apps/proverd/src"));
  const crateDirs = readdirSync(join(rootDir, "crates"))
    .sort()
    .map((d) => join(rootDir, "crates", d, "src"));
  const crateRs = crateDirs.flatMap((d) => walkRsFiles(rootDir, d));
  const rustFiles = [...proverdRs, ...crateRs].map(({ full, rel }) => ({
    rel,
    content: readFileSync(full, "utf8"),
  }));
  const proverdFiles = rustFiles.filter((f) => f.rel.startsWith("apps/proverd/src/"));
  const registrationFiles = rustFiles.filter(
    (f) => f.rel.startsWith("apps/proverd/src/") || f.rel.startsWith("crates/rover-net/src/"),
  );

  const registeredMethods = extractRegisteredMethods(registrationFiles);
  const rustProtocol = parseRustProtocol(
    readFileSync(join(rootDir, "crates/rover-protocol/src/methods.rs"), "utf8"),
  );
  const tsProtocol = parseTsProtocol(
    readFileSync(join(rootDir, "packages/protocol/schema.ts"), "utf8"),
  );
  const accessRs = readFileSync(join(rootDir, "crates/rover-net/src/access.rs"), "utf8");

  const r1 = checkProtocolParity({ registeredMethods, rustProtocol, tsProtocol });
  const r2 = checkEventWhitelist({ rustFiles, rustProtocol });
  const r3 = checkAccessMatrix({ registeredMethods, accessRs });
  const r4 = checkDestructiveCheckoutGuards({ proverdFiles });
  const r5 = checkZeroProdUnwraps({ rustFiles });

  const errors = [...r1, ...r2, ...r3.errors, ...r4.errors, ...r5];
  return {
    ok: errors.length === 0,
    errors,
    stats: {
      registeredMethods: registeredMethods.size,
      rustMethods: rustProtocol.methods.size,
      tsMethods: tsProtocol.methods.size,
      events: rustProtocol.events.size,
      access: r3.counts,
      destructiveGuardsChecked: r4.checked,
      rustProdFilesScanned: rustFiles.length,
    },
  };
}

if (import.meta.url === pathToFileURL(process.argv[1]).href) {
  const res = runAllInvariants(process.cwd());
  if (!res.ok) {
    console.error(`Architectural invariants FAILED (${res.errors.length} violation(s)):`);
    for (const err of res.errors) {
      console.error(`  - ${err}`);
    }
    process.exit(1);
  }
  const s = res.stats;
  console.log(
    `Architectural invariants PASSED: ${s.registeredMethods} RPCs (${s.access.read} read / ${s.access.control} control / ${s.access.localOnly} local-only), ${s.events} events, ${s.destructiveGuardsChecked} checkout locks, 0 prod .unwrap() across ${s.rustProdFilesScanned} Rust files`,
  );
}
