// Settings is a single surface. Shortcuts, deep links and the back button all
// consult its active editor before changing pages. Never persist this callback.
type Gate = (proceed: () => void) => void;
let guard: Gate | undefined;
let unsaved: (() => boolean) | undefined;
export const settingsHaveChanges = () => !!unsaved?.();
export function installSettingsGuard(next: Gate, dirty?: () => boolean) {
  unsaved = dirty;
  guard = next;
  return () => {
    if (guard === next) {
      guard = undefined;
      unsaved = undefined;
    }
  };
}
export function leaveSettings(proceed: () => void) {
  if (guard) guard(proceed);
  else proceed();
}
