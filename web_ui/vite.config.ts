import { defineConfig } from "vite";
import { fileURLToPath } from "node:url";

const root = fileURLToPath(new URL(".", import.meta.url));

export default defineConfig({
  root,
  publicDir: "public",
  worker: { format: "es" },
  build: { outDir: fileURLToPath(new URL("../dist", import.meta.url)), emptyOutDir: true, chunkSizeWarningLimit: 1500 },
  server: { host: "127.0.0.1", port: 8797, fs: { allow: [fileURLToPath(new URL("..", import.meta.url))] } },
});
