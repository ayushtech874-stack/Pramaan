import { Router, type Request, type Response } from "express";
import rateLimit from "express-rate-limit";
import type pg from "pg";
import { z } from "zod";
import {
  ChangePasswordSchema,
  LoginSchema,
  SignupSchema,
  type Role,
} from "@pramaan/shared";
import type { AppConfig } from "../../config/env.js";
import { withShopTransaction } from "../../db/pool.js";
import { requireAuth, requireCsrf } from "../../middleware/auth.js";
import {
  generateRefreshToken,
  getDummyPasswordHash,
  hashPassword,
  hashRefreshToken,
  signAccessToken,
  verifyPassword,
} from "./crypto.js";

export const REFRESH_COOKIE_NAME = "pramaan_refresh";

export interface AuthRateLimitOptions {
  windowMs?: number;
  maxAttempts?: number;
  maxRefreshAttempts?: number;
}

function setRefreshCookie(
  res: Response,
  token: string,
  config: AppConfig
): void {
  res.cookie(REFRESH_COOKIE_NAME, token, {
    httpOnly: true,
    secure: config.cookieSecure,
    sameSite: "lax",
    path: "/v1/auth",
    maxAge: config.refreshTokenTtlDays * 24 * 60 * 60 * 1000,
  });
}

function clearRefreshCookie(res: Response, config: AppConfig): void {
  res.clearCookie(REFRESH_COOKIE_NAME, {
    httpOnly: true,
    secure: config.cookieSecure,
    sameSite: "lax",
    path: "/v1/auth",
  });
}

function refreshExpiryDate(ttlDays: number): Date {
  return new Date(Date.now() + ttlDays * 24 * 60 * 60 * 1000);
}

/**
 * Creates the `/v1/auth` router with signup, login, atomic refresh, logout,
 * change-password, and `/me`.
 */
