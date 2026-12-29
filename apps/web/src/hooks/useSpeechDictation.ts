import { useCallback, useEffect, useRef, useState } from "react";
import type { SpeechDictationConfig } from "@prism-rover/protocol";
import { useWorkbenchStore } from "@/store/useWorkbenchStore";
import {
  cleanSpeechTranscript,
  DEFAULT_SPEECH_GLOSSARY,
} from "@/utils/speechCleanup";

interface BrowserSpeechRecognition {
  lang: string;
  continuous: boolean;
  interimResults: boolean;
  onresult:
    | ((ev: {
        results: ArrayLike<{ isFinal: boolean; 0: { transcript: string } }>;
      }) => void)
    | null;
  onerror: ((ev: { error?: string }) => void) | null;
  onend: (() => void) | null;
  start(): void;
  stop(): void;
  abort?(): void;
}

type SpeechCtor = new () => BrowserSpeechRecognition;

function getWebSpeechCtor(): SpeechCtor | null {
  if (typeof window === "undefined") return null;
  const w = window as unknown as {
    SpeechRecognition?: SpeechCtor;
    webkitSpeechRecognition?: SpeechCtor;
  };
  return w.SpeechRecognition ?? w.webkitSpeechRecognition ?? null;
}

function arrayBufferToBase64(buf: ArrayBuffer): string {
  const bytes = new Uint8Array(buf);
  let bin = "";
  const chunk = 0x8000;
  for (let i = 0; i < bytes.length; i += chunk) {
    bin += String.fromCharCode(...bytes.subarray(i, i + chunk));
  }
  return btoa(bin);
}

export interface SpeechDictationState {
  listening: boolean;
  transcribing: boolean;
  backend: "web_speech" | "whisper_api" | "none";
  lastRaw: string;
  start: () => Promise<void>;
  stop: () => void;
  toggle: () => Promise<void>;
}

