// Vite compiles this fixture in place of apps/web/src/main.tsx for the isolated
// stress test. Neither the injector nor its data are part of production bundles.
import { useState } from "react";
import { PromptInput } from "./components/canvas/PromptInput";
import { emptyMessage } from "./components/canvas/PromptExtras";
import { createRoot } from "react-dom/client";
import { flushSync } from "react-dom";
import { EventTimeline } from "./components/canvas/EventTimeline";
import { installWorkbenchKeys } from "./shortcuts/workbench";
import { useWorkbenchStore as store } from "./store/useWorkbenchStore";
import { useStreamingStore as stream } from "./store/useStreamingStore";
import { AppearanceRoot } from "./theme/AppearanceRoot";
import "./styles/index.css";

const tick = () => new Promise((done) => requestAnimationFrame(done));
async function paint(times = 2) {
  while (times-- > 0) await tick();
}
const check = (v, s) => {
  if (!v) throw new Error(s);
};
const thread = {
  id: "sample",
  provider: "codex",
  worktreeId: "sandbox",
  turnCount: 250,
  status: "idle",
};
const events = [];
function push(turn, kind, payload) {
  const eventId = events.length + 1;
  events.push({
    id: "e" + eventId,
    eventId,
    turn,
    threadId: thread.id,
    kind,
    payload,
    timestamp: new Date(1700000000000 + eventId * 100).toISOString(),
  });
}
for (let i = 1; i <= 250; i++) {
  push(i, "user_message", { text: "Task " + i + " — check the change" });
  push(i, "reasoning", { phase: "agentMessage", content: "Reading the file" });
  const permission = {
    id: "p" + i,
    threadId: thread.id,
    worktreeId: "sandbox",
    nodeId: "local",
    title: "Allow read " + i,
    actionKind: "read",
    source: "native",
    status: "pending",
    createdAt: "2023-11-14T22:13:20Z",
  };
  push(i, "permission_requested", { permission });
  push(i, "permission_resolved", {
    permission: { ...permission, status: "resolved", decision: "allow_once" },
  });
  for (let j = 1; j <= 17; j++) {
    const tool = {
      callId: "read-" + i + "-" + j,
      source: "native",
      toolName: "Read",
    };
    const filePath = "src/entry-" + i + "-" + j + ".ts";
    push(i, "tool_call", { ...tool, summary: "Read " + filePath, filePath });
    push(i, "tool_result", {
      ...tool,
      ok: true,
      output: "contents of " + filePath,
    });
  }
  push(i, "reasoning", {
    phase: "agentMessage",
    content: "Comparing changes.",
  });
  push(i, "assistant_message", {
    text:
      "**Report " +
      i +
      "**\n\n" +
      "多行消息 example ".repeat((i % 9) + 1) +
      "\n\n- Preserved the original\n- Verified the new value",
  });
}
function setEvents() {
  store.setState({ threadEvents: { [thread.id]: events.slice() } });
}
const longTasks = [];
const observer = new PerformanceObserver((list) =>
  longTasks.push(...list.getEntries().map((e) => e.duration)),
);
observer.observe({ type: "longtask" });
let root;
let removeKeys;
const view = () => document.querySelector('[data-timeline-for="sample"]');
const gap = () => view().scrollHeight - view().clientHeight - view().scrollTop;
const row = (turn) =>
  view().querySelector('[data-turn-key="turn-' + turn + '"]');
const visible = (el) =>
  el &&
  el.getBoundingClientRect().bottom > view().getBoundingClientRect().top &&
  el.getBoundingClientRect().top < view().getBoundingClientRect().bottom;
const sample = (values) => {
  values.sort((a, b) => a - b);
  const p = (f) => +(values[Math.ceil(values.length * f) - 1] ?? 0).toFixed(1);
  return { n: values.length, p50: p(0.5), p95: p(0.95), peak: p(1) };
};

