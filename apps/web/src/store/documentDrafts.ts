import { LocalDrafts } from "./persistent";
import { WindowDrafts, claim, ownsDraft } from "./windowDrafts";
import type { Draft } from "./documents";

const marker = "window-file-v1";
export function belongsToFile(id: string, key: string) {
  return ownsDraft(marker, id, key);
}

export class DocumentDrafts extends WindowDrafts<Draft> {
  constructor(acquire = (key: string) => claim("rover.file." + key)) {
    super(
      new LocalDrafts<Draft>(
        "files",
        (v) => typeof v.content === "string" && typeof v.original === "string",
      ),
      marker,
      (id) => "prism.rover.window." + id,
      acquire,
    );
  }
  // Reserved for an explicit, new continuity copy.
  tryPersist(id: string, value: Draft) {
    return this.tryNew(id, value);
  }
}
