import pg from "pg";
import { z } from "zod";
import { S3WorkerStorageProvider } from "./storage.js";
import { FileSweeper } from "./sweeper.js";

const SweeperEnvSchema = z.object({
  SWEEPER_DATABASE_URL: z.string().min(1),
  S3_ENDPOINT: z.string().url().default("http://localhost:9000"),
  S3_REGION: z.string().min(1).default("us-east-1"),
  S3_BUCKET: z.string().min(1).default("pramaan-bills"),
  S3_ACCESS_KEY: z.string().min(1).default("rustfsadmin"),
  S3_SECRET_KEY: z.string().min(1).default("rustfsadmin"),
});

const env = SweeperEnvSchema.parse(process.env);
const sweeperPool = new pg.Pool({ connectionString: env.SWEEPER_DATABASE_URL });
const storage = new S3WorkerStorageProvider({
  endpoint: env.S3_ENDPOINT,
  region: env.S3_REGION,
  bucket: env.S3_BUCKET,
  accessKeyId: env.S3_ACCESS_KEY,
  secretAccessKey: env.S3_SECRET_KEY,
});

const sweeper = new FileSweeper(sweeperPool, storage);

async function runSweep() {
  const pending = await sweeper.sweepPendingDeletions();
  const orphans = await sweeper.sweepOrphanedObjects();
  console.log(
    `Sweep complete: pending(deleted=${pending.deleted}, failed=${pending.failed}), orphans(checked=${orphans.checked}, deleted=${orphans.deleted})`
  );
}

runSweep().catch((err) => {
  console.error("Initial sweep failed:", err instanceof Error ? err.message : err);
});

const timer = setInterval(() => {
  runSweep().catch((err) => {
    console.error("Sweep error:", err instanceof Error ? err.message : err);
  });
}, 60_000);

async function shutdown() {
  clearInterval(timer);
  await storage.close();
  await sweeperPool.end();
  process.exit(0);
}

process.on("SIGINT", shutdown);
process.on("SIGTERM", shutdown);
