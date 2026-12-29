import { createApp } from "./app.js";
import { loadConfig } from "./config/env.js";
import { createAppPool } from "./db/pool.js";
import { BullMqBillJobQueue } from "./modules/bills/queue.js";
import { S3StorageProvider } from "./storage/provider.js";

const config = loadConfig();
const pool = createAppPool(config.databaseUrl);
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
