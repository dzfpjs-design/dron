import { defineConfig } from "vite";

export default defineConfig({
  base: "/",
  publicDir: "public",
  build: {
    outDir: "dist",
    emptyOutDir: false,
    sourcemap: false,
  },
  server: {
    host: "127.0.0.1",
    port: 47321,
    strictPort: true,
  },
});
