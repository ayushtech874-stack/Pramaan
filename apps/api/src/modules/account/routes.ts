import { Router, type Request, type Response } from "express";
import rateLimit from "express-rate-limit";
import type pg from "pg";
import { z } from "zod";
import { DeleteAccountSchema } from "@pramaan/shared";
import type { AppConfig } from "../../config/env.js";
import { withShopTransaction } from "../../db/pool.js";
import { requireAuth, requireRole } from "../../middleware/auth.js";
import { verifyPassword } from "../auth/crypto.js";
import {
  REFRESH_COOKIE_NAME,
  type AuthRateLimitOptions,
} from "../auth/routes.js";

/**
 * Creates the `/v1/account` router (owner-only full shop deletion).
 */
export function createAccountRouter(
  pool: pg.Pool,
  config: AppConfig,
  rateLimitOptions: AuthRateLimitOptions = {}
): Router {
  const router = Router();

  const perUserDeleteLimiter = rateLimit({
    windowMs: rateLimitOptions.windowMs ?? 15 * 60 * 1000,
    max: rateLimitOptions.maxAttempts ?? 5,
    standardHeaders: "draft-7",
    legacyHeaders: false,
    keyGenerator: (req) => req.auth?.userId ?? req.ip ?? "anonymous",
    message: { error: "Too many account deletion attempts, try again later" },
  });

  router.delete(
    "/",
    requireAuth(pool, config.jwtAccessSecret),
    requireRole("owner"),
    perUserDeleteLimiter,
    async (req: Request, res: Response, next) => {
      const parsed = DeleteAccountSchema.safeParse(req.body);
      if (!parsed.success) {
        res.status(400).json({
          error: "Validation failed",
          details: z.flattenError(parsed.error).fieldErrors,
        });
        return;
      }

      const auth = req.auth!;
      const { password } = parsed.data;

      try {
        const currentHash = await withShopTransaction(
          pool,
          auth.shopId,
          async (client) => {
            const result = await client.query<{
              auth_get_user_password_hash: string | null;
            }>("SELECT auth_get_user_password_hash()");
            return result.rows[0]?.auth_get_user_password_hash ?? null;
          },
          auth.userId
        );

        // Verify password OUTSIDE any database transaction
        if (!currentHash || !(await verifyPassword(currentHash, password))) {
          res.status(401).json({ error: "Invalid password" });
          return;
        }

        const deleted = await withShopTransaction(
          pool,
          auth.shopId,
          async (client) => {
            const result = await client.query<{
              auth_delete_shop_account: boolean;
            }>("SELECT auth_delete_shop_account()");
            return result.rows[0]?.auth_delete_shop_account ?? false;
          },
          auth.userId
        );

        if (!deleted) {
          res.status(404).json({ error: "Shop account not found" });
          return;
        }

        res.clearCookie(REFRESH_COOKIE_NAME, {
          httpOnly: true,
          secure: config.cookieSecure,
          sameSite: "lax",
          path: "/v1/auth",
        });
        res.status(204).send();
      } catch (err) {
        next(err);
      }
    }
  );

  return router;
}
