import path from "node:path";
import { fileURLToPath } from "node:url";
import { assertNoPendingMigrations } from "@pramaan/shared";
import { createApp } from "./app.js";
import { loadConfig } from "./config/env.js";
import { createAppPool } from "./db/pool.js";
import { BullMqBillJobQueue } from "./modules/bills/queue.js";
import { S3StorageProvider } from "./storage/provider.js";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const MIGRATIONS_DIR = path.resolve(__dirname, "../migrations");

async function main() {
  const config = loadConfig();
  const pool = createAppPool(config.databaseUrl);

  try {
    await assertNoPendingMigrations(pool, MIGRATIONS_DIR, "Pramaan API");
  } catch (err) {
    console.error(err instanceof Error ? err.message : String(err));
    await pool.end();
    process.exit(1);
  }

  const storage = new S3StorageProvider({
    endpoint: config.s3Endpoint,
    region: config.s3Region,
    bucket: config.s3Bucket,
    accessKeyId: config.s3AccessKey,
    secretAccessKey: config.s3SecretKey,
  });
  const jobQueue = new BullMqBillJobQueue(config.redisUrl);

  storage.ensureBucket().catch((err) => {
    console.error("Failed to ensure storage bucket:", err instanceof Error ? err.message : err);
  });

  const app = createApp({ pool, config, storage, jobQueue });

  app.listen(config.port, () => {
    console.log(`Pramaan API listening on port ${config.port}`);
  });
}

void main();
