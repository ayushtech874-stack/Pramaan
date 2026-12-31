import { execFileSync } from "node:child_process";

export default async function globalSetup() {
  const adminUrl =
    process.env.TEST_DATABASE_ADMIN_URL ??
    "postgres://postgres:postgres@localhost:5433/pramaan_test";
  const dbName = new URL(adminUrl).pathname.replace(/^\//, "");
  if (!dbName.endsWith("_test")) {
    throw new Error(`Refusing E2E migration against non-test database "${dbName}"`);
  }
  const appPassword =
    process.env.TEST_PRAMAAN_APP_PASSWORD ?? "pramaan_app_test_pw";

  execFileSync(
    process.execPath,
    ["--import", "tsx", "apps/api/src/db/migrate.ts"],
    {
      stdio: "inherit",
      env: {
        ...process.env,
        DATABASE_ADMIN_URL: adminUrl,
        PRAMAAN_APP_PASSWORD: appPassword,
      },
    }
  );
}
