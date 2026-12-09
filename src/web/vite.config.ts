import { defineConfig } from "vite";
import react from "@vitejs/plugin-react";
import { compressAssets } from "./build-assets.mjs";

export default defineConfig({
  plugins: [react(), compressAssets()],
  server: {
    host: "127.0.0.1",
    proxy: { "/api": "http://127.0.0.1:8765" },
    fs: {
      allow: [".", "../samaya/composer/command-registry.json"],
    },
  },
  build: {
    outDir: "dist",
    emptyOutDir: true,
    rolldownOptions: {
      output: {
        codeSplitting: {
          groups: [
            {
              name: "react",
              tags: ["$initial"],
              test: /[\\/]node_modules[\\/](?:react(?:-dom)?|scheduler)[\\/]/,
              priority: 30,
            },
            {
              name: "composer",
              tags: ["$initial"],
              test: /[\\/]src[\\/](?:Composer[^/]*|composer-[^/]*|ModelSelector\.[^/]+)$/,
              priority: 20,
            },
            {
              name: "conversation",
              tags: ["$initial"],
              test: /[\\/]src[\\/](?:ExecutionHistory|HistoryPagination|ReadingSurface|UserMessage|PlanActions)\.[^/]+$/,
              priority: 10,
            },
          ],
        },
      },
    },
  },
});
