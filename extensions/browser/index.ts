import type { Extension } from "@prism-rover/extension-api";
export default {
  manifest: {
    id: "core.browser",
    name: "Browser",
    version: "1.0.0",
    engines: { rover: "^1.0.0" },
    activationEvents: ["onCommand:core.browser.open"],
    commands: [{ id: "core.browser.open", title: "Browser" }],
  },
  activate(ctx) {
    ctx.commands.register("core.browser.open", (api) => api.browser());
  },
} satisfies Extension;