export function createAuthRouter(
  pool: pg.Pool,
  config: AppConfig,
  rateLimitOptions: AuthRateLimitOptions = {}
): Router {
  const router = Router();
  const csrfGuard = requireCsrf(config.corsOrigin);

  const authRateLimiter = rateLimit({
    windowMs: rateLimitOptions.windowMs ?? 15 * 60 * 1000,
    max: rateLimitOptions.maxAttempts ?? 20,
    standardHeaders: "draft-7",
    legacyHeaders: false,
    message: { error: "Too many authentication attempts, try again later" },
  });

  const perUserPasswordLimiter = rateLimit({
    windowMs: rateLimitOptions.windowMs ?? 15 * 60 * 1000,
    max: rateLimitOptions.maxAttempts ?? 10,
    standardHeaders: "draft-7",
    legacyHeaders: false,
    keyGenerator: (req) => req.auth?.userId ?? req.ip ?? "anonymous",
    message: { error: "Too many password attempts, try again later" },
  });

  const refreshRateLimiter = rateLimit({
    windowMs: rateLimitOptions.windowMs ?? 15 * 60 * 1000,
    max: rateLimitOptions.maxRefreshAttempts ?? 60,
    standardHeaders: "draft-7",
    legacyHeaders: false,
    message: { error: "Too many refresh attempts, try again later" },
  });

  router.post("/signup", authRateLimiter, async (req: Request, res: Response, next) => {
    const parsed = SignupSchema.safeParse(req.body);
    if (!parsed.success) {
      res.status(400).json({
        error: "Validation failed",
        details: z.flattenError(parsed.error).fieldErrors,
      });
      return;
    }

    const { email, password, shopName, sector } = parsed.data;

    try {
      // Hash password OUTSIDE any database transaction
      const passwordHash = await hashPassword(password);

      const signupResult = await pool.query<{
        user_id: string;
        shop_id: string;
        role: Role;
      }>("SELECT * FROM auth_signup_shop($1, $2, $3, $4)", [
        email,
        passwordHash,
        shopName,
        sector,
      ]);

      const { user_id: userId, shop_id: shopId, role } = signupResult.rows[0];
      const refreshToken = generateRefreshToken();
      const refreshHash = hashRefreshToken(refreshToken);

      await pool.query("SELECT auth_issue_refresh_token($1, $2, $3)", [
        userId,
        refreshHash,
        refreshExpiryDate(config.refreshTokenTtlDays),
      ]);

      const accessToken = await signAccessToken(
        { sub: userId, shopId },
        config.jwtAccessSecret,
        config.jwtAccessTtlSeconds
      );

      setRefreshCookie(res, refreshToken, config);
      res.status(201).json({
        accessToken,
        user: {
          id: userId,
          email,
          shopId,
          role,
          mustChangePassword: false,
        },
      });
    } catch (err: unknown) {
      const pgErr = err as { code?: string };
      if (pgErr.code === "23505") {
        res.status(409).json({ error: "Email is already registered" });
        return;
      }
      next(err);
    }
  });

  router.post("/login", authRateLimiter, async (req: Request, res: Response, next) => {
    const parsed = LoginSchema.safeParse(req.body);
    if (!parsed.success) {
      res.status(400).json({
        error: "Validation failed",
        details: z.flattenError(parsed.error).fieldErrors,
      });
      return;
    }

    const { email, password } = parsed.data;

    try {
      const lookup = await pool.query<{
        user_id: string;
        password_hash: string;
        must_change_password: boolean;
        shop_id: string;
        role: Role;
      }>("SELECT * FROM auth_get_login_context($1)", [email]);

      const userRow = lookup.rows[0];
      const hashToCheck = userRow
        ? userRow.password_hash
        : await getDummyPasswordHash();

      // Verify password OUTSIDE any database transaction; equalize timing when email is unknown
      const isValid = await verifyPassword(hashToCheck, password);
      if (!userRow || !isValid) {
        res.status(401).json({ error: "Invalid email or password" });
        return;
      }

      const refreshToken = generateRefreshToken();
      const refreshHash = hashRefreshToken(refreshToken);

      await pool.query("SELECT auth_issue_refresh_token($1, $2, $3)", [
        userRow.user_id,
        refreshHash,
        refreshExpiryDate(config.refreshTokenTtlDays),
      ]);

      const accessToken = await signAccessToken(
        { sub: userRow.user_id, shopId: userRow.shop_id },
        config.jwtAccessSecret,
        config.jwtAccessTtlSeconds
      );

      setRefreshCookie(res, refreshToken, config);
      res.status(200).json({
        accessToken,
        user: {
          id: userRow.user_id,
          email,
          shopId: userRow.shop_id,
          role: userRow.role,
          mustChangePassword: userRow.must_change_password,
        },
      });
    } catch (err) {
      next(err);
    }
  });

  router.post(
    "/refresh",
    refreshRateLimiter,
    csrfGuard,
    async (req: Request, res: Response, next) => {
    const oldToken = req.cookies?.[REFRESH_COOKIE_NAME];
    if (typeof oldToken !== "string" || oldToken.length === 0) {
      res.status(401).json({ error: "Missing refresh token" });
      return;
    }

    try {
      const oldHash = hashRefreshToken(oldToken);
      const newToken = generateRefreshToken();
      const newHash = hashRefreshToken(newToken);

      const rotated = await pool.query<{
        status: "ok" | "invalid" | "reused" | "expired";
        user_id: string | null;
        shop_id: string | null;
        role: Role | null;
        must_change_password: boolean | null;
      }>("SELECT * FROM auth_rotate_refresh_token($1, $2, $3)", [
        oldHash,
        newHash,
        refreshExpiryDate(config.refreshTokenTtlDays),
      ]);

      const row = rotated.rows[0];
      if (
        !row ||
        row.status !== "ok" ||
        !row.user_id ||
        !row.shop_id ||
        !row.role
      ) {
        clearRefreshCookie(res, config);
        res.status(401).json({ error: "Invalid or expired refresh token" });
        return;
      }

      const accessToken = await signAccessToken(
        { sub: row.user_id, shopId: row.shop_id },
        config.jwtAccessSecret,
        config.jwtAccessTtlSeconds
      );

      setRefreshCookie(res, newToken, config);
      res.status(200).json({
        accessToken,
        user: {
          id: row.user_id,
          shopId: row.shop_id,
          role: row.role,
          mustChangePassword: Boolean(row.must_change_password),
        },
      });
    } catch (err) {
      next(err);
    }
  });

  router.post("/logout", csrfGuard, async (req: Request, res: Response, next) => {
    const token = req.cookies?.[REFRESH_COOKIE_NAME];
    try {
      if (typeof token === "string" && token.length > 0) {
        await pool.query("SELECT auth_revoke_refresh_token($1)", [
          hashRefreshToken(token),
        ]);
      }
      clearRefreshCookie(res, config);
      res.status(204).send();
    } catch (err) {
      next(err);
    }
  });

  router.post(
    "/change-password",
    requireAuth(pool, config.jwtAccessSecret, {
      allowMustChangePassword: true,
    }),
    perUserPasswordLimiter,
    async (req: Request, res: Response, next) => {
      const parsed = ChangePasswordSchema.safeParse(req.body);
      if (!parsed.success) {
        res.status(400).json({
          error: "Validation failed",
          details: z.flattenError(parsed.error).fieldErrors,
        });
        return;
      }

      const auth = req.auth!;
      const { currentPassword, newPassword } = parsed.data;

      if (newPassword === currentPassword) {
        res.status(400).json({
          error: "New password must be different from current password",
        });
        return;
      }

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

        // Verify and re-hash OUTSIDE any database transaction
        if (!currentHash || !(await verifyPassword(currentHash, currentPassword))) {
          res.status(401).json({ error: "Current password is incorrect" });
          return;
        }

        const newHash = await hashPassword(newPassword);

        const changed = await withShopTransaction(
          pool,
          auth.shopId,
          async (client) => {
            const result = await client.query<{ auth_change_password: boolean }>(
              "SELECT auth_change_password($1)",
              [newHash]
            );
            return result.rows[0]?.auth_change_password ?? false;
          },
          auth.userId
        );

        if (!changed) {
          res.status(401).json({ error: "Unable to update password" });
          return;
        }

        const refreshToken = generateRefreshToken();
        await pool.query("SELECT auth_issue_refresh_token($1, $2, $3)", [
          auth.userId,
          hashRefreshToken(refreshToken),
          refreshExpiryDate(config.refreshTokenTtlDays),
        ]);

        const accessToken = await signAccessToken(
          { sub: auth.userId, shopId: auth.shopId },
          config.jwtAccessSecret,
          config.jwtAccessTtlSeconds
        );

        setRefreshCookie(res, refreshToken, config);
        res.status(200).json({
          accessToken,
          user: {
            id: auth.userId,
            email: auth.email,
            shopId: auth.shopId,
            role: auth.role,
            mustChangePassword: false,
          },
        });
      } catch (err) {
        next(err);
      }
    }
  );

  router.get(
    "/me",
    requireAuth(pool, config.jwtAccessSecret),
    (req: Request, res: Response) => {
      res.status(200).json({ user: req.auth });
    }
  );

  return router;
}