function ComposerProbe() {
  const [draft, setDraft] = useState(emptyMessage);
  return (
    <div className="prompt-box">
      <PromptInput
        provider={thread.provider}
        worktree={thread.worktreeId}
        value={draft}
        onChange={setDraft}
        threadId={thread.id}
        disabled={false}
        plan={false}
        toggle={() => {}}
        submit={() => {}}
        prediction=""
      >
        {null}
      </PromptInput>
    </div>
  );
}
window.inputSamples = [];
document.addEventListener(
  "beforeinput",
  async () => {
    const start = performance.now();
    stream.getState().appendDelta(thread.id, "answer", " . ");
    await paint();
    window.inputSamples.push(performance.now() - start);
  },
  true,
);
function mount() {
  removeKeys = installWorkbenchKeys();
  root = createRoot(document.getElementById("root"));
  flushSync(() =>
    root.render(
      <AppearanceRoot>
        <div style={{ height: 560, display: "flex", flexDirection: "column" }}>
          <EventTimeline thread={thread} />
        </div>
        <ComposerProbe />
      </AppearanceRoot>,
    ),
  );
}
window.start = async () => {
  check(events.length === 10000, "wrong fixture count");
  // Ctrl+F is scoped by the app shell. Exercise its real routing instead of
  // bypassing the shortcut in this component-only build.
  store.setState({
    activeThreadId: thread.id,
    activeWorktreeId: thread.worktreeId,
    threads: [thread],
  });
  const t = performance.now();
  setEvents();
  mount();
  await paint(3);
  check(
    view().dataset.virtualized === "true" &&
      view().dataset.totalTurns === "250",
    "turn virtualization not active",
  );
  check(
    visible(row(250)?.querySelector("strong")) && gap() <= 2,
    "did not open at last reply",
  );
  const stats = {
    initialMs: Math.round(performance.now() - t),
    events: events.length,
    turns: 250,
  };
  push(251, "user_message", { text: "Follow up" });
  flushSync(setEvents);
  let maxGap = 0;
  const tailLatencies = [];
  for (let i = 0; i < 22; i++) {
    const start = performance.now();
    stream
      .getState()
      .appendDelta(thread.id, "answer", "**piece-" + i + "**\n\n");
    stream.getState().appendDelta(thread.id, "call-1", "internal-tool-chunk");
    await paint();
    const tail = view().querySelector(".streaming-reply .chat-reply");
    check(
      tail?.textContent.includes("piece-" + i),
      "streamed reply dropped or late",
    );
    tailLatencies.push(performance.now() - start);
    maxGap = Math.max(maxGap, gap());
  }
  check(
    !view().textContent.includes("internal-tool-chunk") && maxGap <= 2,
    "tail gap or hidden tool leak " + maxGap,
  );
  return { ...stats, maxGap, deltaToPaintMs: sample(tailLatencies) };
};

window.readHistory = async (seconds) => {
  view().dispatchEvent(
    new KeyboardEvent("keydown", { bubbles: true, key: "Home" }),
  );
  view().scrollTop = 0;
  await paint(6);
  check(
    visible(row(1)),
    "top unreachable " +
      [
        view().scrollTop,
        !!row(1),
        row(1)?.getBoundingClientRect().top,
        view().dataset.renderedTurns,
      ],
  );
  const button = row(1).querySelector(".process-summary");
  button.click();
  await paint(3);
  const tool = row(1).querySelectorAll(".chat-call")[4];
  tool.querySelector("[aria-expanded]").click();
  await paint();
  const output = tool.querySelector("pre");
  check(
    output?.textContent === "contents of src/entry-1-5.ts",
    "incorrect tool association",
  );
  output.scrollIntoView({ block: "center" });
  await paint(4);
  const selection = window.getSelection();
  selection.selectAllChildren(output);
  const expected = selection.toString();
  check(expected === output.textContent, "cannot select tool output");
  await paint();
  // Move beyond overscan. The held selection must survive even if only the
  // intervening turns have been recycled by the virtual list.
  view().scrollTop += view().clientHeight * 10;
  await paint(6);
  check(
    selection.toString() === expected,
    "selected text lost on virtual scroll",
  );
  output.scrollIntoView({ block: "center" });
  await paint(6);
  const before = output.getBoundingClientRect().top;
  const t = performance.now(),
    latencies = [];
  let peakMounted = 0,
    drift = 0,
    i = 0;
  do {
    const start = performance.now();
    stream
      .getState()
      .appendDelta(thread.id, "answer", "**unit-" + i + "**\n\n");
    if (i % 12 === 0) {
      push(251, "reasoning", {
        phase: "agentMessage",
        content: "Progress " + i,
      });
      setEvents();
    }
    await paint();
    latencies.push(performance.now() - start);
    check(selection.toString() === expected, "selected text lost on append");
    check(visible(output), "reader was pulled to the bottom");
    drift = Math.max(
      drift,
      Math.abs(output.getBoundingClientRect().top - before),
    );
    peakMounted = Math.max(peakMounted, Number(view().dataset.renderedTurns));
    i++;
    await new Promise((done) =>
      setTimeout(done, Math.max(0, 50 - (performance.now() - start))),
    );
  } while (performance.now() - t < seconds * 1000);
  check(drift <= 2, "history drifted " + drift);
  check(peakMounted < 45, "excessive mounting " + peakMounted);
  const ordered = [...view().querySelectorAll(".streaming-reply strong")];
  check(
    ordered.length === i + 22 &&
      ordered.slice(22).every((e, j) => e.textContent === "unit-" + j),
    "stream order, duplication or Markdown loss " + ordered.length + "/" + i,
  );
  selection.removeAllRanges();
  await paint();
  return {
    inputToPaintMs: sample(window.inputSamples),
    ms: Math.round(performance.now() - t),
    peakMounted,
    drift,
    historyDeltaToPaintMs: sample(latencies),
    longTaskMs: sample(longTasks),
  };
};
window.finish = async () => {
  const mounted = Number(view().dataset.renderedTurns);
  check(mounted < 45, "search retained stale jump targets " + mounted);
  root.unmount();
  root = undefined;
  removeKeys();
  removeKeys = undefined;
  stream.getState().clearAll();
  observer.disconnect();
  await paint();
  check(!view(), "timeline still mounted");
  return { mounted };
};

// Revisit the same large transcript in the same JS realm. Closing the whole
// page between visits would hide retained views, effects and editor state.
window.revisit = async () => {
  mount();
  await paint(3);
  check(view()?.dataset.totalTurns === "251", "missing history on remount");
  await window.finish();
};
