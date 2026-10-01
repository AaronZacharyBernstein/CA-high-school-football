import tailwindcss from "@tailwindcss/vite";
import react from "@vitejs/plugin-react";
import { defineConfig } from "vite";
import { logosPlugin } from "../scripts/logos.mjs";

export default defineConfig({
  // logosPlugin: the virtual:logos manifest, and cahsfb-logos/ copied byte
  // for byte into dist/logos.
  plugins: [react(), tailwindcss(), logosPlugin()],
  build: { outDir: "dist" },
  server: {
    proxy: {
      "/api": "http://127.0.0.1:8787",
      "/admin": "http://127.0.0.1:8787",
    },
  },
});
