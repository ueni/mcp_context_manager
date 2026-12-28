import { defineConfig } from "vitest/config";
import type { Plugin } from "vite";
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import tailwind from "@tailwindcss/vite";
// Record the package-lock paths of code that survives bundling, plus CSS/font inputs.
function bundledPackages(): Plugin {
  return {
    name: "bundled-packages",
    generateBundle(_options, bundle) {
      const packages = new Set<string>();
      const fonts = new Set<string>();
      const packagePath = (id: string) => {
        const start = id.indexOf("/node_modules/");
        if (start < 0 && !id.startsWith("node_modules/")) return;
        const relative = id.slice(start < 0 ? 0 : start + 1);
        const match = relative.match(/^node_modules\/(?:(?:@[^/]+\/)?[^/]+\/node_modules\/)*(?:@[^/]+\/)?[^/]+/);
        return match?.[0];
      };
      for (const asset of Object.values(bundle)) {
        if (asset.type === "chunk") {
          for (const [id, module] of Object.entries(asset.modules)) {
            if (module.renderedLength > 0) {
              const path = packagePath(id);
              if (path) packages.add(path);
              // Vite ships its own module-preload polyfill and CommonJS helper
              // as virtual modules, with their notices in Vite's licence file.
              else if (id.startsWith("\0vite/") || id === "\0commonjsHelpers.js") {
                packages.add("node_modules/vite");
              }
            }
          }
        } else if (asset.fileName.endsWith(".woff2")) {
          const path = asset.originalFileNames.map(packagePath).find(Boolean);
          if (!path) throw new Error(`Unknown font source: ${asset.fileName}`);
          fonts.add(path);
        } else if (asset.fileName.endsWith(".css")) {
          // style.css imports Tailwind's theme and preflight styles.
          packages.add("node_modules/tailwindcss");
        }
      }
      this.emitFile({
        type: "asset",
        fileName: "bundled-packages.json",
        source: JSON.stringify({
          lockSha256: createHash("sha256").update(readFileSync("package-lock.json")).digest("hex"),
          packages: [...packages].sort(),
          fonts: [...fonts].sort(),
        }, null, 2) + "\n",
      });
    },
  };
}

export default defineConfig({
  base: "/ui/",
  plugins: [tailwind(), bundledPackages()],
  build: {
    sourcemap: false,
    rollupOptions: {
      output: {
        entryFileNames: "app.js",
        chunkFileNames: "[name].js",
        assetFileNames: "[name][extname]",
      },
    },
  },
  test: { environment: "jsdom", globals: false },
});
