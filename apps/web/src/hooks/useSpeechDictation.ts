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
  onresult: ((ev: { results: ArrayLike<{ isFinal: boolean; 0: { transcript: string } }> }) => void) | null;
  onerror: ((ev: { error?: string }) => void) | null;
  onend: (() => void) | null;
  start(): void;
  stop(): void;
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

  const recRef = useRef<BrowserSpeechRecognition | null>(null);
  const mediaRecRef = useRef<MediaRecorder | null>(null);
  const chunksRef = useRef<Blob[]>([]);
  const rawBufRef = useRef("");

  useEffect(() => {
    void useWorkbenchStore
      .getState()
      .transport.call("speech.getConfig", undefined)
      .then((cfg) => setConfig(cfg))
      .catch(() => {});
  }, []);

  const hasWebSpeech = Boolean(getWebSpeechCtor());
  const hasMediaRecorder =
    typeof window !== "undefined" &&
    typeof MediaRecorder !== "undefined" &&
    Boolean(navigator.mediaDevices?.getUserMedia);

  const backend: "web_speech" | "whisper_api" | "none" =
    config.mode === "whisper_api"
      ? hasMediaRecorder
        ? "whisper_api"
        : "none"
      : config.mode === "web_speech"
        ? hasWebSpeech
          ? "web_speech"
          : "none"
        : hasWebSpeech
          ? "web_speech"
          : hasMediaRecorder
            ? "whisper_api"
            : "none";

  const stop = useCallback(() => {
    if (recRef.current) {
      try {
        recRef.current.stop();
      } catch {
        // ignore
      }
      recRef.current = null;
    }
    if (mediaRecRef.current && mediaRecRef.current.state !== "inactive") {
      try {
        mediaRecRef.current.stop();
      } catch {
        // ignore
      }
    }
    setListening(false);
  }, []);

  const start = useCallback(async () => {
    const zh = locale === "zh";
    if (listening || transcribing) return;
    const latestCfg = await useWorkbenchStore
      .getState()
      .transport.call("speech.getConfig", undefined)
      .catch(() => config);
    setConfig(latestCfg);

    const useWeb =
      latestCfg.mode === "web_speech" ||
      (latestCfg.mode === "hybrid" && hasWebSpeech);

    if (useWeb) {
      const Ctor = getWebSpeechCtor();
      if (!Ctor) {
        showToast(
          zh
            ? "当前 WebView 不支持端侧 Web Speech，请切换到 Whisper API 录音模式"
            : "Web Speech API unavailable in this WebView; configure Whisper API profile in Settings",
          "info",
        );
        return;
      }
      rawBufRef.current = "";
      const rec = new Ctor();
      rec.lang = latestCfg.language || (zh ? "zh-CN" : "en-US");
      rec.continuous = true;
      rec.interimResults = false;
      rec.onresult = (ev) => {
        for (let i = 0; i < ev.results.length; i++) {
          const item = ev.results[i];
          if (item?.isFinal && item[0]?.transcript) {
            rawBufRef.current += (rawBufRef.current ? " " : "") + item[0].transcript;
          }
        }
      };
      rec.onerror = (ev) => {
        showToast(
          zh ? `语音识别出错: ${ev.error ?? "unknown"}` : `Speech error: ${ev.error ?? "unknown"}`,
          "error",
        );
        setListening(false);
      };
      rec.onend = () => {
        setListening(false);
        recRef.current = null;
        const raw = rawBufRef.current.trim();
        if (raw) {
          setLastRaw(raw);
          const cleaned = cleanSpeechTranscript(raw, {
            fillerCleanup: latestCfg.fillerCleanup,
            customWords: latestCfg.customWords,
          });
          onTranscript(cleaned || raw, raw);
        }
      };
      recRef.current = rec;
      setListening(true);
      rec.start();
      return;
    }

    if (!hasMediaRecorder) {
      showToast(
        zh ? "当前运行环境不支持麦克风录音" : "Microphone recording unavailable in this runtime",
        "info",
      );
      return;
    }

    try {
      const stream = await navigator.mediaDevices.getUserMedia({ audio: true });
      const mimeType = MediaRecorder.isTypeSupported("audio/webm")
        ? "audio/webm"
        : MediaRecorder.isTypeSupported("audio/mp4")
          ? "audio/mp4"
          : "";
      const mr = mimeType ? new MediaRecorder(stream, { mimeType }) : new MediaRecorder(stream);
      chunksRef.current = [];
      mr.ondataavailable = (e) => {
        if (e.data.size > 0) chunksRef.current.push(e.data);
      };
      mr.onstop = async () => {
        stream.getTracks().forEach((tr) => tr.stop());
        mediaRecRef.current = null;
        setListening(false);
        const blob = new Blob(chunksRef.current, { type: mimeType || "audio/webm" });
        if (blob.size === 0) return;
        setTranscribing(true);
        try {
          const b64 = arrayBufferToBase64(await blob.arrayBuffer());
          const res = await useWorkbenchStore
            .getState()
            .transport.call("speech.transcribe", {
              audioBase64: b64,
              mimeType: blob.type || "audio/webm",
            });
          setLastRaw(res.rawText);
          onTranscript(res.cleanedText || res.rawText, res.rawText);
        } catch (err) {
          showToast(
            err instanceof Error ? err.message : String(err),
            "error",
          );
        } finally {
          setTranscribing(false);
        }
      };
      mediaRecRef.current = mr;
      setListening(true);
      mr.start();
    } catch (err) {
      showToast(
        zh
          ? `无法打开麦克风: ${err instanceof Error ? err.message : String(err)}`
          : `Microphone error: ${err instanceof Error ? err.message : String(err)}`,
        "error",
      );
    }
  }, [config, hasMediaRecorder, hasWebSpeech, listening, locale, onTranscript, showToast, transcribing]);

  const toggle = useCallback(async () => {
    if (listening) {
      stop();
    } else {
      await start();
    }
  }, [listening, start, stop]);

  useEffect(() => () => stop(), [stop]);

  return { listening, transcribing, backend, lastRaw, start, stop, toggle };
}
