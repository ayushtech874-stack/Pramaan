import path from "node:path";
import { fileURLToPath } from "node:url";
import { assertNoPendingMigrations } from "@pramaan/shared";
import { Queue, Worker } from "bullmq";
import { Redis } from "ioredis";
import pg from "pg";
import { loadWorkerConfig } from "./config.js";
import {
  RedisDailyCallLimiter,
  isLiveGeminiPermitted,
  type SyntheticGeminiGateConfig,
} from "./gemini-gate.js";
import { processExtractBillJob, type ExtractBillJobData } from "./processor.js";
import { S3WorkerStorageProvider } from "./storage.js";
import {
  enqueueExtractBillIdempotent,
  recoverStuckBills,
} from "./stuck-jobs.js";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const MIGRATIONS_DIR = path.resolve(__dirname, "../../api/migrations");

async function main() {
  const env = loadWorkerConfig();
  const pool = new pg.Pool({ connectionString: env.DATABASE_URL });

  try {
    await assertNoPendingMigrations(pool, MIGRATIONS_DIR, "Pramaan worker");
  } catch (err) {
    console.error(err instanceof Error ? err.message : String(err));
    await pool.end();
    process.exit(1);
  }

  const storage = new S3WorkerStorageProvider({
    endpoint: env.S3_ENDPOINT,
    region: env.S3_REGION,
    bucket: env.S3_BUCKET,
    accessKeyId: env.S3_ACCESS_KEY,
    secretAccessKey: env.S3_SECRET_KEY,
  });

  const queueConn = new Redis(env.REDIS_URL, { maxRetriesPerRequest: null });
  const workerConn = new Redis(env.REDIS_URL, { maxRetriesPerRequest: null });

  const geminiGate: SyntheticGeminiGateConfig = {
    nodeEnv: env.NODE_ENV,
    enableSyntheticGemini: env.GEMINI_DEMO_SYNTHETIC_ONLY,
    apiKey: env.GEMINI_API_KEY,
    model: env.GEMINI_MODEL,
    dailyCallCap: env.GEMINI_DAILY_CALL_CAP,
    limiter: new RedisDailyCallLimiter(queueConn),
  };

  const queue = new Queue<ExtractBillJobData>(env.EXTRACT_BILL_QUEUE_NAME, {
    connection: queueConn,
  });

  const worker = new Worker<ExtractBillJobData>(
    env.EXTRACT_BILL_QUEUE_NAME,
    async (job) => {
      return processExtractBillJob({ pool, storage, data: job.data, geminiGate });
    },
    { connection: workerConn, concurrency: 3 }
  );

  worker.on("failed", (job, err) => {
    console.error(`Job ${job?.id} failed:`, err.message);
  });

  const stuckTimer = setInterval(() => {
    recoverStuckBills(pool, (data) =>
      enqueueExtractBillIdempotent(queue, data)
    ).catch((err) => {
      console.error("Stuck bill recovery error:", err instanceof Error ? err.message : err);
    });
  }, 60_000);

  console.log(
    `Pramaan worker listening on queue '${env.EXTRACT_BILL_QUEUE_NAME}' (${
      isLiveGeminiPermitted(geminiGate)
        ? `synthetic-allowlist Gemini demo mode: ${geminiGate.model}, cap ${geminiGate.dailyCallCap}/day`
        : "MOCK mode"
    })`
  );

  async function shutdown() {
    clearInterval(stuckTimer);
    await worker.close();
    await queue.close();
    await workerConn.quit();
    await queueConn.quit();
    await storage.close();
    await pool.end();
    process.exit(0);
  }

  process.on("SIGINT", shutdown);
  process.on("SIGTERM", shutdown);
}

void main();
