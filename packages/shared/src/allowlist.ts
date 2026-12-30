import allowlistJson from "./synthetic-allowlist.json" with { type: "json" };

/**
 * Committed map of SHA-256 (lowercase hex) -> synthetic bill fixture ID.
 * Only files whose verified SHA-256 is in this allowlist may be sent to
 * Gemini free tier in non-production demo mode.
 */
export const SYNTHETIC_ALLOWLIST: Readonly<Record<string, string>> =
  allowlistJson;

export function isAllowlistedSyntheticHash(sha256Hex: string): boolean {
  const norm = sha256Hex.trim().toLowerCase();
  return Object.prototype.hasOwnProperty.call(SYNTHETIC_ALLOWLIST, norm);
}

export function getAllowlistedFixtureId(sha256Hex: string): string | null {
  const norm = sha256Hex.trim().toLowerCase();
  return isAllowlistedSyntheticHash(norm) ? SYNTHETIC_ALLOWLIST[norm] : null;
}
