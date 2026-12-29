import { useCallback, useEffect, useRef, useState } from "react";
import {
  ArrowLeft,
  ArrowRight,
  ArrowUpRight,
  Bot,
  Square,
  Paperclip,
  LockKeyhole,
  Bug,
  Crosshair,
  ExternalLink,
  Eye,
  EyeOff,
  Globe,
  Loader2,
  PanelRightOpen,
  RefreshCw,
  Send,
  SquareArrowOutUpRight,
  X,
} from "lucide-react";
import type {
  AutomationSnapshot,
  DesignPickResult,
  RpcParams,
} from "@prism-rover/protocol";
import { Action, Field } from "../ui/Controls";
import { BrowserInput,canMeasureBrowser,previewScale } from "./browserInput.logic";
import { BrowserFind } from "./BrowserFind";
import {useKeyActions} from "@/shortcuts/actions";
import { platform } from "@/platform";
import { ownsActiveHost, useWorkbenchStore as useStore } from "@/store/useWorkbenchStore";
import { useDocuments, type DocumentTab } from "@/store/documents";
import { address } from "./formats";
import {
  buildBrowserKeyCombo,
  computeBrowserDpr,
  computeBrowserViewport,
  mapMouseButton,
  normalizeBrowserCursor,
  shouldResizeBrowserViewport,
  type ViewportSize,
} from "./browserViewport.logic";

type RunReq = RpcParams<"automation.run">;

import { inWorkspace,isLoopbackUrl,portAddress } from "../inspector/ports.logic";

import { allowLocalPreview, knownOfflineEngine } from "./browserPreview.logic";

