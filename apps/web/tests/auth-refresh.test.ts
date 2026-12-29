import { afterEach, describe, expect, it, vi } from "vitest";
import {
  getMemorySession,
  refreshSessionSingleFlight,
  setMemorySession,
} from "../src/lib/auth";

describe("Phase 4(a): Web Single-Flight Refresh & Fallback Lock", () => {
  afterEach(() => {
    setMemorySession(null);
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  it("deduplicates concurrent refresh calls into one network request", async () => {
    let fetchCalls = 0;
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => {
        fetchCalls += 1;
        await new Promise((r) => setTimeout(r, 20));
        return new Response(
          JSON.stringify({
            accessToken: "tok-1",
            user: {
              id: "u1",
              email: "a@b.in",
              shopId: "s1",
              role: "owner",
              mustChangePassword: false,
            },
          }),
          { status: 200, headers: { "Content-Type": "application/json" } }
        );
      })
    );

    const [a, b, c] = await Promise.all([
      refreshSessionSingleFlight(),
      refreshSessionSingleFlight(),
      refreshSessionSingleFlight(),
    ]);

    expect(fetchCalls).toBe(1);
    expect(a?.accessToken).toBe("tok-1");
    expect(b?.accessToken).toBe("tok-1");
    expect(c?.accessToken).toBe("tok-1");
    expect(getMemorySession()?.accessToken).toBe("tok-1");
  });

  it("falls back cleanly when navigator.locks is unavailable", async () => {
    let fetchCalls = 0;
    vi.stubGlobal("navigator", {}); // no navigator.locks
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => {
        fetchCalls += 1;
        return new Response(
          JSON.stringify({
            accessToken: "tok-fallback",
            user: {
              id: "u2",
              email: "b@b.in",
              shopId: "s1",
              role: "staff",
              mustChangePassword: false,
            },
          }),
          { status: 200, headers: { "Content-Type": "application/json" } }
        );
      })
    );

    const [a, b] = await Promise.all([
      refreshSessionSingleFlight(),
      refreshSessionSingleFlight(),
    ]);

    expect(fetchCalls).toBe(1);
    expect(a?.accessToken).toBe("tok-fallback");
    expect(b?.accessToken).toBe("tok-fallback");
  });
});
