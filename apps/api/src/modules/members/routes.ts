import { Router, type Request, type Response } from "express";
import type pg from "pg";
import { z } from "zod";
import { CreateMemberSchema, type Role } from "@pramaan/shared";
import type { AppConfig } from "../../config/env.js";
import { withShopTransaction } from "../../db/pool.js";
import { requireAuth, requireRole } from "../../middleware/auth.js";
import { hashPassword } from "../auth/crypto.js";

const UuidParamSchema = z.string().uuid("Invalid user ID");

/**
 * Creates the `/v1/members` router (owner-only staff management).
 */
export function createMembersRouter(pool: pg.Pool, config: AppConfig): Router {
  const router = Router();
  const ownerOnly = [
    requireAuth(pool, config.jwtAccessSecret),
    requireRole("owner"),
  ];

  router.get("/", ...ownerOnly, async (req: Request, res: Response, next) => {
    const auth = req.auth!;
    try {
      const members = await withShopTransaction(
        pool,
        auth.shopId,
        async (client) => {
          const result = await client.query<{
            user_id: string;
            email: string;
            role: Role;
            must_change_password: boolean;
            created_at: Date;
          }>(
            `
            SELECT u.id AS user_id, u.email, m.role, u.must_change_password, m.created_at
            FROM memberships m
            JOIN users u ON u.id = m.user_id
            ORDER BY m.created_at ASC
            `
          );
          return result.rows.map((r) => ({
            userId: r.user_id,
            email: r.email,
            role: r.role,
            mustChangePassword: r.must_change_password,
            createdAt: r.created_at,
          }));
        },
        auth.userId
      );

      res.status(200).json({ members });
    } catch (err) {
      next(err);
    }
  });

  router.post("/", ...ownerOnly, async (req: Request, res: Response, next) => {
    const parsed = CreateMemberSchema.safeParse(req.body);
    if (!parsed.success) {
      res.status(400).json({
        error: "Validation failed",
        details: z.flattenError(parsed.error).fieldErrors,
      });
      return;
    }

    const auth = req.auth!;
    const { email, temporaryPassword } = parsed.data;

    try {
      // Hash temporary password OUTSIDE any database transaction
      const passwordHash = await hashPassword(temporaryPassword);

      const created = await withShopTransaction(
        pool,
        auth.shopId,
        async (client) => {
          const result = await client.query<{
            user_id: string;
            email: string;
            role: Role;
            must_change_password: boolean;
          }>("SELECT * FROM auth_create_staff_member($1, $2)", [
            email,
            passwordHash,
          ]);
          return result.rows[0];
        },
        auth.userId
      );

      res.status(201).json({
        member: {
          userId: created.user_id,
          email: created.email,
          role: created.role,
          mustChangePassword: created.must_change_password,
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

  router.delete("/:userId", ...ownerOnly, async (req: Request, res: Response, next) => {
    const idCheck = UuidParamSchema.safeParse(req.params.userId);
    if (!idCheck.success) {
      res.status(400).json({ error: "Invalid user ID" });
      return;
    }

    const auth = req.auth!;
    const targetUserId = idCheck.data;

    if (targetUserId === auth.userId) {
      res.status(400).json({ error: "Owner cannot be removed as staff" });
      return;
    }

    try {
      const deleted = await withShopTransaction(
        pool,
        auth.shopId,
        async (client) => {
          const result = await client.query<{ auth_delete_staff_member: boolean }>(
            "SELECT auth_delete_staff_member($1)",
            [targetUserId]
          );
          return result.rows[0]?.auth_delete_staff_member ?? false;
        },
        auth.userId
      );

      if (!deleted) {
        res.status(404).json({ error: "Staff member not found" });
        return;
      }

      res.status(204).send();
    } catch (err) {
      next(err);
    }
  });

  return router;
}
