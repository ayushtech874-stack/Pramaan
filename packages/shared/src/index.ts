import { z } from "zod";

export const SectorSchema = z.enum(["kirana", "pharmacy", "hardware", "other"]);
export type Sector = z.infer<typeof SectorSchema>;

export const RoleSchema = z.enum(["owner", "staff"]);
export type Role = z.infer<typeof RoleSchema>;

export const PASSWORD_MIN_LENGTH = 8;
export const PASSWORD_MAX_LENGTH = 128;

export const EmailSchema = z
  .string()
  .trim()
  .toLowerCase()
  .email("Enter a valid email address");

export const PasswordSchema = z
  .string()
  .min(
    PASSWORD_MIN_LENGTH,
    `Password must be at least ${PASSWORD_MIN_LENGTH} characters`
  )
  .max(
    PASSWORD_MAX_LENGTH,
    `Password must be at most ${PASSWORD_MAX_LENGTH} characters`
  );

export const SignupSchema = z.object({
  email: EmailSchema,
  password: PasswordSchema,
  shopName: z.string().trim().min(1, "Shop name is required").max(120),
  sector: SectorSchema,
});
export type SignupInput = z.infer<typeof SignupSchema>;

export const LoginSchema = z.object({
  email: EmailSchema,
  password: z.string().min(1, "Password is required").max(PASSWORD_MAX_LENGTH),
});
export type LoginInput = z.infer<typeof LoginSchema>;

export const CreateMemberSchema = z.object({
  email: EmailSchema,
  temporaryPassword: PasswordSchema,
});
export type CreateMemberInput = z.infer<typeof CreateMemberSchema>;

export const ChangePasswordSchema = z.object({
  currentPassword: z
    .string()
    .min(1, "Current password is required")
    .max(PASSWORD_MAX_LENGTH),
  newPassword: PasswordSchema,
});
export type ChangePasswordInput = z.infer<typeof ChangePasswordSchema>;

export const DeleteAccountSchema = z.object({
  password: z.string().min(1, "Password is required").max(PASSWORD_MAX_LENGTH),
  confirm: z.literal("DELETE"),
});
export type DeleteAccountInput = z.infer<typeof DeleteAccountSchema>;

export * from "./allowlist.js";
export * from "./checks.js";
export * from "./extraction.js";
export * from "./migrations.js";
export * from "./reports.js";
export * from "./units.js";
