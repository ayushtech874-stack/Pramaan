import { z } from "zod";

const EnvSchema = z.object({
  PORT: z.coerce.number().int().positive().default(4000),
  NODE_ENV: z
    .enum(["development", "test", "production"])
    .default("development"),
  CORS_ORIGIN: z.string().url().default("http://localhost:3000"),
  DATABASE_URL: z.string().min(1, "DATABASE_URL is required"),
  JWT_ACCESS_SECRET: z
    .string()
    .min(32, "JWT_ACCESS_SECRET must be at least 32 characters"),
  JWT_ACCESS_TTL_SECONDS: z.coerce.number().int().positive().default(900),
  REFRESH_TOKEN_TTL_DAYS: z.coerce.number().int().positive().default(30),
  COOKIE_SECURE: z
    .enum(["true", "false"])
    .optional(),
  TRUST_PROXY: z.coerce.number().int().min(0).max(5).default(0),
  REDIS_URL: z.string().min(1).default("redis://localhost:6379"),
  S3_ENDPOINT: z.string().url().default("http://localhost:9000"),
  S3_REGION: z.string().min(1).default("us-east-1"),
  S3_BUCKET: z.string().min(1).default("pramaan-bills"),
  S3_ACCESS_KEY: z.string().min(1).optional(),
  S3_SECRET_KEY: z.string().min(1).optional(),
});

export interface AppConfig {
  port: number;
  nodeEnv: "development" | "test" | "production";
  corsOrigin: string;
  databaseUrl: string;
  jwtAccessSecret: string;
  jwtAccessTtlSeconds: number;
  refreshTokenTtlDays: number;
  cookieSecure: boolean;
  trustProxy: number;
  redisUrl: string;
  s3Endpoint: string;
  s3Region: string;
  s3Bucket: string;
  s3AccessKey: string;
  s3SecretKey: string;
}

const DEFAULT_S3_CREDENTIALS = new Set(["rustfsadmin", "minioadmin"]);

/**
 * Validates required environment variables at startup.
 * Fails immediately if `JWT_ACCESS_SECRET` or `DATABASE_URL` is missing,
 * or if production starts with insecure cookies or missing/default storage credentials.
 */
export function loadConfig(env: NodeJS.ProcessEnv = process.env): AppConfig {
  const parsed = EnvSchema.parse(env);
  const cookieSecure =
    parsed.COOKIE_SECURE !== undefined
      ? parsed.COOKIE_SECURE === "true"
      : parsed.NODE_ENV === "production";

  if (parsed.NODE_ENV === "production" && !cookieSecure) {
    throw new Error("COOKIE_SECURE cannot be false when NODE_ENV=production");
  }

  const s3AccessKey = parsed.S3_ACCESS_KEY;
  const s3SecretKey = parsed.S3_SECRET_KEY;

  if (parsed.NODE_ENV === "production") {
    if (
      !s3AccessKey ||
      !s3SecretKey ||
      DEFAULT_S3_CREDENTIALS.has(s3AccessKey) ||
      DEFAULT_S3_CREDENTIALS.has(s3SecretKey) ||
      s3AccessKey.startsWith("replace-with") ||
      s3SecretKey.startsWith("replace-with")
    ) {
      throw new Error(
        "S3_ACCESS_KEY and S3_SECRET_KEY must be set to non-default credentials when NODE_ENV=production"
      );
    }
  }

  return {
    port: parsed.PORT,
    nodeEnv: parsed.NODE_ENV,
    corsOrigin: parsed.CORS_ORIGIN,
    databaseUrl: parsed.DATABASE_URL,
    jwtAccessSecret: parsed.JWT_ACCESS_SECRET,
    jwtAccessTtlSeconds: parsed.JWT_ACCESS_TTL_SECONDS,
    refreshTokenTtlDays: parsed.REFRESH_TOKEN_TTL_DAYS,
    cookieSecure,
    trustProxy: parsed.TRUST_PROXY,
    redisUrl: parsed.REDIS_URL,
    s3Endpoint: parsed.S3_ENDPOINT,
    s3Region: parsed.S3_REGION,
    s3Bucket: parsed.S3_BUCKET,
    s3AccessKey: s3AccessKey ?? "rustfsadmin",
    s3SecretKey: s3SecretKey ?? "rustfsadmin",
  };
}
