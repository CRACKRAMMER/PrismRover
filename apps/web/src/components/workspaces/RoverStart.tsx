import { type Ref, useEffect, useImperativeHandle, useRef, useState } from "react";
import { ArrowUp, LoaderCircle } from "lucide-react";
import {
  useT,
  useWorkbenchStore as workbench,
} from "@/store/useWorkbenchStore";
import { useV2Store } from "@/store/useV2Store";
import { agentAvailable } from "@/store/agentAvailability";
import { threadDrafts, persistComposer } from "@/store/threadDrafts";
import {DraftUnavailable,OtherWindowDrafts,useChatWindow} from "../canvas/ChatDraftWindow";
import { stageSubmission, settleSubmission, useOtherPrompts } from "@/store/promptStash";
import { parseBtwCommand, useBtwQuickAsk } from "@/store/btwQuickAsk";
import { receiverOf } from "@/store/sideChat.logic";
import { submissionFor } from "@/store/submission.logic";
import { LocalDrafts } from "@/store/persistent";
import { isDraftTarget, type DraftTarget } from "@/store/draftTarget.logic";
import type { Draft } from "@/store/promptStash.logic";
import { useKeys } from "../modals/Shortcuts";
import { usageCommand } from "../canvas/usageCommand.logic";
import { isInterviewCommand } from "../canvas/promptInput.logic";
import { PromptInput } from "../canvas/PromptInput";
import { Action } from "../ui/Controls";
import { ModelPicker, type Selection } from "../ui/ModelPicker";
import { QuotaMeter } from "../ui/QuotaMeter";
import { PromptMode } from "../ui/PromptMode";
import { profileAvailable } from "../ui/modelCatalog.logic";

const tree = "wt_rover_main";
const savedTarget = new LocalDrafts<DraftTarget>(
  "roverTarget",
  isDraftTarget,
);

// No session exists yet. Keep the same local draft key and submission
// receipt as the ordinary composer so an interrupted first send is recoverable.
type StartProps={
  startSide: Ref<(question: string)=>Promise<boolean | undefined>>;
  sending:boolean;
  setSending:(busy:boolean)=>void;
};
export function RoverStart(props:StartProps){
  const host=workbench(s=>s.activeNodeId);
  const scope=JSON.stringify([host,"rover_main"]);
  const draft=useChatWindow(scope);
  if(draft.failed)return <DraftUnavailable/>;
  if(draft.ready===undefined)return null;
  return <ScopedStart key={scope+draft.ready} {...props} changedDraft={draft.changed}/>;
}

