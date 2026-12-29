import {lazy,Suspense} from "react";
const PtyPanel=lazy(()=>import("../inspector/PtyPanel").then(m=>({default:m.PtyPanel})));

/** Both shells share PTY views, controls, split focus and command review. */
export function ThreadTerminalDrawer({ worktreeId }: { worktreeId?: string }) {
  return <Suspense fallback={<div aria-busy="true"/>}><PtyPanel folderId={worktreeId}/></Suspense>;
}
