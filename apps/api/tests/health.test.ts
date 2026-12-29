import type { AddressInfo } from "node:net";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createApp } from "../src/app.js";

describe("GET /v1/health", () => {
  let baseUrl = "";
  let server: ReturnType<ReturnType<typeof createApp>["listen"]>;

  beforeAll(async () => {
    const app = createApp();
    await new Promise<void>((resolve) => {
      server = app.listen(0, "127.0.0.1", () => {
        const addr = server.address() as AddressInfo;
        baseUrl = `http://127.0.0.1:${addr.port}`;
        resolve();
      });
    });
  });

  afterAll(async () => {
    await new Promise<void>((resolve, reject) => {
      server.close((err) => (err ? reject(err) : resolve()));
    });
  });

  it("returns 200 ok with service name", async () => {
    const res = await fetch(`${baseUrl}/v1/health`);
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body).toEqual({ status: "ok", service: "pramaan-api" });
  });

  it("returns 400 for malformed JSON and 413 for oversized body", async () => {
    const badJson = await fetch(`${baseUrl}/v1/health`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: "{not valid json",
    });
    expect(badJson.status).toBe(400);

    const tooLargeBody = JSON.stringify({ pad: "a".repeat(1_100_000) });
    const tooLarge = await fetch(`${baseUrl}/v1/health`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: tooLargeBody,
    });
    expect(tooLarge.status).toBe(413);
  });
});