export function useSpeechDictation(
  onTranscript: (cleaned: string, raw: string) => void,
  target: string,
): SpeechDictationState {
  const locale = useWorkbenchStore((s) => s.locale);
  const showToast = useWorkbenchStore((s) => s.showToast);
  const [listening, setListening] = useState(false);
  const [transcribing, setTranscribing] = useState(false);
  const [lastRaw, setLastRaw] = useState("");
  const [config, setConfig] = useState<SpeechDictationConfig>({
    mode: "hybrid",
    whisperProfileId: "",
    whisperModel: "whisper-1",
    language: "",
    fillerCleanup: true,
    customWords: DEFAULT_SPEECH_GLOSSARY,
  });

  type Capture = {
    recognition?: BrowserSpeechRecognition;
    media?: MediaRecorder;
    stream?: MediaStream;
    timer?: number;
    finishTimer?: number;
    stopping?: boolean;
  };
  const capture = useRef<Capture | null>(null);
  const transport = useWorkbenchStore((s) => s.transport);
  const hasWeb = !!getWebSpeechCtor();
  const hasMic =
    typeof MediaRecorder !== "undefined" &&
    typeof navigator !== "undefined" &&
    !!navigator.mediaDevices?.getUserMedia;
  const backend: SpeechDictationState["backend"] =
    config.mode !== "whisper_api" && hasWeb
      ? "web_speech"
      : config.mode !== "web_speech" && hasMic
        ? "whisper_api"
        : "none";
  const reset = useCallback((job: Capture) => {
    if (capture.current !== job) return;
    capture.current = null;
    clearTimeout(job.timer);
    clearTimeout(job.finishTimer);
    const rec = job.recognition;
    if (rec) {
      rec.onresult = null;
      rec.onend = null;
      rec.onerror = null;
      try {
        if (rec.abort) rec.abort();
        else rec.stop();
      } catch {
        /* already stopped */
      }
    }
    const media = job.media;
    if (media) {
      media.ondataavailable = null;
      media.onstop = null;
      media.onerror = null;
      try {
        if (media.state !== "inactive") media.stop();
      } catch {
        /* already stopped */
      }
    }
    job.stream?.getTracks().forEach((track) => track.stop());
    setListening(false);
    setTranscribing(false);
  }, []);
  useEffect(() => {
    let live = true;
    void transport
      .call("speech.getConfig", undefined)
      .then((cfg) => {
        if (live) setConfig(cfg);
      })
      .catch(() => {});
    return () => {
      live = false;
    };
  }, [transport]);
  useEffect(() => {
    // Never send on unmount. A delayed callback cannot use a new thread,
    // a replacement transport, or a permission grant from a later connection.
    const start = useWorkbenchStore.getState();
    const unsub = useWorkbenchStore.subscribe((s) => {
      if (
        capture.current &&
        (s.access !== "control" ||
          s.transport !== transport ||
          s.activeNodeId !== start.activeNodeId ||
          s.activeThreadId !== start.activeThreadId ||
          !s.nodes.some(
            (n) => n.id === s.activeNodeId && n.status === "online",
          ))
      )
        reset(capture.current);
    });
    return () => {
      unsub();
      if (capture.current) reset(capture.current);
    };
  }, [target, transport, reset]);
  const stop = useCallback(() => {
    const job = capture.current;
    if (!job || job.stopping) return;
    job.stopping = true;
    clearTimeout(job.timer);
    try {
      if (job.media?.state === "recording") job.media.stop();
      else if (job.recognition) job.recognition.stop();
      else {
        reset(job);
        return;
      }
      // Some WebViews drop the end event on suspension. Always release the microphone.
      if (capture.current === job)
        job.finishTimer = window.setTimeout(() => reset(job), 5000);
    } catch {
      reset(job);
    }
  }, [reset]);

  const start = useCallback(async () => {
    const s = useWorkbenchStore.getState();
    if (
      capture.current ||
      s.transport !== transport ||
      s.access !== "control" ||
      !s.activeThreadId
    )
      return;
    const zh = locale === "zh";
    const job: Capture = {};
    capture.current = job;
    setListening(true);
    setLastRaw("");
    const current = () => capture.current === job;
    const fail = (message: string) => {
      if (!current()) return;
      reset(job);
      showToast(message, "error");
    };
    const deliver = (text: string, raw: string) => {
      if (!current()) return;
      reset(job);
      if (!raw.trim()) return;
      setLastRaw(raw);
      onTranscript(text || raw, raw);
    };
    const error = () =>
      fail(
        zh
          ? "语音识别未完成。请检查麦克风和听写设置。"
          : "Could not transcribe. Check the microphone and dictation settings.",
      );
    try {
      const cfg = await transport.call("speech.getConfig", undefined);
      if (!current()) return;
      setConfig(cfg);
      const Ctor = getWebSpeechCtor();
      if (cfg.mode === "web_speech" || (cfg.mode === "hybrid" && Ctor)) {
        if (!Ctor) return error();
        const rec = (job.recognition = new Ctor());
        rec.lang = cfg.language || (zh ? "zh-CN" : "en-US");
        rec.continuous = true;
        rec.interimResults = false;
        const final = new Map<number, string>();
        rec.onresult = (ev) => {
          if (!current()) return;
          // Web Speech returns the cumulative results, including earlier segments.
          for (let index = 0; index < ev.results.length; index++) {
            const item = ev.results[index];
            if (item.isFinal && item[0]?.transcript)
              final.set(index, item[0].transcript.trim());
          }
        };
        rec.onerror = error;
        rec.onend = () => {
          if (!current()) return;
          job.recognition = undefined;
          const raw = Array.from(final.entries())
            .sort(([a], [b]) => a - b)
            .map(([, t]) => t)
            .join(" ")
            .trim();
          deliver(
            cleanSpeechTranscript(raw, {
              fillerCleanup: cfg.fillerCleanup,
              customWords: cfg.customWords,
            }),
            raw,
          );
        };
        rec.start();
      } else {
        const destinationRevision = cfg.destinationRevision;
        if (!hasMic || !destinationRevision)
          return fail(
            zh
              ? "请先配置可用的语音转写服务。"
              : "Configure a transcription profile first.",
          );
        const stream = await navigator.mediaDevices.getUserMedia({
          audio: true,
        });
        if (!current()) {
          stream.getTracks().forEach((t) => t.stop());
          return;
        }
        job.stream = stream;
        const mime = ["audio/webm", "audio/mp4", "audio/ogg"].find((m) =>
          MediaRecorder.isTypeSupported(m),
        );
        const mr = (job.media = new MediaRecorder(
          stream,
          mime ? { mimeType: mime } : undefined,
        ));
        const contentType = (mr.mimeType || mime || "audio/webm").split(";")[0];
        const chunks: Blob[] = [];
        let size = 0;
        mr.ondataavailable = (e) => {
          if (!current() || !e.data.size) return;
          size += e.data.size;
          if (size > 1400 * 1024) {
            fail(
              zh
                ? "录音过长，请分段听写。"
                : "Recording too large. Use shorter segments.",
            );
            return;
          }
          chunks.push(e.data);
        };
        mr.onerror = error;
        mr.onstop = async () => {
          if (!current()) return;
          clearTimeout(job.timer);
          clearTimeout(job.finishTimer);
          stream.getTracks().forEach((t) => t.stop());
          job.stream = undefined;
          setListening(false);
          setTranscribing(true);
          try {
            const blob = new Blob(chunks, { type: contentType });
            if (!blob.size) return reset(job);
            const audioBase64 = arrayBufferToBase64(await blob.arrayBuffer());
            if (!current()) return;
            const result = await transport.call("speech.transcribe", {
              audioBase64,
              mimeType: contentType,
              destinationRevision,
            });
            deliver(result.cleanedText, result.rawText);
          } catch {
            error();
          }
        };
        mr.start(1000);
      }
      if (current()) job.timer = window.setTimeout(stop, 90000);
    } catch {
      error();
    }
  }, [locale, transport, showToast, reset, hasMic, onTranscript, stop]);
  const toggle = useCallback(async () => {
    if (listening) stop();
    else if (!transcribing) await start();
  }, [listening, transcribing, start, stop]);
  return { listening, transcribing, backend, lastRaw, start, stop, toggle };
}
