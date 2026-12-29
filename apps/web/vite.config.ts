import tailwindcss from "@tailwindcss/vite";
import react from "@vitejs/plugin-react";
import { defineConfig } from "vite";

const apiTarget = process.env.VITE_API_URL ?? "http://localhost:4000";

export default defineConfig({
  plugins: [react(), tailwindcss()],
  server: {
    host: true,
    port: 3000,
    proxy: {
      "/v1": {
        target: apiTarget,
        changeOrigin: false,
        xfwd: true,
      },
    },
  },
  preview: {
    host: true,
    port: 3000,
    proxy: {
      "/v1": {
        target: apiTarget,
        changeOrigin: false,
        xfwd: true,
      },
    },
  },
});
