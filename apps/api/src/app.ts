import cookieParser from "cookie-parser";
import express, { type NextFunction, type Request, type Response } from "express";
import type pg from "pg";
import type { AppConfig } from "./config/env.js";
import { createAccountRouter } from "./modules/account/routes.js";
import {
  createAuthRouter,
  type AuthRateLimitOptions,
} from "./modules/auth/routes.js";
import { createMembersRouter } from "./modules/members/routes.js";

export interface CreateAppOptions {
  pool?: pg.Pool;
  config?: AppConfig;
  authRateLimit?: AuthRateLimitOptions;
}

/**
 * Creates the Express 5 application instance for the Pramaan API.
 */
export function createApp(options: CreateAppOptions = {}) {
  const app = express();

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
  }

  // Generic error handler — never leak stack traces or sensitive internals
  app.use((err: unknown, _req: Request, res: Response, _next: NextFunction) => {
    console.error("Unhandled API error:", err instanceof Error ? err.message : err);
    res.status(500).json({ error: "Internal server error" });
  });

  return app;
}
