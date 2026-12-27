import crypto from "node:crypto";
import argon2 from "argon2";
import { SignJWT, jwtVerify } from "jose";

const ARGON2_OPTIONS: argon2.Options = {
  type: argon2.argon2id,
  memoryCost: 19456, // 19 MiB
  timeCost: 2,
  parallelism: 1,
};

// Pre-computed valid argon2id hash used when an email is not found during login,
// so unknown-email and wrong-password requests take similar time.
let cachedDummyHash: string | null = null;

export async function getDummyPasswordHash(): Promise<string> {
  if (!cachedDummyHash) {
    cachedDummyHash = await argon2.hash(
      "dummy-password-for-timing-equalization",
      ARGON2_OPTIONS
    );
  }
  return cachedDummyHash;
}

export async function hashPassword(password: string): Promise<string> {
  return argon2.hash(password, ARGON2_OPTIONS);
}

export async function verifyPassword(
  hash: string,
  password: string
): Promise<boolean> {
  try {
    return await argon2.verify(hash, password);
  } catch {
    return false;
  }
}

export function generateRefreshToken(): string {
  return crypto.randomBytes(32).toString("base64url");
}

export function hashRefreshToken(token: string): string {
  return crypto.createHash("sha256").update(token).digest("hex");
}

export interface AccessTokenPayload {
  sub: string;
  shopId: string;
}

export async function signAccessToken(
  payload: AccessTokenPayload,
  secret: string,
  ttlSeconds: number
): Promise<string> {
  const key = new TextEncoder().encode(secret);
  return new SignJWT({ shopId: payload.shopId })
    .setProtectedHeader({ alg: "HS256" })
    .setSubject(payload.sub)
    .setIssuedAt()
    .setExpirationTime(`${ttlSeconds}s`)
    .sign(key);
}

export async function verifyAccessToken(
  token: string,
  secret: string
): Promise<AccessTokenPayload> {
  const key = new TextEncoder().encode(secret);
  const { payload } = await jwtVerify(token, key, {
    algorithms: ["HS256"],
  });
  if (typeof payload.sub !== "string" || typeof payload.shopId !== "string") {
    throw new Error("Invalid access token payload");
  }
  return { sub: payload.sub, shopId: payload.shopId };
}
