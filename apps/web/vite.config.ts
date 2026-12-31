import tailwindcss from "@tailwindcss/vite";
import react from "@vitejs/plugin-react";
import { defineConfig } from "vite";

const apiTarget = process.env.VITE_API_URL ?? "http://localhost:4000";
const s3Endpoint = process.env.S3_ENDPOINT ?? "http://localhost:9000";
let s3Origin = "http://localhost:9000";
try {
  s3Origin = new URL(s3Endpoint).origin;
} catch {
  s3Origin = "http://localhost:9000";
}

const commonSecurityHeaders = {
  "X-Content-Type-Options": "nosniff",
  "X-Frame-Options": "DENY",
  "Referrer-Policy": "no-referrer",
};

const previewCsp = [
  "default-src 'self'",
  "script-src 'self'",
  "style-src 'self' 'unsafe-inline'",
  "font-src 'self' data:",
  `img-src 'self' data: blob: ${s3Origin}`,
  `connect-src 'self' ${s3Origin}`,
  "object-src 'none'",
  "frame-ancestors 'none'",
  "base-uri 'self'",
  "form-action 'self'",
].join("; ");

export default defineConfig({
  plugins: [react(), tailwindcss()],
  server: {
    host: true,
    port: 3000,
    headers: {
      ...commonSecurityHeaders,
      // Keep 'unsafe-inline' in Vite dev only so React HMR script preamble is not blocked.
      "Content-Security-Policy": previewCsp.replace(
        "script-src 'self'",
        "script-src 'self' 'unsafe-inline'"
      ),
    },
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
    headers: {
      ...commonSecurityHeaders,
      "Content-Security-Policy": previewCsp,
    },
    proxy: {
      "/v1": {
        target: apiTarget,
        changeOrigin: false,
        xfwd: true,
      },
    },
  },
});
