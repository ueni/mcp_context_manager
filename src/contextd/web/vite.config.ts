import { defineConfig } from "vitest/config";
import tailwind from "@tailwindcss/vite";
export default defineConfig({
  base: "/ui/",
  plugins: [tailwind()],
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