export function Browser({ tab }: { tab: DocumentTab }) {
  const zh = useStore((s) => s.locale === "zh");
  const transport = useStore((s) => s.transport);
  const canControl = useStore(
    (s) => s.canManageAgents || s.access === "control",
  );
  const activeThreadId = useStore((s) => s.activeThreadId);
  const forwards = useStore((s) => s.portForwards);
  const worktree = useStore((s) => s.activeWorktreeId);
  const openInspector = useStore((s) => s.toggleInspectorTab);
  const showToast = useStore((s) => s.showToast);

  const owner = useStore(ownsActiveHost);
  const ports = forwards.filter(p=>inWorkspace(p,worktree,owner));
  const t = (a: string, b: string) => (zh ? a : b);

  const [history, setHistory] = useState<string[]>([]);
  const [index, pick] = useState(-1);
  const [epoch, reload] = useState(0);
  const [input, setInput] = useState(tab.url || "");
  const [error, setError] = useState("");
  const [loading, setLoading] = useState(false);

  // Unified real Chromium engine state
  const [engineLive, setEngineLive] = useState(false);
  const [engineFallbackReason, setEngineFallbackReason] = useState("");
  const [snap, setSnap] = useState<AutomationSnapshot>({});
  const [sharing,setSharing]=useState<"private"|"read"|"control"|"other">("private");
  const [tools,showTools]=useState<"permission"|"stop"|"snapshot">();
  const [preview,setPreview]=useState<AutomationSnapshot>();
  const [transfer,setTransfer]=useState(false);
  const [findRequest,setFindRequest]=useState(0);
  const [zoom,setZoom]=useState(100);
  const [ready,setReady]=useState(false);
  const [retry,setRetry]=useState(0);
  const session=useRef("");
  const view=useRef("");
  const recipient=useRef(activeThreadId);
  recipient.current=activeThreadId;
  const applyShare=(status:AutomationSnapshot)=>setSharing(
     !status.authorized?"private":!status.sharedWithCurrent?"other":status.allowAgentControl?"control":"read"
  );
  const [paused, setPaused] = useState(false);
  const [designPickMode, setDesignPickMode] = useState(false);
  const [lastPick, setLastPick] = useState<DesignPickResult | null>(null);
  const [pickNote, setPickNote] = useState("");
  const [busyAction, setBusyAction] = useState(false);
  const [showAgentCursor, setShowAgentCursor] = useState(false);

  const requested = history[index];
  const url = engineLive ? snap.url||requested||tab.url : requested;
  const field = useRef<HTMLInputElement>(null);
  const viewportRef = useRef<HTMLDivElement>(null);
  const canvasBox = useRef<HTMLDivElement>(null);
  const imgRef = useRef<HTMLImageElement>(null);
  const imeInputRef = useRef<HTMLTextAreaElement>(null);
  const lastViewportRef = useRef<ViewportSize | null>(null);
  const lastDprRef = useRef<number>(1);
  const resizeTimerRef = useRef<number | null>(null);
  const engineActiveRef = useRef(false);
  const lastRevRef = useRef<number | undefined>(undefined);
  const wheelTimerRef = useRef<number | null>(null);
  const pendingDeltaX = useRef(0);
  const pendingDeltaY = useRef(0);
  const wheelPosRef = useRef<{ rx: number; ry: number }>({ rx: 0.5, ry: 0.5 });
  const navSeqRef = useRef(0);
  const isComposingRef = useRef(false);
  const pointerDownRef = useRef(false);
  const lastMoveSentRef = useRef(0);
  const [fastInput] = useState(()=>new BrowserInput());
  const canNavigate=ready && canControl && !transfer && !paused && !loading && !busyAction;
  const allowInput=canNavigate && engineLive;
  const lease = useRef(false);
  lease.current=allowInput;
  const cancelInput=useCallback(()=>{
    fastInput.cancel();
    if(wheelTimerRef.current)clearTimeout(wheelTimerRef.current);
    wheelTimerRef.current=null;
    pendingDeltaX.current=pendingDeltaY.current=0;
    pointerDownRef.current=false;
    isComposingRef.current=false;
    if(imeInputRef.current)imeInputRef.current.value="";
  },[fastInput]);
  const invalidatePage=useCallback(()=>{
    cancelInput();
    ++navSeqRef.current;
    setFindRequest(0);
    setLastPick(null);
    setDesignPickMode(false);
    setPreview(undefined);
    showTools(undefined);
    setShowAgentCursor(false);
  },[cancelInput]);
  const currentView=()=> {
    const id=view.current, sid=session.current, page=navSeqRef.current;
    return ()=>id===view.current&&sid===session.current&&page===navSeqRef.current&&engineActiveRef.current;
  };
  const inputRef = useRef(input);
  inputRef.current = input;
  const busyActionRef = useRef(busyAction);
  busyActionRef.current = busyAction;

  const callEngine=useCallback((req:RunReq,timeoutMs=25000)=>{
      const method=req.op;
      return transport.call("automation.run",{
        worktreeId:worktree||undefined,
        ...req,
        ...(method==="status"?{threadId:recipient.current||undefined}:{}),
        sessionId:method==="start"||method==="status"?undefined:session.current||undefined,
        viewId:view.current,
      },{timeoutMs});
  },[transport,worktree]);

  const enqueueFastInput = useCallback(
    (req: RunReq) => {
      if(!lease.current||!engineActiveRef.current||!session.current)return;
      const id=view.current, sid=session.current, nav=navSeqRef.current;
      fastInput.enqueue(req,(next)=>{
        if(!engineActiveRef.current||id!==view.current||sid!==session.current||nav!==navSeqRef.current)throw Error("stale browser");
        return callEngine(next,5000);
      },()=> {
        cancelInput();
        showToast(zh?"输入已中断，请检查页面后再继续。":"Input interrupted. Check the page before continuing.","error");
      });
    },
    [callEngine,cancelInput,fastInput,showToast,zh],
  );

  const measureViewport = useCallback((): ViewportSize => {
    const el = viewportRef.current ?? canvasBox.current;
    return computeBrowserViewport(el?.getBoundingClientRect(),zoom/100);
  }, [zoom]);

  const measureDpr = useCallback(
    (): number => computeBrowserDpr((window.devicePixelRatio||1)*zoom/100), [zoom]
  );

  const openInEngine = useCallback(
    async (targetUrl: string) => {
      invalidatePage();
      const seq=navSeqRef.current;
      const wasLive=engineActiveRef.current;
      if (!canControl) {
        setEngineLive(false);
        setEngineFallbackReason("view-only");
        return;
      }
      setLoading(true);
      setError("");
      setEngineFallbackReason("");
      const mode: "dev" | "standalone" = isLoopbackUrl(targetUrl)
        ? "dev"
        : "standalone";
      const vp = measureViewport();
      const dpr = measureDpr();
      lastViewportRef.current = vp;
      lastDprRef.current = dpr;
      try {
        const res = engineActiveRef.current
          ? await callEngine({ op: "navigate", url: targetUrl })
          : await callEngine({
              op: "start",
              kind: "browser",
              mode,
              url: targetUrl,
              profile: "ephemeral",
              threadId: activeThreadId || undefined,
              width: vp.width,
              height: vp.height,
              deviceScaleFactor: dpr,
            });
        if (seq !== navSeqRef.current) return;
        if(res.sessionId)session.current=res.sessionId;
        setSharing("private");
        engineActiveRef.current = true;
        setEngineLive(true);
        setPaused(false);
        const reportedVp = (res as AutomationSnapshot & { viewport?: ViewportSize }).viewport;
        if (reportedVp && reportedVp.width > 0 && reportedVp.height > 0) {
          lastViewportRef.current = reportedVp;
        }
        setSnap(res);
        if (res.url) {
          setInput(res.url);
          try {
            useDocuments
              .getState()
              .patch(tab.id, { path: new URL(res.url).host, url: res.url, browserSessionId:session.current });
          } catch {
            /* ignore */
          }
        }
        // Start crisp live CDP screencast stream for smooth interaction.
        try {
          const streamRes = await callEngine(
            { op: "stream_start", quality: 90 },
            8000,
          );
          if (seq === navSeqRef.current) {
            setSnap((prev) => ({
              ...prev,
              streaming: !!streamRes.streaming,
              tabs: streamRes.tabs ?? prev.tabs,
              activeTabId: streamRes.activeTabId ?? prev.activeTabId,
            }));
          }
        } catch {
          /* single-frame inspect still works */
        }
      } catch (err) {
        if (seq !== navSeqRef.current) return;
        const msg = err instanceof Error ? err.message : String(err);
        setSharing("private");
        if(wasLive){
          setError(msg);
          return;
        }
        engineActiveRef.current = false;
        setEngineLive(false);
        if (knownOfflineEngine(msg)) {
          setEngineFallbackReason(msg);
        } else {
          setEngineFallbackReason("blocked");
          setError(msg);
        }
      } finally {
        if (seq === navSeqRef.current) setLoading(false);
      }
    },
    [activeThreadId, callEngine, canControl, measureDpr, measureViewport, tab.id,invalidatePage],
  );

  function beginNavigation(target: string) {
    // Clear the old fallback in the same commit as the history change.
    // Otherwise React mounts a new iframe before checking with the host.
    setEngineFallbackReason("");
    setLoading(true);
    setError("");
    setInput(target);
  }

  function go(raw: string) {
    try {
      const next = address(raw);
      if (next !== url) {
        setHistory((prev) => [...prev.slice(0, index + 1), next].slice(-64));
        pick(Math.min(index + 1, 63));
      }
      reload((n) => n + 1);
      beginNavigation(next);
    } catch {
      setError(
        t(
          "请输入 HTTPS 网址或本机 HTTP 地址。",
          "Enter an HTTPS or local HTTP address.",
        ),
      );
    }
  }

  // A restored tab observes the live page. Only explicit navigation
  // may load an address (a form submission must survive tab switches).
  const transferring=useRef(false);
  useEffect(()=>{
    const id=crypto.randomUUID();
    view.current=id;
    let live=true;
    invalidatePage();
    setReady(false);
    setLoading(false);
    setPaused(false);
    setTransfer(false);
    setError("");
    setSharing("private");
    setSnap({});
    engineActiveRef.current=false;
    setEngineLive(false);
    session.current="";
    let disconnected=false;
    async function connect(){
      if(!canControl){setReady(true);return;}
      try {
        const st=await callEngine({op:"status"},5000);
        if(!live||disconnected)return;
        if(!st.active) { field.current?.focus(); return; }
        if(st.kind!=="browser")throw Error(t("请先结束当前电脑操作","Stop Computer Use to start a browser."));
        if(!st.sessionId)throw Error(t("请更新主机引擎","Update the host engine to reconnect."));
        if(!st.workspaceMatches&&!transferring.current){
          setTransfer(true);
          return;
        }
        session.current=st.sessionId;
        await callEngine({op:"attach_view",transfer:transferring.current});
        transferring.current=false;
        if(!live||disconnected)return;
        setPaused(!!st.paused);
        applyShare(st);
        engineActiveRef.current=true;
        setEngineLive(true);
        if(st.paused){setInput("");return;}
        const info=await callEngine({op:"inspect"},10000);
        if(!live||disconnected)return;
        if(info.viewport)lastViewportRef.current=info.viewport;
        if(info.deviceScaleFactor)lastDprRef.current=info.deviceScaleFactor;
        lastRevRef.current=st.revision??0;
        setSnap(info);
        if(info.url) {
          setInput(info.url);
          useDocuments.getState().patch(tab.id,{url:info.url,path:new URL(info.url).host,browserSessionId:st.sessionId});
        }
        void callEngine({op:"stream_start",quality:90},8000).catch(()=>{});
      } catch(err){
        if(live&&!disconnected)setError(err instanceof Error?err.message:String(err));
      }finally{if(live&&!disconnected)setReady(true);}
    }
    void connect();
    const off=transport.onState(state=>{
      if(state.phase!=="open"){
        disconnected=true;
        if(!live)return;
        ++navSeqRef.current;
        setLoading(false);
        engineActiveRef.current=false;
        setEngineLive(false);
        setSharing("private");
        setSnap({});
        setReady(false);
        cancelInput();
      }else if(disconnected&&live){
        disconnected=false;
        setRetry(r=>r+1);
      }
    });
    return ()=>{
      live=false;
      off();
      ++navSeqRef.current;
      cancelInput();
      if(wheelTimerRef.current)clearTimeout(wheelTimerRef.current);
      if(resizeTimerRef.current)clearTimeout(resizeTimerRef.current);
      if(session.current){
        void transport.call("automation.run",{op:"detach_view",viewId:id,sessionId:session.current},{timeoutMs:5000}).catch(()=>{});
      }
    };
  },[tab.id,transport,callEngine,canControl,retry,cancelInput,invalidatePage]);

  useEffect(()=>{
    if(!canNavigate||!tab.requestedUrl)return;
    const dest=tab.requestedUrl;
    useDocuments.getState().patch(tab.id,{requestedUrl:undefined});
    if(dest!==snap.url)go(dest);
  },[canNavigate,tab.requestedUrl]);

  useEffect(()=>{
    if(!requested)return;
    void openInEngine(requested);
  },[index,epoch,requested]);

  useEffect(()=>{
    return transport.on("automation.frame",frame=>{
      if(!frame?.image||frame.kind!=="browser"||!engineActiveRef.current||
        frame.viewId!==view.current||frame.sessionId!==session.current)return;
      if(frame.url&&frame.url!==inputRef.current&&document.activeElement!==field.current){
        setInput(frame.url);
        try{useDocuments.getState().patch(tab.id,{path:new URL(frame.url).host,url:frame.url});}catch{/* browser internal URL */}
      }
      setSnap(prev=>({...prev,image:frame.image,imageFormat:frame.format??"jpeg",
        ...(frame.url?{url:frame.url}:{}),
        ...(frame.width&&frame.height?{viewport:{width:frame.width,height:frame.height}}:{}),
      }));
    });
  },[transport,tab.id]);
  useEffect(()=>{
     cancelInput();
     setFindRequest(0);
     setSharing("private");
     showTools(undefined);
     setPreview(undefined);
     setLastPick(null);
     setDesignPickMode(false);
     setPickNote("");
     if(engineActiveRef.current){
        let live=true;
        void callEngine({op:"status"}).then(st=>{if(live&&st.sessionId===session.current)applyShare(st);}).catch(()=>{});
        return ()=>{live=false;};
     }
  },[activeThreadId]);

  // Lightweight status poll to keep URL, sensitive protection, and Agent updates in sync.
  useEffect(() => {
    if (!engineLive) return;
    let ended = false;
    let inFlight = false;
    const timer = setInterval(async () => {
      if (inFlight || busyActionRef.current || fastInput.busy || !engineActiveRef.current) return;
      const isCurrent=currentView();
      inFlight = true;
      try {
        const st = await callEngine({ op: "status" }, 5000);
        if (ended||!isCurrent()) return;
        if (!st.active || st.kind !== "browser" || !st.attached || st.sessionId!==session.current) {
          engineActiveRef.current = false;
          setEngineLive(false);
          invalidatePage();
          session.current="";
          setSharing("private");
          setSnap({});
          return;
        }
        setPaused(!!st.paused);
        applyShare(st);
        setSnap((prev) =>
          prev.sensitive === !!st.sensitive
            ? prev
            : { ...prev, sensitive: !!st.sensitive },
        );
        if (
          !st.paused &&
          st.revision !== undefined &&
          st.revision !== lastRevRef.current
        ) {
          lastRevRef.current = st.revision;
          const next = await callEngine({ op: "inspect" }, 8000);
          if (ended||!isCurrent()) return;
          setShowAgentCursor(true);
          setSnap(next);
          if (
            next.url &&
            next.url !== inputRef.current &&
            document.activeElement !== field.current
          ) {
            setInput(next.url);
            try {
              useDocuments.getState().patch(tab.id, {
                path: new URL(next.url).host,
                url: next.url,
              });
            } catch {
              /* ignore */
            }
          }
        }
      } catch {
        /* ignore transient poll failures */
      } finally {
        inFlight = false;
      }
    }, 1400);
    return () => {
      ended = true;
      clearInterval(timer);
    };
  }, [engineLive, callEngine, tab.id,activeThreadId,fastInput,invalidatePage]);

  // Sync Chromium CDP viewport & DPR whenever the right split pane is resized.
  useEffect(() => {
    if (!allowInput) return;
    const host = viewportRef.current;
    if (!host) return;
    let mounted=true;
    const isCurrent=currentView();
    const syncViewport = () => {
      if(!mounted||!isCurrent()||!canMeasureBrowser(host.getBoundingClientRect()))return;
      const next = measureViewport();
      const nextDpr = measureDpr();
      if (
        !shouldResizeBrowserViewport(
          lastViewportRef.current,
          next,
          24,
          lastDprRef.current,
          nextDpr,
        )
      ) {
        return;
      }
      if (resizeTimerRef.current) clearTimeout(resizeTimerRef.current);
      resizeTimerRef.current = window.setTimeout(() => {
        resizeTimerRef.current = null;
        if(!mounted||!isCurrent()||!canMeasureBrowser(host.getBoundingClientRect()))return;
        const latest = measureViewport();
        const latestDpr = measureDpr();
        if (
          !shouldResizeBrowserViewport(
            lastViewportRef.current,
            latest,
            24,
            lastDprRef.current,
            latestDpr,
          )
        ) {
          return;
        }
        void callEngine(
          {
            op: "set_viewport",
            width: latest.width,
            height: latest.height,
            deviceScaleFactor: latestDpr,
          },
          10000,
        )
          .then((res) => {
            if(!mounted||!isCurrent())return;
            lastViewportRef.current=latest;
            lastDprRef.current=latestDpr;
            if (res?.image) {
              setSnap((prev) => ({ ...prev, ...res }));
            }
          })
          .catch(() => {});
      }, 260);
    };
    const observer = new ResizeObserver(syncViewport);
    observer.observe(host);
    syncViewport();
    return () => {
      mounted=false;
      observer.disconnect();
      if (resizeTimerRef.current) {
        clearTimeout(resizeTimerRef.current);
        resizeTimerRef.current = null;
      }
    };
  }, [allowInput, callEngine, measureDpr, measureViewport]);

  const guard=async(act:()=>Promise<void>)=>{
    if(busyActionRef.current||!ready||!canControl||transfer)return;
    setBusyAction(true);
    try{await act();}catch(e){showToast(e instanceof Error?e.message:String(e),"error");}
    finally{setBusyAction(false);}
  };
  const setAccess=(mode:"read"|"control"|"private")=>guard(async()=>{
    if(!engineLive||(!activeThreadId&&mode!=="private"))return;
    const valid=currentView();
    const result=await callEngine({op:"set_agent_control",enabled:mode!=="private",readOnly:mode==="read",threadId:activeThreadId||undefined});
    if(!valid()||recipient.current!==activeThreadId)return;
    applyShare(result);
    showTools(undefined);
  });
  const stop=()=>guard(async()=>{
    invalidatePage();
    const valid=currentView();
    await callEngine({op:"stop"});
    if(!valid())return;
    engineActiveRef.current=false;
    setEngineLive(false);
    session.current="";
    setSharing("private");
    setSnap({});
    setPaused(false);
    setHistory([]);
    pick(-1);
    setInput("");
    setLastPick(null);
    setEngineFallbackReason("");
    showTools(undefined);
    useDocuments.getState().patch(tab.id,{path:"",url:undefined,browserSessionId:undefined});
  });
  const snapshot=()=>guard(async()=>{
    if(!activeThreadId||!engineLive)return;
    const valid=currentView();
    const frozen=await callEngine({op:"capture_reference",threadId:activeThreadId});
    if(!valid()||recipient.current!==activeThreadId||!frozen.sourceId)return;
    setPreview(frozen);
    showTools("snapshot");
  });
  const compose=(value:object)=>{
    if(!activeThreadId||activeThreadId!==recipient.current||transport!==useStore.getState().transport)return false;
    const handled=!window.dispatchEvent(new CustomEvent("rover-compose",{cancelable:true,detail:{threadId:activeThreadId,...value}}));
    if(!handled)showToast(t("请先打开接收消息的输入框","Open the destination composer first."),"error");
    return handled;
  };
  const excerpt=preview?[preview.title,preview.url,preview.text].join("\n").trim():"";
  const attachPreview=()=>{
    if(preview?.sourceId&&excerpt&&compose({attachment:{type:"browser",sourceId:preview.sourceId,label:preview.title||t("页面快照","Page snapshot"),snippet:excerpt}})){
      showTools(undefined);
      setPreview(undefined);
    }
  };

  const togglePrivacyPause = async () => {
    if (!engineLive||busyAction||!ready||!canControl||transfer) return;
    invalidatePage();
    const valid=currentView();
    setBusyAction(true);
    try {
      const nextPaused = !paused;
      const res = await callEngine({ op: nextPaused ? "pause" : "resume" });
      if(!valid())return;
      setPaused(nextPaused);
      setSharing("private");
      showTools(undefined);
      if (!nextPaused) {
        setSnap(res);
        void callEngine({ op: "stream_start", quality: 90 }, 8000).catch(
          () => {},
        );
      }
    } catch (e) {
      showToast(e instanceof Error ? e.message : String(e), "error");
    } finally {
      setBusyAction(false);
    }
  };

  const handleEngineNav = async (op: "back" | "forward" | "reload") => {
    if(!canNavigate)return;
    if (!engineLive) {
      const nextIndex = op === "back" ? index - 1 : op === "forward" ? index + 1 : index;
      const next = history[nextIndex];
      if (!next) return;
      beginNavigation(next);
      if (op === "reload") reload((n) => n + 1);
      else pick(nextIndex);
      return;
    }
    invalidatePage();
    const valid=currentView();
    setLoading(true);
    setSharing("private");
    setError("");
    try {
      const res = await callEngine({ op });
      if(!valid())return;
      setSnap(res);
      if (res.url) {
        setInput(res.url);
        try {
          useDocuments
            .getState()
            .patch(tab.id, { path: new URL(res.url).host, url: res.url });
        } catch {
          /* ignore */
        }
      }
    } catch (e) {
      if(valid())setError(e instanceof Error ? e.message : String(e));
    } finally {
      if(valid())setLoading(false);
    }
  };

  const focusBrowserKeyboard = useCallback(() => {
    imeInputRef.current?.focus({ preventScroll: true });
  }, []);

  useKeyActions(({action,target})=>{
    const root=viewportRef.current?.closest("[data-browser-preview]");
    if(!target||!root?.contains(target)||!canNavigate)return false;
    if(action==="browser.address"){
      field.current?.focus();
      field.current?.select();
      return true;
    }
    if(action==="browser.refresh"&&url){
      void handleEngineNav("reload");
      return true;
    }
    if(!engineLive)return false;
    if(action==="browser.find"){
      if(snap.sensitive)return true;
      showTools(undefined);
      setFindRequest(n=>n+1);
      return true;
    }
    if(action==="browser.in"||action==="browser.out"||action==="browser.reset"){
      setZoom(pct=>previewScale(pct,action));
      return true;
    }
    return false;
  });
  const searchRev=useRef(0);
  const searchPage=async(text:string,reverse:boolean)=>{
    if(!allowInput||snap.sensitive)return;
    const rev=++searchRev.current;
    const valid=currentView();
    const result=await callEngine({op:"page_find",text,reverse});
    if(!valid()||rev!==searchRev.current)return;
    setSnap(prev=>({...prev,...result}));
    return result.passed;
  };
  useEffect(()=>{
    if(paused||!engineLive||snap.sensitive){
      setFindRequest(0);
      if(snap.sensitive){
        setSharing("private");
        setLastPick(null);
        setDesignPickMode(false);
        setPreview(undefined);
        showTools(prev=>prev==="stop"?prev:undefined);
      }
    }
  },[paused,engineLive,snap.sensitive]);

  const normalizedPoint = useCallback((clientX: number, clientY: number) => {
    const target = imgRef.current ?? canvasBox.current;
    if (!target) return { rx: 0.5, ry: 0.5 };
    const rect = target.getBoundingClientRect();
    const rx = Math.max(0, Math.min(1, (clientX - rect.left) / Math.max(1, rect.width)));
    const ry = Math.max(0, Math.min(1, (clientY - rect.top) / Math.max(1, rect.height)));
    return { rx, ry };
  }, []);

  const mouseModifiers = (e: React.MouseEvent) =>
    (e.altKey ? 1 : 0) |
    (e.ctrlKey ? 2 : 0) |
    (e.metaKey ? 4 : 0) |
    (e.shiftKey ? 8 : 0);

  const handleCanvasMouseDown = async (e: React.MouseEvent<HTMLImageElement>) => {
    if (!allowInput) return;
    e.preventDefault();
    focusBrowserKeyboard();
    setShowAgentCursor(false);
    const { rx, ry } = normalizedPoint(e.clientX, e.clientY);
    if (designPickMode) {
      if (e.button !== 0 || busyActionRef.current) return;
      const valid=currentView();
      setBusyAction(true);
      try {
        const res = (await callEngine(
          { op: "design_pick", x: rx, y: ry } as RunReq,
          15000,
        )) as unknown as DesignPickResult;
        if (valid() && recipient.current===activeThreadId && res?.selector) setLastPick(res);
        setDesignPickMode(false);
      } catch (err) {
        setError(err instanceof Error ? err.message : String(err));
      } finally {
        setBusyAction(false);
      }
      return;
    }
    pointerDownRef.current = true;
    enqueueFastInput({
      op: "mouse",
      phase: "down",
      x: rx,
      y: ry,
      button: mapMouseButton(e.button),
      buttons: e.buttons,
      modifiers: mouseModifiers(e),
      clickCount: Math.min(3, Math.max(1, e.detail || 1)),
      fast: true,
    });
  };

  const handleCanvasMouseMove = (e: React.MouseEvent<HTMLImageElement>) => {
    if (!engineLive || paused || designPickMode) return;
    const now = performance.now();
    const minInterval = e.buttons !== 0 ? 32 : 60;
    if (now - lastMoveSentRef.current < minInterval) return;
    lastMoveSentRef.current = now;
    const { rx, ry } = normalizedPoint(e.clientX, e.clientY);
    enqueueFastInput({
      op: "mouse",
      phase: "move",
      x: rx,
      y: ry,
      buttons: e.buttons,
      modifiers: mouseModifiers(e),
      fast: true,
    });
  };

  const handleCanvasMouseUp = (e: React.MouseEvent<HTMLImageElement>) => {
    if (!allowInput || !pointerDownRef.current) return;
    pointerDownRef.current = false;
    const { rx, ry } = normalizedPoint(e.clientX, e.clientY);
    enqueueFastInput({
      op: "mouse",
      phase: "up",
      x: rx,
      y: ry,
      button: mapMouseButton(e.button),
      buttons: e.buttons,
      modifiers: mouseModifiers(e),
      clickCount: Math.min(3, Math.max(1, e.detail || 1)),
      fast: true,
    });
  };

  const handleCanvasWheel = (e: React.WheelEvent<HTMLDivElement>) => {
    if (!engineLive || paused) return;
    e.preventDefault();
    pendingDeltaX.current += e.deltaX;
    pendingDeltaY.current += e.deltaY;
    wheelPosRef.current = normalizedPoint(e.clientX, e.clientY);
    if (wheelTimerRef.current) return;
    wheelTimerRef.current = window.setTimeout(() => {
      const dx = pendingDeltaX.current;
      const dy = pendingDeltaY.current;
      const { rx, ry } = wheelPosRef.current;
      pendingDeltaX.current = 0;
      pendingDeltaY.current = 0;
      wheelTimerRef.current = null;
      enqueueFastInput({
        op: "scroll",
        x: rx,
        y: ry,
        deltaX: dx,
        deltaY: dy,
        fast: true,
      });
    }, 45);
  };

  const handleImeKeyDown = (e: React.KeyboardEvent<HTMLTextAreaElement>) => {
    if (!engineLive || paused) return;
    const combo = buildBrowserKeyCombo({
      key: e.key,
      ctrlKey: e.ctrlKey,
      altKey: e.altKey,
      shiftKey: e.shiftKey,
      metaKey: e.metaKey,
      isComposing: isComposingRef.current || e.nativeEvent.isComposing,
    });
    if (combo) {
      e.preventDefault();
      enqueueFastInput({ op: "press_key", key: combo, fast: true });
    }
  };

  const handleImeInput = (e: React.FormEvent<HTMLTextAreaElement>) => {
    if (!engineLive || paused || isComposingRef.current) return;
    const text = e.currentTarget.value;
    if (!text) return;
    e.currentTarget.value = "";
    enqueueFastInput({ op: "insert_text", text, fast: true });
  };

  const handleImeCompositionStart = () => {
    isComposingRef.current = true;
  };

  const handleImeCompositionEnd = (
    e: React.CompositionEvent<HTMLTextAreaElement>,
  ) => {
    isComposingRef.current = false;
    const text = e.data || e.currentTarget.value;
    e.currentTarget.value = "";
    if (!engineLive || paused || !text) return;
    enqueueFastInput({ op: "insert_text", text, fast: true });
  };

  const handleImePaste = (e: React.ClipboardEvent<HTMLTextAreaElement>) => {
    if (!engineLive || paused) return;
    const text = e.clipboardData.getData("text/plain");
    if (!text) return;
    e.preventDefault();
    e.currentTarget.value = "";
    enqueueFastInput({ op: "insert_text", text, fast: true });
  };

  const sendConsoleErrorsToAgent = async () => {
    if (!allowInput||snap.sensitive||!activeThreadId) return;
    const valid=currentView();
    setBusyAction(true);
    try {
      const res = (await callEngine({ op: "console_logs" }, 10000)) as unknown as {
        consoleLogs?: string[];
        networkErrors?: Array<{
          kind?: string;
          status?: number;
          url?: string;
          errorText?: string;
        }>;
      };
      if(!valid()||recipient.current!==activeThreadId)return;
      const logs = res.consoleLogs ?? [];
      const netErrs = res.networkErrors ?? [];
      if (!logs.length && !netErrs.length) {
        showToast(
          t("当前页面无控制台或网络报错", "No console or network errors captured"),
          "info",
        );
        return;
      }
      const prompt = [
        `[Browser Console & Network Errors · ${snap.url || url || ""}]`,
        logs.length ? `Console:\n${logs.map((l) => `- ${l}`).join("\n")}` : "",
        netErrs.length
          ? `Network:\n${netErrs.map((n) => `- [${n.status ?? n.kind}] ${n.url ?? n.errorText ?? ""}`).join("\n")}`
          : "",
        "Please diagnose and fix the root cause in this workspace.",
      ]
        .filter(Boolean)
        .join("\n\n");
      compose({text:prompt});
    } catch (err) {
      showToast(err instanceof Error ? err.message : String(err), "error");
    } finally {
      setBusyAction(false);
    }
  };

  const sendPickToAgent = async () => {
    if (!lastPick || !activeThreadId) return;
    const prompt = [
      `[Browser Design Pick]`,
      `URL: ${lastPick.url}`,
      `Selector: \`${lastPick.selector}\` (<${lastPick.tagName}>)`,
      `Computed CSS:\n\`\`\`json\n${JSON.stringify(lastPick.computedCss, null, 2)}\n\`\`\``,
      `Outer HTML:\n\`\`\`html\n${lastPick.outerHtml}\n\`\`\``,
      pickNote.trim()
        ? `Requested change: ${pickNote.trim()}`
        : "Please inspect and refine this UI element.",
    ].join("\n\n");
    if(!compose({text:prompt}))return;
    if(lastPick.screenshotBase64)compose({attachment:{type:"image",label:lastPick.selector,
       mime:"image/png",content:lastPick.screenshotBase64}});
    setLastPick(null);
    setPickNote("");
  };

  const native = platform.kind === "tauri" && !platform.isMobileOS;
  const imgMime = snap.imageFormat === "png" ? "image/png" : "image/jpeg";
  const imgSrc = snap.image
    ? `data:${imgMime};base64,${snap.image}`
    : snap.imageBase64
      ? `data:${imgMime};base64,${snap.imageBase64}`
      : "";
  const snapViewport =
    (snap as AutomationSnapshot & { viewport?: ViewportSize }).viewport ??
    lastViewportRef.current;
  const normalizedCursor = normalizeBrowserCursor(snap.cursor, snapViewport);
  const loopbackFallback = !!url && !engineLive && ready && canControl && !transfer && !loading &&
    allowLocalPreview(url, owner, engineFallbackReason);
  const externalBlocked = !!url && !engineLive && !!engineFallbackReason && !loopbackFallback;

  return (
    <section className="doc-body web-page" data-browser-preview="">
      {/* Unified t3code-style Browser Chrome Row */}
      <form
        className="doc-bar browser-address"
        onSubmit={(e) => {
          e.preventDefault();
          if(canNavigate)go(input);
        }}
      >
        <Action
          type="button"
          title={t("上一个地址", "Previous address")}
          disabled={!canNavigate || (!engineLive && index <= 0)}
          onClick={() => void handleEngineNav("back")}
        >
          <ArrowLeft size={14} />
        </Action>
        <Action
          type="button"
          title={t("下一个地址", "Next address")}
          disabled={!canNavigate || (!engineLive && index >= history.length - 1)}
          onClick={() => void handleEngineNav("forward")}
        >
          <ArrowRight size={14} />
        </Action>
        <Action
          type="button"
          title={t("刷新", "Reload")}
          disabled={!url||!canNavigate}
          onClick={() => void handleEngineNav("reload")}
        >
          <RefreshCw size={13.5} className={loading ? "animate-spin" : ""} />
        </Action>
        <label>
          <Globe size={13} className="shrink-0 text-[var(--text-muted)]" />
          <Field
            ref={field}
            disabled={!canControl||!ready||transfer||paused}
            value={input}
            readOnly={loading || busyAction}
            aria-busy={loading || busyAction}
            aria-label={t("浏览器地址", "Browser address")}
            autoComplete="off"
            spellCheck={false}
            placeholder={t(
              "输入 HTTPS 网址或本机地址，如 localhost:3000",
              "HTTPS address or local site, e.g. localhost:3000",
            )}
            onFocus={(e) => e.target.select()}
            onChange={(e) => setInput(e.target.value)}
          />
          <Action type="submit" disabled={!canNavigate||!input.trim()} title={t("前往", "Go")}>
            <ArrowRight size={13.5} />
          </Action>
        </label>

        {canControl && (
          <>
            {engineLive&&<Action type="button" disabled={!allowInput||snap.sensitive}
              aria-label={t("网页共享权限","Page sharing")}
              title={t("网页共享权限","Page sharing")} aria-expanded={tools==="permission"}
              onClick={()=>showTools(prev=>prev==="permission"?undefined:"permission")}>
              {sharing==="private"?<LockKeyhole size={14}/>:<Bot size={14}/>}
            </Action>}
            {engineLive && (
              <>
                <Action
                  type="button"
                  aria-pressed={paused} disabled={busyAction||!ready||transfer||loading}
                  onClick={() => void togglePrivacyPause()}
                  title={t(
                    paused ? "已暂停隐私保护，点击恢复" : "对 Agent 隐藏当前敏感页面",
                    paused ? "Paused for privacy; click to resume" : "Hide page from Agent",
                  )}
                  className={
                    paused
                      ? "bg-[var(--accent-amber)]/15 text-[var(--accent-amber)]"
                      : ""
                  }
                >
                  {paused ? <EyeOff size={13.5} /> : <Eye size={13.5} />}
                </Action>
                <Action type="button" aria-expanded={tools==="stop"} title={t("停止浏览器","Stop browser")}
                  aria-label={t("停止浏览器","Stop browser")} disabled={busyAction}
                  onClick={()=>showTools(prev=>prev==="stop"?undefined:"stop")}><Square size={13}/></Action>
              </>
            )}
          </>
        )}

        {url && (owner || !isLoopbackUrl(snap.url || url)) && (
          <Action
            type="button"
            title={t("在系统浏览器打开", "Open in system browser")}
            onClick={() => void platform.openExternal(snap.url || url)}
          >
            <ExternalLink size={13.5} />
          </Action>
        )}
      </form>

      {findRequest>0 && engineLive && !snap.sensitive && !paused &&
        <BrowserFind zh={zh} focusRequest={findRequest} onSearch={searchPage}
          onClose={()=>{++searchRev.current; setFindRequest(0);focusBrowserKeyboard()}}/>}
      {tools&&engineLive&&<div className="browser-share">
        {tools==="stop"?<>
          <p>{t("停止会关闭所有浏览器页面，未保存的内容可能丢失。关闭右侧标签可保留浏览器。","Stopping closes all pages and may discard unsaved edits. Close this tab to keep them running.")}</p>
          <Action disabled={busyAction} onClick={()=>void stop()} className="stop-browser">{t("确认停止","Confirm stop")}</Action>
        </>:tools==="snapshot"?<>
          <p>{t("只会把以下内容放进草稿，请检查是否包含敏感信息。","Only this excerpt will be attached to the draft. Check for private information.")}</p>
          <pre>{excerpt}</pre>
          <Action onClick={attachPreview} disabled={!activeThreadId||!preview?.sourceId}>{t("添加到草稿","Add to draft")}</Action>
        </>:<>
          <p>{t("仅授权当前会话 15 分钟。暂停、切换页面或断开连接时收回授权。","Share with this conversation for 15 minutes. Pausing, navigating or disconnecting revokes access.")}</p>
          <div className="browser-share-modes">
            <Action disabled={busyAction} aria-pressed={sharing==="private"} onClick={()=>void setAccess("private")}>{t("仅自己","Private")}</Action>
            <Action disabled={busyAction||!activeThreadId} aria-pressed={sharing==="read"} onClick={()=>void setAccess("read")}>{t("允许读取","Allow reading")}</Action>
            <Action disabled={busyAction||!activeThreadId} aria-pressed={sharing==="control"} onClick={()=>void setAccess("control")}>{t("允许操控","Allow control")}</Action>
          </div>
          <div className="browser-share-modes">
            <Action disabled={!activeThreadId||busyAction} onClick={()=>void snapshot()}><Paperclip size={13}/>{t("引用页面摘录","Quote excerpt")}</Action>
            <Action disabled={!activeThreadId||busyAction} aria-pressed={designPickMode} onClick={()=>{setDesignPickMode(v=>!v);showTools(undefined)}}><Crosshair size={13}/>{t("拾取元素","Pick element")}</Action>
            <Action disabled={!activeThreadId||busyAction} onClick={()=>{showTools(undefined);void sendConsoleErrorsToAgent()}}><Bug size={13}/>{t("复制报错到草稿","Draft errors")}</Action>
          </div>
        </>}
        <Action disabled={busyAction} onClick={()=>showTools(undefined)}>{t("取消","Cancel")}</Action>
      </div>}
      {transfer&&<div className="browser-share"><p>{t("另一个工作区有正在运行的浏览器。移到这里将取消原会话的访问权限。","The browser is running in another workspace. Moving it revokes its previous share.")}</p>
        <Action onClick={()=>{transferring.current=true;setRetry(r=>r+1)}}>{t("移到当前工作区","Move to this workspace")}</Action>
      </div>}
      {error && (
        <p role="alert" className="doc-warning">
          {error}
        </p>
      )}

      {/* Always-mounted viewport container so initial CDP dimensions fit the real split pane */}
      <div
        ref={viewportRef}
        className="browser-viewport relative flex min-h-0 flex-1 flex-col overflow-hidden bg-[var(--bg-canvas)]"
      >
        {url||engineLive ? (
          engineLive ? (
            <div
              ref={canvasBox}
              onWheel={handleCanvasWheel}
              className="relative flex min-h-0 flex-1 items-center justify-center overflow-hidden bg-[var(--bg-canvas)] outline-none"
            >
              {/* Hidden IME/clipboard bridge so Chinese/CJK composition, paste, spacebar, and modifier combos reach Chromium */}
              <textarea
                ref={imeInputRef}
                disabled={!allowInput}
                aria-label={t("内置浏览器键盘输入", "Built-in browser keyboard input")}
                autoCapitalize="off"
                autoComplete="off"
                autoCorrect="off"
                spellCheck={false}
                onKeyDown={handleImeKeyDown}
                onInput={handleImeInput}
                onCompositionStart={handleImeCompositionStart}
                onCompositionEnd={handleImeCompositionEnd}
                onPaste={handleImePaste}
                className="pointer-events-none absolute left-0 top-0 h-px w-px resize-none opacity-0"
              />
              {paused ? (
                <div className="doc-empty">
                  <EyeOff size={24} strokeWidth={1.6} />
                  <h3>
                    {t("隐私暂停中（对 Agent 不可见）", "Paused for privacy")}
                  </h3>
                  <Action
                    type="button"
                    className="doc-accent"
                    onClick={() => void togglePrivacyPause()}
                  >
                    {t("恢复画面", "Resume")}
                  </Action>
                </div>
              ) : imgSrc ? (
                <div className="relative flex h-full w-full items-center justify-center overflow-hidden">
                  <div className="relative inline-flex max-h-full max-w-full items-center justify-center">
                    <img
                      ref={imgRef}
                      src={imgSrc}
                      alt={snap.title || url}
                      draggable={false}
                      onMouseDown={(e) => void handleCanvasMouseDown(e)}
                      onMouseMove={handleCanvasMouseMove}
                      onMouseUp={handleCanvasMouseUp}
                      onMouseLeave={handleCanvasMouseUp}
                      onContextMenu={(e) => {
                        if (engineLive && !paused) e.preventDefault();
                      }}
                      className={`block max-h-full max-w-full h-auto w-auto object-contain select-none ${
                        designPickMode ? "cursor-crosshair" : "cursor-default"
                      }`}
                    />
                    {showAgentCursor && normalizedCursor && (
                      <span
                        aria-hidden="true"
                        className="pointer-events-none absolute h-3 w-3 -translate-x-1/2 -translate-y-1/2 rounded-full border-2 border-white bg-[var(--accent-sky)] shadow"
                        style={{
                          left: `${normalizedCursor.leftPct}%`,
                          top: `${normalizedCursor.topPct}%`,
                        }}
                      />
                    )}
                  </div>
                </div>
              ) : (
                <div className="doc-empty">
                  <Loader2 size={20} className="animate-spin text-[var(--accent-sky)]" />
                  <p>{t("正在渲染页面…", "Rendering page…")}</p>
                </div>
              )}
            </div>
          ) : loopbackFallback ? (
            <iframe
              key={epoch + ":" + index}
              title={t("内置浏览器", "Browser preview")}
              sandbox="allow-forms allow-scripts"
              referrerPolicy="no-referrer"
              src={url}
            />
          ) : externalBlocked ? (
            <div className="doc-empty">
              <Globe size={26} strokeWidth={1.6} />
              <h3>{knownOfflineEngine(engineFallbackReason)
                ? t("内置浏览器未启动", "Built-in browser unavailable")
                : t("无法加载页面", "Could not open this page")}</h3>
              <p>{!canControl
                ? t("请在有控制权限的设备上查看页面。","View this page from a device with control access.")
                : knownOfflineEngine(engineFallbackReason)
                  ? t("请在主机上启动 Chromium 后重试。","Start Chromium on the host and try again.")
                  : t("请检查地址和页面权限后重试。","Check the address and page permissions before retrying.")}</p>
              <div className="flex flex-wrap items-center justify-center gap-2">
                <Action
                  type="button"
                  className="doc-accent"
                  disabled={!canNavigate}
                  onClick={() => void openInEngine(url)}
                >
                  <RefreshCw size={13.5} />
                  {t("重试启动内置浏览器", "Retry built-in browser")}
                </Action>
                {native && (owner||!isLoopbackUrl(url)) && (
                  <Action
                    type="button"
                    className="doc-outline"
                    onClick={() =>
                      void platform.native
                        .browseWindow?.(url)
                        .catch((e) => setError(String(e)))
                    }
                  >
                    <SquareArrowOutUpRight size={13.5} />
                    {t("独立窗口打开", "Open window")}
                  </Action>
                )}
                {(owner||!isLoopbackUrl(url))&&<Action
                  type="button"
                  className="doc-outline"
                  onClick={() => void platform.openExternal(url)}
                >
                  <ExternalLink size={13.5} />
                  {t("系统浏览器打开", "External browser")}
                </Action>}
              </div>
            </div>
          ) : (
            <div className="doc-empty">
              <Loader2 size={20} className="animate-spin text-[var(--accent-sky)]" />
              <p>{t("正在打开页面…", "Opening page…")}</p>
            </div>
          )
        ) : (
          <div className="doc-empty">
            <Globe size={26} strokeWidth={1.5} />
            <h3>{t("内置浏览器", "Built-in Browser")}</h3>
            <p>
              {t(
                "打开网站或本地开发服务。页面默认仅自己可见，可以选择摘录或限时共享给当前会话。",
                "Pages are private by default. Quote an excerpt or share temporarily with this conversation.",
              )}
            </p>
            {ports.slice(0, 8).map((port) => (
              <Action key={port.id} disabled={!canNavigate} onClick={() => {const target=portAddress(port);if(target)go(target)}}>
                {port.label} · :{port.localPort}
                <ArrowUpRight size={14} />
              </Action>
            ))}
            <Action className="doc-outline" onClick={() => openInspector("ports")}>
              <PanelRightOpen size={14} />
              {t("管理转发端口", "Manage ports")}
            </Action>
          </div>
        )}
      </div>

      {/* Design Pick Follow-up Bar */}
      {lastPick && (
        <div className="doc-bar bg-[var(--bg-surface)]">
          <code className="max-w-[180px] truncate rounded bg-[var(--bg-elevated)] px-1.5 py-0.5 text-[11px] text-[var(--accent-sky)]">
            {lastPick.selector}
          </code>
          <Field
            value={pickNote}
            onChange={(e) => setPickNote(e.target.value)}
            placeholder={t("描述想让 Agent 修改什么…", "Describe the UI tweak…")}
            className="flex-1"
            onKeyDown={(e) => {
              if (e.key === "Enter") {
                e.preventDefault();
                void sendPickToAgent();
              }
            }}
          />
          <Action
            type="button"
            className="doc-accent"
            disabled={!activeThreadId}
            onClick={() => void sendPickToAgent()}
          >
            <Send size={14} />
            {t("添加到草稿", "Add to draft")}
          </Action>
          <Action type="button" onClick={() => setLastPick(null)}>
            <X size={14} />
          </Action>
        </div>
      )}

      {/* Compact Footer Status */}
      {url && (
        <footer className="doc-bar browser-footer">
          {engineLive&&zoom!==100&&<Action className="browser-zoom" aria-label={t("重置预览缩放","Reset preview zoom")} onClick={()=>setZoom(100)}>{zoom}%</Action>}
          <span>
            {engineLive
              ? snap.sensitive
                ? t(
                    "检测到敏感输入框 · 已停止共享，请在本地操作",
                    "Private page · sharing disabled",
                  )
                : (sharing==="private"?t("仅自己可见","Private"):sharing==="control"?t("当前会话可操控","Shared · Control"):sharing==="read"?t("当前会话可读取","Shared · Read only"):t("已共享给其他会话","Shared with another conversation"))
              : loopbackFallback
                ? t(
                    "本地 iframe 降级预览（启动引擎后支持外网与 Agent 操控）",
                    "Local iframe preview (start engine for external sites & Agent inspection)",
                  )
                : externalBlocked
                  ? t("页面未加载", "Page not loaded")
                  : t("正在连接浏览器引擎…", "Connecting to browser engine…")}
          </span>
          {native && (owner||!isLoopbackUrl(snap.url||url)) && (
            <Action
              onClick={() =>
                void platform.native
                  .browseWindow?.(snap.url || url)
                  .catch((e) => setError(String(e)))
              }
            >
              <SquareArrowOutUpRight size={14} />
              {t("独立窗口", "Window")}
            </Action>
          )}
        </footer>
      )}
    </section>
  );
}
