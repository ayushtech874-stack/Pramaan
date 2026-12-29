export type Role = "owner" | "staff";
export type Sector = "kirana" | "pharmacy" | "hardware";

export interface AuthUser {
  id: string;
  email: string;
  shopId: string;
  role: Role;
  mustChangePassword: boolean;
}

export interface AuthSession {
  accessToken: string;
  user: AuthUser;
}

const REFRESH_CHANNEL_NAME = "pramaan-auth-refresh";
const REFRESH_LEASE_KEY = "pramaan_refresh_lease_until";
const REFRESH_LEASE_MS = 5000;

let memorySession: AuthSession | null = null;
let inFlightRefresh: Promise<AuthSession | null> | null = null;
let lastRefreshedAt = 0;

export function getMemorySession(): AuthSession | null {
  return memorySession;
}

export function setMemorySession(session: AuthSession | null): void {
  memorySession = session;
}

async function performRefreshFetch(): Promise<AuthSession | null> {
  const res = await fetch("/v1/auth/refresh", {
    method: "POST",
    credentials: "include",
    headers: {
      "X-Requested-With": "XMLHttpRequest",
    },
  });
  if (!res.ok) {
    memorySession = null;
    return null;
  }
  const data = (await res.json()) as AuthSession;
  memorySession = data;
  lastRefreshedAt = Date.now();
  return data;
}

function broadcastResult(session: AuthSession | null): void {
  if (typeof BroadcastChannel === "undefined") return;
  try {
    const ch = new BroadcastChannel(REFRESH_CHANNEL_NAME);
    ch.postMessage({ type: "refresh_done", session, at: Date.now() });
    ch.close();
  } catch {
    // Ignore BroadcastChannel errors in restricted environments
  }
}

/**
 * Fallback cross-tab serialization when `navigator.locks` is unavailable
 * (such as plain HTTP on a phone LAN IP). Uses a short-lived localStorage lease
 * plus BroadcastChannel to ensure at most one tab rotates the refresh cookie.
 */
async function runWithFallbackLock(
  fn: () => Promise<AuthSession | null>
): Promise<AuthSession | null> {
  const hasStorage = typeof localStorage !== "undefined";
  const hasChannel = typeof BroadcastChannel !== "undefined";

  if (!hasStorage) {
    return fn();
  }

  const now = Date.now();
  const leaseUntil = Number(localStorage.getItem(REFRESH_LEASE_KEY) ?? "0");
  if (leaseUntil > now && hasChannel) {
    const waited = await new Promise<AuthSession | null | "timeout">(
      (resolve) => {
        const ch = new BroadcastChannel(REFRESH_CHANNEL_NAME);
        const timer = setTimeout(() => {
          ch.close();
          resolve("timeout");
        }, Math.min(leaseUntil - now + 250, REFRESH_LEASE_MS));

        ch.onmessage = (ev: MessageEvent<{ type?: string; session?: AuthSession | null }>) => {
          if (ev.data?.type === "refresh_done") {
            clearTimeout(timer);
            ch.close();
            resolve(ev.data.session ?? null);
          }
        };
      }
    );
    if (waited !== "timeout") {
      memorySession = waited;
      return waited;
    }
  }

  localStorage.setItem(REFRESH_LEASE_KEY, String(Date.now() + REFRESH_LEASE_MS));
  try {
    const result = await fn();
    broadcastResult(result);
    return result;
  } finally {
    localStorage.removeItem(REFRESH_LEASE_KEY);
  }
}

/**
 * Refreshes the in-memory access token using the HttpOnly refresh cookie.
 * Guarantees only one refresh runs at a time within and across tabs, using
 * `navigator.locks` when available and a BroadcastChannel/lease fallback otherwise.
 */
export async function refreshSessionSingleFlight(): Promise<AuthSession | null> {
  if (inFlightRefresh) {
    return inFlightRefresh;
  }

  inFlightRefresh = (async () => {
    const run = async (): Promise<AuthSession | null> => {
      // If another tab just refreshed within the last 1.5s and shared it, reuse it
      if (memorySession && Date.now() - lastRefreshedAt < 1500) {
        return memorySession;
      }
      return performRefreshFetch();
    };

    if (typeof navigator !== "undefined" && navigator.locks?.request) {
      return navigator.locks.request("pramaan-auth-refresh", async () => {
        const result = await run();
        broadcastResult(result);
        return result;
      });
    }

    return runWithFallbackLock(run);
  })();

  try {
    return await inFlightRefresh;
  } finally {
    inFlightRefresh = null;
  }
}

/**
 * Authenticated fetch helper that attaches the in-memory Bearer token
 * and retries once after a single-flight refresh on 401.
 */
export async function apiFetch(
  path: string,
  init: RequestInit = {}
): Promise<Response> {
  const headers = new Headers(init.headers);
  if (memorySession?.accessToken) {
    headers.set("Authorization", `Bearer ${memorySession.accessToken}`);
  }

  let res = await fetch(path, {
    ...init,
    headers,
    credentials: "include",
  });

  if (res.status === 401 && path !== "/v1/auth/refresh") {
    const refreshed = await refreshSessionSingleFlight();
    if (refreshed?.accessToken) {
      const retryHeaders = new Headers(init.headers);
      retryHeaders.set("Authorization", `Bearer ${refreshed.accessToken}`);
      res = await fetch(path, {
        ...init,
        headers: retryHeaders,
        credentials: "include",
      });
    }
  }

  return res;
}

export async function logoutSession(): Promise<void> {
  try {
    await fetch("/v1/auth/logout", {
      method: "POST",
      credentials: "include",
      headers: {
        "X-Requested-With": "XMLHttpRequest",
      },
    });
  } finally {
    memorySession = null;
    lastRefreshedAt = 0;
  }
}