function ScopedStart({
  sending,
  setSending,
  startSide,
  changedDraft,
}:StartProps & {changedDraft:()=>void}) {
  const host = workbench((s) => s.activeNodeId);
  const profiles = workbench((s) => s.apiProfiles);
  const instances = workbench((s) => s.providerInstances);
  const agents = workbench((s) => s.agents).filter(
    (a) => a.roleAccess !== "full" && agentAvailable(a, tree),
  );
  const zh = workbench((s) => s.locale === "zh");
  const t = useT(),
    keys = useKeys();
  const key = JSON.stringify([host, "rover_main"]);
  const otherDrafts=useOtherPrompts(key);
  const [draft, setDraft] = useState<Draft>(
    () =>
      threadDrafts.get(key) ?? { text: "", attachments: [], mode: "execute" },
  );
  const [target, setTarget] = useState(() =>
    isDraftTarget(draft.draftTarget) ? draft.draftTarget : savedTarget.get(key)
  );
  const agent = target
    ? agents.find((a) => a.id === target.provider)
    : (agents.find((a) => a.id === "codex") ??
      agents.find((a) => a.id === "claude_code") ??
      agents.find((a) => a.id === "api") ??
      agents[0]);
  const provider = target?.provider ?? agent?.id ?? "api";
  const profile = profiles.find((p) => profileAvailable(p.id, instances));
  const selection: Selection =
    target?.selection ??
    (provider === "api"
      ? { profileId: profile?.id, model: profile?.model }
      : { model: agent?.defaultModel });
  const unavailable =
    !agent ||
    (provider === "api" &&
      !profiles.some(
        (p) =>
          p.id === selection.profileId && profileAvailable(p.id, instances),
      )) ||
    (!!selection.instanceId &&
      !instances.some((i) => i.id === selection.instanceId && i.enabled));
  const live = useRef(false),
    busy = useRef(false);
  useEffect(() => {
    live.current = true;
    return () => {
      live.current = false;
    };
  }, []);
  function update(change: Partial<Draft>) {
    const draftTarget = target ?? (agent ? {provider,selection} : undefined);
    const next = { ...draft, ...change, draftTarget, submission: undefined };
    setDraft(next);
    persistComposer(key, next);
    if (!target && draftTarget) setTarget(draftTarget);
  }
  function openUsage(selected?: string) {
    const action = usageCommand(draft, keys.workbench, selected);
    if (!action) return false;
    if (action === "consume" && draft.mode === "execute") update({ text: "", doc: undefined });
    workbench.getState().openSettings("usage");
    return true;
  }
  function openSide() {
    useBtwQuickAsk.getState().openDraft("rover_main");
  }
  useImperativeHandle(startSide, () => submit);
  async function submit(question?: string) {
    const start = workbench.getState();
    const popup = question !== undefined;
    if (!popup && openUsage()) return;
    const side = popup ? { question } : parseBtwCommand(draft.text, keys.workbench);
    if (!popup && side && draft.attachments.length) {
      start.showToast(zh ? "侧聊仅支持纯文本，引用已保留。" : "Use plain text for a side chat. Your references are kept.", "info");
      return;
    }
    if (side && !side.question) {
      if (!popup) update({ text:"", doc:undefined });
      openSide();
      return;
    }
    if (unavailable && side) {
      start.showToast(zh ? "请先选择可用的助手。" : "Choose an available assistant first.", "info");
      return;
    }
    const sideRequest = useBtwQuickAsk.getState().request;
    if (
      (!popup && !draft.text.trim()) ||
      !host ||
      unavailable ||
      sending ||
      busy.current ||
      start.access !== "control" ||
      !start.roverOpen ||
      start.activeNodeId !== host
    )
      return;
    const here = () => {
      const s = workbench.getState();
      return (
        live.current &&
        s.transport === start.transport &&
        s.roverOpen &&
        s.activeNodeId === host &&
        s.access === "control"
      );
    };
    busy.current = true;
    const releaseDraft=threadDrafts.retain(key);
    setSending(true);
    try {
      const runtime = {
        provider,
        model: selection.model ?? "",
        profileId: selection.profileId ?? "",
        instanceId: selection.instanceId ?? "",
        reasoningEffort: selection.reasoningEffort ?? "",
      };
      const opened = await useV2Store
        .getState()
        .ensureRoverThread({ ...runtime });
      if (!here() || !opened) return;
      const current = workbench
        .getState()
        .threads.find((t) => t.id === opened.id);
      if (!current) return;
      workbench.setState({ activeThreadId: current.id });
      const receiver = receiverOf(current);
      if (
        current.status !== "idle" ||
        current.turnCount !== 0 ||
        receiver.policy !== "auto" ||
        receiver.worktreeId !== tree ||
        receiver.roleId !== "rover" ||
        Object.entries(runtime).some(
          ([k, v]) => receiver[k as keyof typeof runtime] !== v,
        )
      ) {
        start.showToast(
          zh
            ? "会话已在别处启动，请核对助手后再发送。"
            : "Rover opened elsewhere. Check the assistant before sending.",
          "info",
        );
        return;
      }
      if (side) {
        const quick = useBtwQuickAsk.getState();
        if (sideRequest !== quick.request || (popup && !quick.open)) return;
        const accepted = await quick.ask(current.id, side.question, "");
        if (accepted && !popup) persistComposer(key, {text:"",attachments:[],mode:"execute"});
        return accepted;
      }
      const grill = draft.grillMe || isInterviewCommand(draft.text, keys);
      const submission = submissionFor(JSON.stringify(receiver), undefined, start.receiptScope);
      const staged = { ...draft, submission };
      const ticket = stageSubmission(key, staged);
      if (!ticket) persistComposer(key, staged);
      let accepted = false;
      try {
        accepted = await start.sendPrompt(
          draft.text,
          grill ? "plan" : draft.mode,
          draft.attachments,
          grill,
          submission,
        );
      } finally {
        if (ticket) settleSubmission(key, ticket, accepted, true);
        else if (
          accepted &&
          threadDrafts.get(key)?.submission?.id === submission.id
        )
          persistComposer(key, { text: "", attachments: [], mode: "execute" });
      }
    } finally {
      releaseDraft();
      busy.current = false;
      setSending(false);
    }
  }
  return (
    <div className="prompt-box starter">
      {otherDrafts.length>0 && <details>
        <summary className="wb-note">{zh?"其他窗口的草稿":"Other window drafts"} ({otherDrafts.length})</summary>
        <OtherWindowDrafts scope={key} items={otherDrafts} disabled={sending}
          allowed={()=>live.current&&!busy.current} changed={changedDraft}/>
      </details>}
      <PromptMode
        plan={draft.mode === "plan"}
        disabled={sending}
        onChange={(p) => update({ mode: p ? "plan" : "execute" })}
      />
      <PromptInput
        provider={provider}
        worktree={tree}
        startSideChat={openSide}
        draftSelection={selection}
        value={draft}
        openUsage={openUsage}
        plan={draft.mode === "plan"}
        onChange={update}
        toggle={() =>
          update({ mode: draft.mode === "plan" ? "execute" : "plan" })
        }
        submit={() => void submit()}
        disabled={sending}
      >
        <div className="compose-tools">
          {unavailable ? (
            <Action
              onClick={() =>
                workbench.getState().setModal("settingsOpen", true)
              }
            >
              {zh ? "配置可用助手" : "Configure an assistant"}
            </Action>
          ) : <span className="hub-policy">{zh?"自动":"Auto"}</span>}
        </div>
        <div className="compose-model">
          <QuotaMeter provider={provider} selection={selection} />
          <ModelPicker
            worktreeId={tree}
            provider={provider}
            value={selection}
            disabled={sending}
            apply={async (p, choice) => {
              const next = { provider: p, selection: choice };
              if (!live.current || busy.current) return false;
              const updated = { ...draft, draftTarget: next, submission: undefined };
              setTarget(next);
              setDraft(updated);
              persistComposer(key, updated);
              // Preference for future blanks only. An existing prompt keeps
              // the exact destination from the same window's atomic write.
              savedTarget.set(key, next);
              return true;
            }}
          />
        </div>
        <div className="compose-send">
          <Action
            className="wb-send"
            aria-label={t("composer.send")}
            disabled={unavailable || sending || !draft.text.trim()}
            onClick={() => void submit()}
          >
            {sending ? (
              <LoaderCircle className="motion-safe:animate-spin" size={18} />
            ) : (
              <ArrowUp size={20} />
            )}
          </Action>
        </div>
      </PromptInput>
    </div>
  );
}
