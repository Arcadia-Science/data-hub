const DAY_MS = 24 * 60 * 60 * 1000;

/** Within this many days, a token's expiry shows as a warning. */
export const EXPIRES_SOON_DAYS = 30;

export type TokenExpiry = "never" | "expired" | "soon" | "later";

/** How the Expires column on Settings → Access tokens shows a token. */
export function tokenExpiry(expiresAt: Date | null, now: Date): TokenExpiry {
  if (!expiresAt) {
    return "never";
  }
  const msLeft = expiresAt.getTime() - now.getTime();
  if (msLeft <= 0) {
    return "expired";
  }
  return msLeft <= EXPIRES_SOON_DAYS * DAY_MS ? "soon" : "later";
}
