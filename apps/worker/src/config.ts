import { z } from "zod";

const WorkerEnvSchema = z.object({
  NODE_ENV: z
    .enum(["development", "test", "production"])
    .default("development"),
  DATABASE_URL: z.string().min(1, "DATABASE_URL is required"),
  REDIS_URL: z.string().min(1).default("redis://localhost:6379"),
  EXTRACT_BILL_QUEUE_NAME: z.string().min(1).default("extract-bill"),
  S3_ENDPOINT: z.string().url().default("http://localhost:9000"),
  S3_REGION: z.string().min(1).default("us-east-1"),
  S3_BUCKET: z.string().min(1).default("pramaan-bills"),
  S3_ACCESS_KEY: z.string().min(1).default("rustfsadmin"),
  S3_SECRET_KEY: z.string().min(1).default("rustfsadmin"),
  GEMINI_DEMO_SYNTHETIC_ONLY: z
    .enum(["true", "false"])
    .default("false")
    .transform((v) => v === "true"),
  GEMINI_API_KEY: z.string().optional(),
  GEMINI_MODEL: z
    .enum(["gemini-3.5-flash-lite", "gemini-3.8-flash"])
    .default("gemini-3.5-flash-lite"),
  GEMINI_DAILY_CALL_CAP: z.coerce.number().int().positive().default(20),
});

export type WorkerConfig = z.infer<typeof WorkerEnvSchema>;

/**
 * Validates worker environment variables at startup.
 * Refuses to start in Phase 3/7 mock or demo mode when NODE_ENV=production.
 */
export function loadWorkerConfig(
  env: NodeJS.ProcessEnv = process.env
): WorkerConfig {
  const parsed = WorkerEnvSchema.parse(env);
  if (parsed.NODE_ENV === "production") {
    throw new Error(
      "Worker cannot start in mock mode (or synthetic demo mode) when NODE_ENV=production"
    );
  }
  return parsed;
}
