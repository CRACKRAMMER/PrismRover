/**
 * Software keyboard detector (adapted from `t3code/apps/web/src/lib/softwareKeyboard.ts`,
 * regression #21763): prevents mobile/Android virtual keyboard Return presses from
 * prematurely submitting half-typed prompts instead of inserting a newline.
 */
type VirtualKeyboardLike = EventTarget & {
  readonly boundingRect: { readonly height: number };
  readonly overlaysContent: boolean;
};

export type KeyboardWindowLike = {
  readonly innerHeight: number;
  readonly visualViewport?: {
    readonly width: number;
    readonly height: number;
    readonly scale: number;
    addEventListener(type: string, listener: () => void): void;
    removeEventListener(type: string, listener: () => void): void;
  } | null;
  readonly navigator?: {
    readonly virtualKeyboard?: VirtualKeyboardLike;
    readonly maxTouchPoints?: number;
  };
};

const KEYBOARD_THRESHOLD_PX = 150;

export function createSoftwareKeyboardTracker(
  win: KeyboardWindowLike | undefined,
  isDesktop: boolean,
) {
  const listeners = new Set<() => void>();
  let viewportOpen = false;
  const viewport = isDesktop ? undefined : (win?.visualViewport ?? undefined);
  const keyboard = isDesktop ? undefined : win?.navigator?.virtualKeyboard;
  let previous = viewport
    ? {
        width: Math.round(viewport.width),
        height: Math.round(viewport.height),
        scale: viewport.scale || 1,
      }
    : undefined;

  const isOpen = (): boolean => {
    if (isDesktop) return false;
    if (keyboard && (keyboard.overlaysContent || keyboard.boundingRect.height > 0)) {
      return keyboard.boundingRect.height > 0;
    }
    return viewportOpen;
  };

  const notify = () => {
    for (const fn of listeners) fn();
  };

  const onViewportResize = () => {
    if (!viewport || !win) return;
    const current = {
      width: Math.round(viewport.width),
      height: Math.round(viewport.height),
      scale: viewport.scale || 1,
    };
    const scaledDelta = previous
      ? (previous.height - current.height) * current.scale
      : 0;
    if (Math.abs(current.height - win.innerHeight / current.scale) <= 1) {
      viewportOpen = false;
    } else if (
      !viewportOpen &&
      previous?.width === current.width &&
      scaledDelta > KEYBOARD_THRESHOLD_PX
    ) {
      viewportOpen = true;
    }
    previous = current;
    notify();
  };

  const subscribe = (listener: () => void) => {
    if (isDesktop || !win) return () => {};
    if (listeners.size === 0) {
      if (viewport) {
        previous = {
          width: Math.round(viewport.width),
          height: Math.round(viewport.height),
          scale: viewport.scale || 1,
        };
        viewportOpen =
          win.innerHeight - previous.height * previous.scale > KEYBOARD_THRESHOLD_PX;
        viewport.addEventListener("resize", onViewportResize);
      }
      keyboard?.addEventListener("geometrychange", notify);
    }
    listeners.add(listener);
    return () => {
      listeners.delete(listener);
      if (listeners.size === 0) {
        viewport?.removeEventListener("resize", onViewportResize);
        keyboard?.removeEventListener("geometrychange", notify);
      }
    };
  };

  return { isOpen, subscribe };
}

let sharedTracker: ReturnType<typeof createSoftwareKeyboardTracker> | null = null;

export function isSoftwareKeyboardOpen(): boolean {
  if (typeof window === "undefined") return false;
  const isTouchDevice =
    (typeof navigator !== "undefined" && (navigator.maxTouchPoints ?? 0) > 0) &&
    window.matchMedia?.("(pointer: coarse)").matches === true;
  if (!isTouchDevice) return false;
  if (!sharedTracker) {
    sharedTracker = createSoftwareKeyboardTracker(window as unknown as KeyboardWindowLike, false);
    sharedTracker.subscribe(() => {});
  }
  return sharedTracker.isOpen();
}
