import type { NextFunction, Request, Response } from "express";
import type pg from "pg";
import type { Role } from "@pramaan/shared";
import { withShopTransaction } from "../db/pool.js";
import { verifyAccessToken } from "../modules/auth/crypto.js";

export interface AuthContext {
  userId: string;
  shopId: string;
  role: Role;
  email: string;
  mustChangePassword: boolean;
}

declare global {
  namespace Express {
    interface Request {
      auth?: AuthContext;
    }
  }
}

/**
 * Verifies the Bearer access token, then reads membership, role, and `must_change_password`
 * from PostgreSQL on every request (inside a shop-scoped RLS transaction).
 */
export function requireAuth(
  pool: pg.Pool,
  jwtSecret: string,
  options: { allowMustChangePassword?: boolean } = {}
) {
  return async (req: Request, res: Response, next: NextFunction) => {
    const header = req.headers.authorization;
    if (!header || !header.startsWith("Bearer ")) {
      res.status(401).json({ error: "Authentication required" });
      return;
    }

    const token = header.slice("Bearer ".length).trim();
    let payload: { sub: string; shopId: string };
    try {
      payload = await verifyAccessToken(token, jwtSecret);
    } catch {
      res.status(401).json({ error: "Invalid or expired access token" });
      return;
    }

    try {
      const row = await withShopTransaction(
        pool,
        payload.shopId,
        async (client) => {
          const result = await client.query<{
            role: Role;
            email: string;
            must_change_password: boolean;
          }>(
            `
            SELECT m.role, u.email, u.must_change_password
            FROM memberships m
            JOIN users u ON u.id = m.user_id
            WHERE m.user_id = $1
              AND m.shop_id = $2
            `,
            [payload.sub, payload.shopId]
          );
          return result.rows[0] ?? null;
        },
        payload.sub
      );

      if (!row) {
        res.status(401).json({ error: "Membership no longer active" });
        return;
      }

      if (row.must_change_password && !options.allowMustChangePassword) {
        res.status(403).json({
          error: "Password change required before accessing this resource",
          code: "MUST_CHANGE_PASSWORD",
        });
        return;
      }

      req.auth = {
        userId: payload.sub,
        shopId: payload.shopId,
        role: row.role,
        email: row.email,
        mustChangePassword: row.must_change_password,
      };
      next();
    } catch (err) {
      next(err);
    }
  };
}

/**
 * Restricts a route to users whose live DB membership has one of `allowedRoles`.
 */
export function requireRole(...allowedRoles: Role[]) {
  return (req: Request, res: Response, next: NextFunction) => {
    if (!req.auth || !allowedRoles.includes(req.auth.role)) {
      res.status(403).json({ error: "Forbidden" });
      return;
    }
    next();
  };
}

/**
 * CSRF protection for cookie-authenticated endpoints (`/auth/refresh`, `/auth/logout`).
 * Requires a custom `X-Requested-With` header and validates `Origin` if present.
 */
export function requireCsrf(allowedOrigin: string) {
  return (req: Request, res: Response, next: NextFunction) => {
    const requestedWith = req.headers["x-requested-with"];
    if (!requestedWith) {
      res.status(403).json({ error: "Missing CSRF protection header" });
      return;
    }

    const origin = req.headers.origin;
    if (origin && origin !== allowedOrigin) {
      res.status(403).json({ error: "Invalid request origin" });
      return;
    }

    next();
  };
}
