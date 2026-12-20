import type { Extension } from "@prism-rover/extension-api";
export default {
  manifest: {
    id: "demo",
    name: "Workspace badge",
    version: "1.0.0",
    engines: { rover: "^1.0.0" },
    activationEvents: ["onStartup"],
  },
  activate(ctx) {
    ctx.views.register({
      id: "demo.badge",
      location: "status",
      when: (f) => !!f.workspace,
      component: ({ api }) => <small>{api.workspace?.kind}</small>,
    });
  },
} satisfies Extension;
