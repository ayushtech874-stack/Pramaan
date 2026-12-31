import cookieParser from "cookie-parser";
import express, { type NextFunction, type Request, type Response } from "express";
import helmet from "helmet";
import type pg from "pg";
import type { AppConfig } from "./config/env.js";
import { createAccountRouter } from "./modules/account/routes.js";
import {
  createAuthRouter,
  type AuthRateLimitOptions,
} from "./modules/auth/routes.js";
import type { BillJobQueue } from "./modules/bills/queue.js";
import {
  createBillsRouter,
  type BillsRateLimitOptions,
} from "./modules/bills/routes.js";
import { createMembersRouter } from "./modules/members/routes.js";
import { createCatalogueRouter } from "./modules/catalogue/routes.js";
import {
  createReportsRouter,
  type ExportRateLimitOptions,
} from "./modules/reports/routes.js";
import type { StorageProvider } from "./storage/provider.js";

export interface CreateAppOptions {
  pool?: pg.Pool;
  config?: AppConfig;
  storage?: StorageProvider;
  jobQueue?: BillJobQueue;
  authRateLimit?: AuthRateLimitOptions;
  uploadRateLimit?: BillsRateLimitOptions;
  exportRateLimit?: ExportRateLimitOptions;
}

/**
 * Creates the Express 5 application instance for the Pramaan API.
 */
export function createApp(options: CreateAppOptions = {}) {
  const app = express();
  app.disable("x-powered-by");

  // Only trust X-Forwarded-For when explicitly behind a known proxy (TRUST_PROXY > 0).
  if (options.config && options.config.trustProxy > 0) {
    app.set("trust proxy", options.config.trustProxy);
  }

  let s3Origin: string | null = null;
  if (options.config?.s3Endpoint) {
    try {
      s3Origin = new URL(options.config.s3Endpoint).origin;
    } catch {
      s3Origin = null;
    }
  }

  app.use(
    helmet({
      contentSecurityPolicy: {
        directives: {
          defaultSrc: ["'self'"],
          scriptSrc: ["'self'"],
          styleSrc: ["'self'", "'unsafe-inline'"],
          fontSrc: ["'self'", "data:"],
          imgSrc: [
            "'self'",
            "data:",
            "blob:",
            ...(s3Origin ? [s3Origin] : []),
          ],
          connectSrc: ["'self'", ...(s3Origin ? [s3Origin] : [])],
          objectSrc: ["'none'"],
          frameAncestors: ["'none'"],
          baseUri: ["'self'"],
          formAction: ["'self'"],
          upgradeInsecureRequests: options.config?.cookieSecure ? [] : null,
        },
      },
      frameguard: { action: "deny" },
      referrerPolicy: { policy: "no-referrer" },
      crossOriginResourcePolicy: { policy: "same-site" },
      crossOriginEmbedderPolicy: false,
      strictTransportSecurity: options.config?.cookieSecure
        ? { maxAge: 15552000, includeSubDomains: true }
        : false,
    })
  );

  app.use(express.json({ limit: "1mb" }));
  app.use(cookieParser());

  app.get("/v1/health", (_req, res) => {
    res.json({ status: "ok", service: "pramaan-api" });
  });

  if (options.pool && options.config) {
    app.use(
      "/v1/auth",
      createAuthRouter(options.pool, options.config, options.authRateLimit)
    );
    app.use("/v1/members", createMembersRouter(options.pool, options.config));
    app.use(
      "/v1/account",
      createAccountRouter(options.pool, options.config, options.authRateLimit)
    );
    app.use("/v1", createCatalogueRouter({ pool: options.pool, config: options.config }));
    app.use(
      "/v1",
      createReportsRouter({
        pool: options.pool,
        config: options.config,
        exportRateLimit: options.exportRateLimit,
      })
    );
    if (options.storage && options.jobQueue) {
      app.use(
        "/v1/bills",
        createBillsRouter({
          pool: options.pool,
          config: options.config,
          storage: options.storage,
          jobQueue: options.jobQueue,
          uploadRateLimit: options.uploadRateLimit,
          exportRateLimit: options.exportRateLimit,
        })
      );
    }
  }

  // Handle body-parser errors (malformed JSON -> 400, oversized body -> 413)
  // and fall back to generic 500 without leaking stack traces or internals
  app.use((err: unknown, _req: Request, res: Response, _next: NextFunction) => {
    const bodyErr = err as { type?: string; status?: number; statusCode?: number };
    if (bodyErr.type === "entity.parse.failed" || bodyErr.status === 400) {
      res.status(400).json({ error: "Invalid JSON payload" });
      return;
    }
    if (bodyErr.type === "entity.too.large" || bodyErr.status === 413) {
      res.status(413).json({ error: "Request body too large" });
      return;
    }
    console.error("Unhandled API error:", err instanceof Error ? err.message : err);
    res.status(500).json({ error: "Internal server error" });
  });

  return app;
}
