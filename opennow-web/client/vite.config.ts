import { defineConfig } from "vite";
import react from "@vitejs/plugin-react";

export default defineConfig({
  base: "./",
  envDir: "../",
  plugins: [react()],
  server: {
    host: "127.0.0.1",
    port: 6767,
    strictPort: true,
  },
  build: {
    rollupOptions: {
      output: {
        manualChunks(id) {
          if (id.includes("/node_modules/@supabase/")) return "supabase";
        },
      },
    },
  },
  test: {
    environment: "node",
  },
});
