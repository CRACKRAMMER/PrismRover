import { lazy } from "react";
import type { Extension } from "@prism-rover/extension-api";
import { parseDraft, version } from "./board.logic";

// Trusted adapter only. All data and changes pass through the separately
// verified host service. This module never executes an installed script.
export default {
  manifest: {
    id: "bi",
    name: "BI Harness",
    version: "1.0.0",
    engines: { rover: "^1.5.0" },
    activationEvents: ["onFileType:bihx", "onStartup"],
    surfaces: ["desktop"],
  },
  activate(ctx) {
    ctx.context.register("bi.selection", (_, refs) =>
      refs.length === 1 ? refs[0] : { references: [...refs] },
    );
    ctx.views.register({
      id: "bi.reference",
      location: "reference",
      component: lazy(() => import("./Selection")),
    });
    ctx.documents.registerEditor({
      id: "bi.board",
      extensions: [".bihx"],
      preferredLayout: "wide",
      component: lazy(() => import("./Board")),
      async discard(api, path, data) {
        const draft = parseDraft(data);
        if (!draft || draft.pending)
          throw Error(
            api.language === "zh"
              ? "请先核对看板上的更改"
              : "Verify the board state first.",
          );
        if (draft.remote)
          await api.call("bi.discard", { path, ...version(draft) });
      },
    });
  },
} satisfies Extension;
