/// <reference types="vitest/config" />
import { fileURLToPath, URL } from "node:url";
import { defineConfig, type Plugin } from "vite";
import { readFileSync, readdirSync } from "node:fs";
import { dirname, join } from "node:path";
import { createRequire } from "node:module";

// PDF.js uses fixed relative names for CMaps, fallback fonts and codecs.
// Resolve beside the viewer so production and native builds keep the exact version.
// Keep the original 1.1.0 archive intact. Replace its bundled worker as well
// as the parser, so dev and production cannot load different PDF.js versions.
function pdfWorker(): Plugin {
  return {
    name: "rover-pdf-worker",
    enforce: "pre",
    transform(code, id) {
      if (
        !id
          .replaceAll("\\", "/")
          .endsWith("/@crackrammer/prism-design-pdf-viewer/dist/index.js")
      )
        return;
      const old = 'new URL("./pdf.worker.min.mjs", import.meta.url).href';
      if (!code.includes(old))
        this.error(
          "Check PDF viewer worker integration after updating PrismDesign",
        );
      return (
        'import roverPdfWorker from "pdfjs-dist/legacy/build/pdf.worker.min.mjs?url";\n' +
        code.replace(old, "roverPdfWorker")
      );
    },
  };
}
function pdfResources(): Plugin {
  return {
    name: "rover-pdf-resources",
    apply: "build",
    generateBundle() {
      const viewer = import.meta.resolve(
        "@crackrammer/prism-design-pdf-viewer",
      );
      const root = dirname(
        createRequire(viewer).resolve("pdfjs-dist/package.json"),
      );
      for (const dir of ["cmaps", "standard_fonts", "wasm"]) {
        for (const name of readdirSync(join(root, dir))) {
          this.emitFile({
            type: "asset",
            fileName: "pdf-assets/" + dir + "/" + name,
            source: readFileSync(join(root, dir, name)),
          });
        }
      }
    },
  };
}
import react from "@vitejs/plugin-react";
import tailwindcss from "@tailwindcss/vite";

// proverd default port (packages/protocol DEFAULT_DAEMON_PORT = 7420)
const DAEMON = process.env.PROVERD_URL ?? "http://127.0.0.1:7420";

// Tauri embeds these files during compilation. Keep Vite's build lock per
// output so different targets can run together, but duplicate builds cannot.
const nativeOutputCache: Plugin = {
  name: "rover-native-output-cache",
  apply: "build",
  config({ build }) {
    const out = build?.outDir;
    if (out === "dist-desktop" || out === "dist-android") {
      return { cacheDir: `node_modules/.vite-${out}` };
    }
  },
};

export default defineConfig({
  test: { setupFiles: ["./test/no-host-storage.ts"] },
  optimizeDeps: { exclude: ["@crackrammer/prism-design-pdf-viewer"] },
  plugins: [
    pdfWorker(),
    nativeOutputCache,
    react(),
    tailwindcss(),
    pdfResources(),
  ],
  resolve: {
    alias: {
      "@prism-rover/extension-api": fileURLToPath(new URL("../../packages/extension-api/index.ts", import.meta.url)),
      "@prism-rover/extension-host": fileURLToPath(new URL("../../packages/extension-host/index.ts", import.meta.url)),
      "@prism-rover/protocol": fileURLToPath(
        new URL("../../packages/protocol/schema.ts", import.meta.url),
      ),
      "@": fileURLToPath(new URL("./src", import.meta.url)),
    },
  },
  server: {
    port: 5173,
    proxy: {
      "/ws": { target: DAEMON.replace(/^http/, "ws"), ws: true },
    },
  },
  build: {
    target: "es2022",
    license: { fileName: "third-party-licenses.txt" },
    outDir: "dist",
    emptyOutDir: true,
    chunkSizeWarningLimit: 700,
    rollupOptions: {
      output: {
        manualChunks(id) {
          if (!id.includes("node_modules")) return undefined;
          if (
            id.includes("/react/") ||
            id.includes("/react-dom/") ||
            id.includes("/scheduler/") ||
            id.includes("/zustand/")
          ) {
            return "vendor-react";
          }
          if (
            id.includes("/react-markdown/") ||
            id.includes("/remark-") ||
            id.includes("/rehype-") ||
            id.includes("/unified/") ||
            id.includes("/micromark") ||
            id.includes("/mdast") ||
            id.includes("/hast") ||
            id.includes("/vfile")
          ) {
            return "vendor-markdown";
          }
          if (id.includes("/@tiptap/") || id.includes("/prosemirror-")) {
            return "vendor-tiptap";
          }
          if (id.includes("/@crackrammer/prism-design-react/")) {
            return "vendor-prism-ui";
          }
          if (id.includes("/lucide-react/")) {
            return "vendor-icons";
          }
          return undefined;
        },
      },
    },
  },
});
