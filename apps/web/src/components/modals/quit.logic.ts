import type { InterfacePreferences } from "@/store/interfacePreferences.logic";

// Close requests can be mapped to hiding. Explicit Quit must never be
// translated to Hide, even when the tray preference is enabled.
export function closeIntent(fromWindow:boolean, preference:InterfacePreferences["closeWindow"], work:boolean){
  if(!fromWindow)return work?"review":"quit";
  if(preference==="ask")return "review";
  return preference==="tray" || work ? "hide":"quit";
}

/** Close the client, shut down the known instance through authenticated RPC,
 * or explicitly terminate a verified process after a failed RPC. Never
 * escalate silently between those operations. */
export function exitAction(
  state: {
    nodeId?: string;
    instance?: string;
    busy?: boolean;
    remote?: boolean;
    failed?: boolean;
  },
  force: boolean,
  saving: boolean,
) {
  if (saving) throw new Error("File save in progress");
  const { nodeId, instance } = state;
  if (!force && (state.failed || state.remote || state.busy)) {
    return { kind: "close" } as const;
  }
  if (instance && state.failed && force)
    return { kind: "terminate", instance } as const;
  if (instance && nodeId)
    return { kind: "rpc", nodeId, instance, force } as const;
  if (force) throw new Error("No confirmed local host");
  return { kind: "close" } as const;
}
