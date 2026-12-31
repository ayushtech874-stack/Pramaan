import { defineConfig } from "@playwright/test";

const TEST_APP_PASSWORD =
  process.env.TEST_PRAMAAN_APP_PASSWORD ?? "pramaan_app_test_pw";
const TEST_DB_URL =
  process.env.TEST_DATABASE_URL ??
  `postgres://pramaan_app:${encodeURIComponent(TEST_APP_PASSWORD)}@localhost:5433/pramaan_test`;

export default defineConfig({
  testDir: "./e2e",
  fullyParallel: false,
  workers: 1,
  timeout: 60_000,
  globalSetup: "./e2e/global-setup.ts",
  use: {
    baseURL: "http://localhost:3100",
    headless: true,
    acceptDownloads: true,
  },
  webServer: [
    {
      command: "npx tsx apps/api/src/server.ts",
      url: "http://127.0.0.1:4100/v1/health",
      reuseExistingServer: false,
      timeout: 30_000,
      env: {
        ...process.env,
        PORT: "4100",
        NODE_ENV: "test",
        DATABASE_URL: TEST_DB_URL,
        JWT_ACCESS_SECRET: "playwright-e2e-test-only-jwt-secret-32chars",
        CORS_ORIGIN: "http://localhost:3100",
        COOKIE_SECURE: "false",
        TRUST_PROXY: "1",
        REDIS_URL: process.env.REDIS_URL ?? "redis://localhost:6379",
        EXTRACT_BILL_QUEUE_NAME: "extract-bill-e2e",
        S3_ENDPOINT: process.env.S3_ENDPOINT ?? "http://localhost:9000",
        S3_BUCKET: "pramaan-bills",
        S3_ACCESS_KEY: process.env.S3_ACCESS_KEY ?? "rustfsadmin",
        S3_SECRET_KEY: process.env.S3_SECRET_KEY ?? "rustfsadmin",
      },
    },
    {
      command: "npm run preview --workspace=@pramaan/web -- --port 3100 --strictPort",
      url: "http://localhost:3100",
      reuseExistingServer: false,
      timeout: 30_000,
      env: {
        ...process.env,
        VITE_API_URL: "http://127.0.0.1:4100",
        S3_ENDPOINT: process.env.S3_ENDPOINT ?? "http://localhost:9000",
      },
    },
  ],
});
