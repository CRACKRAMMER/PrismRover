import type { ComponentType } from "react";
import type { Workspace, ChartProjection } from "@prism-rover/protocol";
// Data-only SDK. The React interfaces below are exclusively for trusted built-ins.
export type { PluginManifest, PluginPermission, PluginField, PluginPanel } from "@prism-rover/protocol";
export const apiVersion = "1.5.0";
export type Location =
  | "sidebar"
  | "activity"
  | "editor"
  | "inspector"
  | "bottom"
  | "toolbar"
  | "status"
  | "home"
  | "settings"
  | "contextMenu"
  | "chat"
  | "reference"
  | "composer";
export type Surface = "desktop" | "mobile";
export type State = Record<string, unknown>;
export type Disposable = () => void;
export interface Manifest {
  id: string;
  name: string;
  version: string;
  engines: { rover: string };
  activationEvents: string[];
  requires?: Record<string, string>;
  surfaces?: Surface[];
  /** Product slash shortcuts insert an editable draft. They never execute a tool. */
  prompts?: {
    name: string;
    description: string;
    text: string;
    providers: string[];
  }[];
  commands?: { id: string; title: string; shortcut?: string }[];
}
export interface Frame {
  workspace?: Workspace;
  threadId?: string;
  roleId?: string;
  path?: string;
  readOnly: boolean;
  language: string;
  surface: Surface;
}
export interface AssistantDraft {
  documentId: string;
  targetId: string;
  revision?: string;
}
export interface Editor {
  path: string;
  /** An explicit request to review the latest version. Never discard a local draft. */
  refreshRequest?: number;
  draft?: State;
  dirty: boolean;
  saving: boolean;
  change(draft?: State): void;
  onSave(callback: (saveAs?: string) => Promise<void>): Disposable;
  onChange(callback: (draft?: AssistantDraft) => void): Disposable;
  save(saveAs?: string): Promise<void>;
}
export interface Workbench extends Frame {
  /** Trusted host slot. No device identifiers or transport are exposed to the extension. */
  ChartSharing?: ComponentType<{chart?: ChartProjection}>;
  open(path: string, options?: { refresh?: boolean }): void;
  browser(url?: string): void;
  command(id: string): Promise<void>;
  call<T = unknown>(id: string, args?: State, signal?: AbortSignal): Promise<T>;
  importConversation?(title: string, messages: {role:"user"|"assistant";text:string}[]): Promise<void>;
  /** Insert an editable inline reference at the active caret. Never submits the draft. */
  reference?(key: string, label: string, value: State): void;
  compose(text: string, file?: File): void;
  present(
    title: string,
    html: string,
    read: (query: State) => Promise<unknown>,
  ): Promise<Disposable>;
  notify(text: string, error?: boolean): void;
  state: {
    /** Local keys of this built-in and workspace only. No other extensions' data. */
    keys?(): string[];
    /** Optional local draft lease. null means another editor owns the key.
     * Without Web Locks there is no release callback. Always recheck the
     * stored value before writing and keep conflicting edits separately. */
    claimWriter?(key: string): Promise<{ release?(): void } | null>;
    get(key: string): State | undefined;
    set(key: string, value?: State): void;
  };
}
export interface Props {
  api: Workbench;
  editor?: Editor;
  event?: unknown;
}
export interface View {
  id: string;
  location: Location;
  component: ComponentType<Props>;
  when?: (frame: Frame) => boolean;
  extensions?: string[];
  /** The host may temporarily expand this editor unless the user locked the width. */
  preferredLayout?: "wide";
  discard?: (api: Workbench, path: string, draft: State) => Promise<void>;
}
export interface ExtensionContext {
  commands: {
    register(
      id: string,
      run: (api: Workbench) => void | Promise<void>,
    ): Disposable;
  };
  views: { register(view: View): Disposable };
  documents: {
    registerEditor(
      view: Omit<View, "location"> & { extensions: string[] },
    ): Disposable;
  };
  context: {
    /** Validate explicitly selected references only. Return the single unmodified
     * value or { references: [...references] } in document order. The host rejects
     * additional fields, omitted references, or undefined for a requested key. */
    register(
      id: string,
      snapshot: (frame: Frame, references: readonly State[]) => State | undefined,
    ): Disposable;
  };
  cleanup(fn: Disposable): void;
}
export interface Extension {
  manifest: Manifest;
  activate(ctx: ExtensionContext): void | Disposable;
}
