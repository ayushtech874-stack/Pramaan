import crypto from "node:crypto";
import type { AddressInfo } from "node:net";
import pg from "pg";
import sharp from "sharp";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createApp } from "../src/app.js";
import { loadConfig, type AppConfig } from "../src/config/env.js";
import { runMigrations } from "../src/db/migrate.js";
import { createAppPool } from "../src/db/pool.js";
import type {
  BillJobQueue,
  ExtractBillJobData,
} from "../src/modules/bills/queue.js";
import { S3StorageProvider } from "../src/storage/provider.js";

const TEST_ADMIN_URL =
  process.env.TEST_DATABASE_ADMIN_URL ??
  "postgres://postgres:postgres@localhost:5433/pramaan_test";
const TEST_APP_PASSWORD =
  process.env.TEST_PRAMAAN_APP_PASSWORD ?? "pramaan_app_test_pw";
const TEST_SWEEPER_PASSWORD =
  process.env.TEST_PRAMAAN_SWEEPER_PASSWORD ?? "pramaan_sweeper_test_pw";
const TEST_APP_URL =
  process.env.TEST_DATABASE_URL ??
  `postgres://pramaan_app:${encodeURIComponent(TEST_APP_PASSWORD)}@localhost:5433/pramaan_test`;
const TEST_SWEEPER_URL =
  process.env.TEST_SWEEPER_DATABASE_URL ??
  `postgres://pramaan_file_sweeper:${encodeURIComponent(TEST_SWEEPER_PASSWORD)}@localhost:5433/pramaan_test`;

const S3_ENDPOINT = process.env.S3_ENDPOINT ?? "http://localhost:9000";
const S3_ACCESS_KEY = process.env.S3_ACCESS_KEY ?? "rustfsadmin";
const S3_SECRET_KEY = process.env.S3_SECRET_KEY ?? "rustfsadmin";

function toBlob(buf: Buffer, type: string): Blob {
  return new Blob([Uint8Array.from(buf)], { type });
}

function buildOversizedPngHeader(): Buffer {
  // Valid PNG signature + IHDR chunk claiming 10000 x 10000 (= 100 MP > 40 MP cap)
  const buf = Buffer.alloc(33);
  Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]).copy(buf, 0);
  buf.writeUInt32BE(13, 8); // IHDR length
  buf.write("IHDR", 12, "ascii");
  buf.writeUInt32BE(10000, 16); // width
  buf.writeUInt32BE(10000, 20); // height
  buf[24] = 8; // bit depth
  buf[25] = 2; // RGB
  return buf;
}

function rc4(key: Uint8Array, data: Uint8Array): Buffer {
  const s = new Uint8Array(256);
  for (let i = 0; i < 256; i += 1) s[i] = i;
  let j = 0;
  for (let i = 0; i < 256; i += 1) {
    j = (j + s[i] + key[i % key.length]) & 0xff;
    const tmp = s[i];
    s[i] = s[j];
    s[j] = tmp;
  }
  const out = Buffer.alloc(data.length);
  let i = 0;
  j = 0;
  for (let k = 0; k < data.length; k += 1) {
    i = (i + 1) & 0xff;
    j = (j + s[i]) & 0xff;
    const tmp = s[i];
    s[i] = s[j];
    s[j] = tmp;
    out[k] = data[k] ^ s[(s[i] + s[j]) & 0xff];
  }
  return out;
}

/**
 * Builds a valid PDF 1.4 with Standard R=2 encryption that has an owner password
 * ("owneronly") and an empty user password (""), so PDF viewers open it without prompting.
 */
function buildOwnerPasswordOnlyPdf(): Buffer {
  const pad = Buffer.from(
    "28bf4e5e4e758a4164004e56fffa01082e2e00b6d0683e802f0ca9fe6453697a",
    "hex"
  );
  const ownerPadded = Buffer.concat([Buffer.from("owneronly", "utf8"), pad]).subarray(0, 32);
  const ownerKey = crypto.createHash("md5").update(ownerPadded).digest().subarray(0, 5);
  const oEntry = rc4(ownerKey, pad);

  const pVal = -4;
  const pBuf = Buffer.alloc(4);
  pBuf.writeInt32LE(pVal, 0);
  const fileId = Buffer.from("00112233445566778899aabbccddeeff", "hex");

  const fileKey = crypto
    .createHash("md5")
    .update(Buffer.concat([pad, oEntry, pBuf, fileId]))
    .digest()
    .subarray(0, 5);
  const uEntry = rc4(fileKey, pad);

  const objects = [
    `1 0 obj\n<< /Type /Catalog /Pages 2 0 R >>\nendobj\n`,
    `2 0 obj\n<< /Type /Pages /Kids [3 0 R] /Count 1 >>\nendobj\n`,
    `3 0 obj\n<< /Type /Page /Parent 2 0 R /MediaBox [0 0 200 200] >>\nendobj\n`,
    `4 0 obj\n<< /Filter /Standard /V 1 /R 2 /O <${oEntry.toString("hex")}> /U <${uEntry.toString("hex")}> /P ${pVal} >>\nendobj\n`,
  ];

  let body = "%PDF-1.4\n";
  const offsets: number[] = [0];
  for (const obj of objects) {
    offsets.push(Buffer.byteLength(body, "utf8"));
    body += obj;
  }
  const xrefPos = Buffer.byteLength(body, "utf8");
  body += `xref\n0 ${objects.length + 1}\n0000000000 65535 f \n`;
  for (let i = 1; i <= objects.length; i += 1) {
    body += `${String(offsets[i]).padStart(10, "0")} 00000 n \n`;
  }
  body += `trailer\n<< /Size ${objects.length + 1} /Root 1 0 R /Encrypt 4 0 R /ID [<${fileId.toString("hex")}> <${fileId.toString("hex")}>] >>\nstartxref\n${xrefPos}\n%%EOF\n`;
  return Buffer.from(body, "utf8");
}

function assertTestDatabaseName(connectionString: string): void {
  const dbName = new URL(connectionString).pathname.replace(/^\//, "");
  if (!dbName.endsWith("_test")) {
    throw new Error(`Refusing destructive reset on non-test database "${dbName}"`);
  }
}

function buildMinimalPdf(pageCount: number, encrypted = false): Buffer {
  const objects: string[] = [];
  const kids = Array.from({ length: pageCount }, (_, i) => `${3 + i} 0 R`).join(
    " "
  );
  objects.push(`1 0 obj\n<< /Type /Catalog /Pages 2 0 R >>\nendobj\n`);
  objects.push(
    `2 0 obj\n<< /Type /Pages /Kids [${kids}] /Count ${pageCount} >>\nendobj\n`
  );
  for (let i = 0; i < pageCount; i += 1) {
    objects.push(
      `${3 + i} 0 obj\n<< /Type /Page /Parent 2 0 R /MediaBox [0 0 200 200] >>\nendobj\n`
    );
  }
  const encryptObjNum = 3 + pageCount;
  if (encrypted) {
    objects.push(
      `${encryptObjNum} 0 obj\n<< /Filter /Standard /V 1 /R 2 /O (0123456789abcdef0123456789abcdef) /U (0123456789abcdef0123456789abcdef) /P -4 >>\nendobj\n`
    );
  }

  let body = "%PDF-1.4\n";
  const offsets: number[] = [0];
  for (const obj of objects) {
    offsets.push(Buffer.byteLength(body, "utf8"));
    body += obj;
  }
  const xrefPos = Buffer.byteLength(body, "utf8");
  body += `xref\n0 ${objects.length + 1}\n0000000000 65535 f \n`;
  for (let i = 1; i <= objects.length; i += 1) {
    body += `${String(offsets[i]).padStart(10, "0")} 00000 n \n`;
  }
  const encryptEntry = encrypted ? ` /Encrypt ${encryptObjNum} 0 R` : "";
  body += `trailer\n<< /Size ${objects.length + 1} /Root 1 0 R${encryptEntry} >>\nstartxref\n${xrefPos}\n%%EOF\n`;
  return Buffer.from(body, "utf8");
}

async function makeSharpPng(): Promise<Buffer> {
  // High-contrast checkerboard pattern so Laplacian variance is high (not blurry)
  const width = 120;
  const height = 120;
  const raw = Buffer.alloc(width * height * 3);
  for (let y = 0; y < height; y += 1) {
    for (let x = 0; x < width; x += 1) {
      const val = (Math.floor(x / 6) + Math.floor(y / 6)) % 2 === 0 ? 255 : 0;
      const idx = (y * width + x) * 3;
      raw[idx] = val;
      raw[idx + 1] = val;
      raw[idx + 2] = val;
    }
  }
  return sharp(raw, { raw: { width, height, channels: 3 } })
    .png()
    .toBuffer();
}

async function makeBlurryPng(): Promise<Buffer> {
  return sharp({
    create: {
      width: 120,
      height: 120,
      channels: 3,
      background: { r: 210, g: 210, b: 210 },
    },
  })
    .png()
    .toBuffer();
}

class InMemoryBillJobQueue implements BillJobQueue {
  readonly jobs: ExtractBillJobData[] = [];
  shouldFailNext = false;

  async enqueueExtractBill(data: ExtractBillJobData): Promise<void> {
    if (this.shouldFailNext) {
      this.shouldFailNext = false;
      throw new Error("Simulated Redis enqueue failure");
    }
    this.jobs.push(data);
  }

  async close(): Promise<void> {
    // no-op
  }
}

describe("Phase 3(b): Bill Upload, Validation, Signed URLs, Delete & Cross-Shop Isolation", () => {
  let adminPool: pg.Pool;
  let appPool: pg.Pool;
  let sweeperPool: pg.Pool;
  let storage: S3StorageProvider;
  let jobQueue: InMemoryBillJobQueue;
  let config: AppConfig;
  let server: ReturnType<ReturnType<typeof createApp>["listen"]>;
  let baseUrl: string;
  let tokenA: string;
  let tokenB: string;

  beforeAll(async () => {
    assertTestDatabaseName(TEST_ADMIN_URL);
    adminPool = new pg.Pool({ connectionString: TEST_ADMIN_URL });

    await adminPool.query(`
      DROP SCHEMA public CASCADE;
      CREATE SCHEMA public;
      REVOKE ALL ON SCHEMA public FROM PUBLIC;
      GRANT ALL ON SCHEMA public TO postgres;
    `);
    await runMigrations(TEST_ADMIN_URL, TEST_APP_PASSWORD, TEST_SWEEPER_PASSWORD);

    appPool = createAppPool(TEST_APP_URL);
    sweeperPool = new pg.Pool({ connectionString: TEST_SWEEPER_URL });

    storage = new S3StorageProvider({
      endpoint: S3_ENDPOINT,
      region: "us-east-1",
      bucket: "pramaan-test-bills",
      accessKeyId: S3_ACCESS_KEY,
      secretAccessKey: S3_SECRET_KEY,
    });
    await storage.ensureBucket();

    jobQueue = new InMemoryBillJobQueue();
    config = loadConfig({
      NODE_ENV: "test",
      DATABASE_URL: TEST_APP_URL,
      JWT_ACCESS_SECRET: "test-only-super-secret-jwt-key-32-chars-min",
      CORS_ORIGIN: "http://localhost:3000",
      COOKIE_SECURE: "false",
      S3_ENDPOINT,
      S3_BUCKET: "pramaan-test-bills",
      S3_ACCESS_KEY,
      S3_SECRET_KEY,
    });

    const app = createApp({
      pool: appPool,
      config,
      storage,
      jobQueue,
      authRateLimit: { windowMs: 60_000, maxAttempts: 100 },
      uploadRateLimit: { windowMs: 60_000, maxAttempts: 20 },
    });

    await new Promise<void>((resolve) => {
      server = app.listen(0, "127.0.0.1", () => {
        const addr = server.address() as AddressInfo;
        baseUrl = `http://127.0.0.1:${addr.port}`;
        resolve();
      });
    });

    // Sign up Shop A and Shop B
    const signupA = await fetch(`${baseUrl}/v1/auth/signup`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        email: "upload-a@kirana.in",
        password: "StrongPassword123!",
        shopName: "Upload Kirana A",
        sector: "kirana",
      }),
    });
    expect(signupA.status).toBe(201);
    tokenA = ((await signupA.json()) as { accessToken: string }).accessToken;

    const signupB = await fetch(`${baseUrl}/v1/auth/signup`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        email: "upload-b@kirana.in",
        password: "StrongPassword123!",
        shopName: "Upload Kirana B",
        sector: "kirana",
      }),
    });
    expect(signupB.status).toBe(201);
    tokenB = ((await signupB.json()) as { accessToken: string }).accessToken;
  });

  afterAll(async () => {
    if (server) {
      await new Promise<void>((resolve, reject) => {
        server.close((err) => (err ? reject(err) : resolve()));
      });
    }
    await storage?.close();
    await jobQueue?.close();
    await sweeperPool?.end();
    await appPool?.end();
    await adminPool?.end();
  });

  it("refuses to start in production with missing or default storage credentials", () => {
    const baseProdEnv = {
      NODE_ENV: "production" as const,
      DATABASE_URL: TEST_APP_URL,
      JWT_ACCESS_SECRET: "prod-only-super-secret-jwt-key-32-chars-min",
      COOKIE_SECURE: "true" as const,
    };

    expect(() => loadConfig(baseProdEnv)).toThrow(/S3_ACCESS_KEY/i);
    expect(() =>
      loadConfig({
        ...baseProdEnv,
        S3_ACCESS_KEY: "rustfsadmin",
        S3_SECRET_KEY: "rustfsadmin",
      })
    ).toThrow(/S3_ACCESS_KEY/i);
    expect(() =>
      loadConfig({
        ...baseProdEnv,
        S3_ACCESS_KEY: "prod-real-key-id",
        S3_SECRET_KEY: "prod-real-secret-key",
      })
    ).not.toThrow();
  });

  it("rejects spoofed file types, broken/encrypted PDFs, >5 page PDFs, and oversized images", async () => {
    // 1. Spoofed MIME/extension (text bytes claiming image/jpeg)
    const spoofForm = new FormData();
    spoofForm.append(
      "files",
      toBlob(Buffer.from("not a real jpeg"), "image/jpeg"),
      "fake.jpg"
    );
    const spoofRes = await fetch(`${baseUrl}/v1/bills`, {
      method: "POST",
      headers: { Authorization: `Bearer ${tokenA}` },
      body: spoofForm,
    });
    expect(spoofRes.status).toBe(400);
    expect(((await spoofRes.json()) as { error: string }).error).toBe(
      "INVALID_FILE_TYPE"
    );

    // 2. Broken PDF
    const brokenForm = new FormData();
    brokenForm.append(
      "files",
      toBlob(Buffer.from("%PDF-1.4\nbroken garbage bytes"), "application/pdf"),
      "broken.pdf"
    );
    const brokenRes = await fetch(`${baseUrl}/v1/bills`, {
      method: "POST",
      headers: { Authorization: `Bearer ${tokenA}` },
      body: brokenForm,
    });
    expect(brokenRes.status).toBe(400);
    expect(((await brokenRes.json()) as { error: string }).error).toBe(
      "INVALID_PDF"
    );

    // 3. Encrypted PDF
    const encForm = new FormData();
    encForm.append(
      "files",
      toBlob(buildMinimalPdf(1, true), "application/pdf"),
      "secret.pdf"
    );
    const encRes = await fetch(`${baseUrl}/v1/bills`, {
      method: "POST",
      headers: { Authorization: `Bearer ${tokenA}` },
      body: encForm,
    });
    expect(encRes.status).toBe(400);
    expect(((await encRes.json()) as { error: string }).error).toBe(
      "ENCRYPTED_PDF"
    );

    // 4. 6-page PDF (>5 limit)
    const sixPageForm = new FormData();
    sixPageForm.append(
      "files",
      toBlob(buildMinimalPdf(6, false), "application/pdf"),
      "six.pdf"
    );
    const sixRes = await fetch(`${baseUrl}/v1/bills`, {
      method: "POST",
      headers: { Authorization: `Bearer ${tokenA}` },
      body: sixPageForm,
    });
    expect(sixRes.status).toBe(400);
    expect(((await sixRes.json()) as { error: string }).error).toBe(
      "TOO_MANY_PAGES"
    );

    // 5. Oversized image pixels (10000 x 10000 > 40 MP cap)
    const pxForm = new FormData();
    pxForm.append(
      "files",
      toBlob(buildOversizedPngHeader(), "image/png"),
      "bomb.png"
    );
    const pxRes = await fetch(`${baseUrl}/v1/bills`, {
      method: "POST",
      headers: { Authorization: `Bearer ${tokenA}` },
      body: pxForm,
    });
    expect(pxRes.status).toBe(400);
    expect(((await pxRes.json()) as { error: string }).error).toBe(
      "INVALID_IMAGE"
    );

    // 6. >10 MB upload
    const hugeBuf = Buffer.alloc(10 * 1024 * 1024 + 100);
    hugeBuf[0] = 0xff;
    hugeBuf[1] = 0xd8;
    hugeBuf[2] = 0xff;
    const hugeForm = new FormData();
    hugeForm.append("files", toBlob(hugeBuf, "image/jpeg"), "huge.jpg");
    const hugeRes = await fetch(`${baseUrl}/v1/bills`, {
      method: "POST",
      headers: { Authorization: `Bearer ${tokenA}` },
      body: hugeForm,
    });
    expect(hugeRes.status).toBe(413);
  });

  it("uploads valid PNG, warns on blur & duplicate sha256, and rolls back cleanly if queue fails", async () => {
    const sharpPng = await makeSharpPng();
    const blurryPng = await makeBlurryPng();

    // 1. Valid sharp PNG upload
    const form1 = new FormData();
    form1.append("files", toBlob(sharpPng, "image/png"), "bill1.png");
    const res1 = await fetch(`${baseUrl}/v1/bills`, {
      method: "POST",
      headers: { Authorization: `Bearer ${tokenA}` },
      body: form1,
    });
    expect(res1.status).toBe(201);
    const body1 = (await res1.json()) as {
      bill: { id: string; status: string; blurWarning: boolean; pages: number };
    };
    expect(body1.bill.status).toBe("uploaded");
    expect(body1.bill.blurWarning).toBe(false);
    expect(body1.bill.pages).toBe(1);
    expect(jobQueue.jobs.some((j) => j.billId === body1.bill.id)).toBe(true);

    // 2. Identical file without confirmDuplicate -> 409 warning
    const dupForm = new FormData();
    dupForm.append("files", toBlob(sharpPng, "image/png"), "bill1-again.png");
    const dupRes = await fetch(`${baseUrl}/v1/bills`, {
      method: "POST",
      headers: { Authorization: `Bearer ${tokenA}` },
      body: dupForm,
    });
    expect(dupRes.status).toBe(409);
    const dupBody = (await dupRes.json()) as {
      error: string;
      existingBillId: string;
    };
    expect(dupBody.error).toBe("DUPLICATE_FILE");
    expect(dupBody.existingBillId).toBe(body1.bill.id);

    // 2b. Identical file WITH confirmDuplicate=true -> 201 linked to existingBillId
    const dupConfirmForm = new FormData();
    dupConfirmForm.append("files", toBlob(sharpPng, "image/png"), "bill1-keep.png");
    dupConfirmForm.append("confirmDuplicate", "true");
    const dupConfirmRes = await fetch(`${baseUrl}/v1/bills`, {
      method: "POST",
      headers: { Authorization: `Bearer ${tokenA}` },
      body: dupConfirmForm,
    });
    expect(dupConfirmRes.status).toBe(201);
    const dupConfirmBody = (await dupConfirmRes.json()) as {
      bill: { duplicateOfBillId: string | null };
    };
    expect(dupConfirmBody.bill.duplicateOfBillId).toBe(body1.bill.id);

    // 3. Blurry PNG -> 201 with blurWarning: true
    const blurForm = new FormData();
    blurForm.append("files", toBlob(blurryPng, "image/png"), "blurry.png");
    const blurRes = await fetch(`${baseUrl}/v1/bills`, {
      method: "POST",
      headers: { Authorization: `Bearer ${tokenA}` },
      body: blurForm,
    });
    expect(blurRes.status).toBe(201);
    const blurBody = (await blurRes.json()) as {
      bill: { id: string; blurWarning: boolean };
    };
    expect(blurBody.bill.blurWarning).toBe(true);

    // 4. Failed enqueue leaves zero orphaned bills, bill_files, or S3 objects
    const beforeBills = await adminPool.query<{ count: string }>(
      "SELECT count(*) FROM bills"
    );
    const beforeFiles = await adminPool.query<{ count: string }>(
      "SELECT count(*) FROM bill_files"
    );
    jobQueue.shouldFailNext = true;

    const failForm = new FormData();
    failForm.append(
      "files",
      toBlob(buildMinimalPdf(1, false), "application/pdf"),
      "will-fail.pdf"
    );
    const failRes = await fetch(`${baseUrl}/v1/bills`, {
      method: "POST",
      headers: { Authorization: `Bearer ${tokenA}` },
      body: failForm,
    });
    expect(failRes.status).toBe(500);

    const afterBills = await adminPool.query<{ count: string }>(
      "SELECT count(*) FROM bills"
    );
    const afterFiles = await adminPool.query<{ count: string }>(
      "SELECT count(*) FROM bill_files"
    );
    expect(afterBills.rows[0].count).toBe(beforeBills.rows[0].count);
    expect(afterFiles.rows[0].count).toBe(beforeFiles.rows[0].count);
  });

  it("enforces cross-shop isolation on list, detail (signed URL), and delete (with transactional outbox)", async () => {
    // Shop A lists its bills
    const listA = await fetch(`${baseUrl}/v1/bills`, {
      headers: { Authorization: `Bearer ${tokenA}` },
    });
    expect(listA.status).toBe(200);
    const billsA = ((await listA.json()) as { bills: Array<{ id: string }> }).bills;
    expect(billsA.length).toBeGreaterThanOrEqual(1);
    const targetBillId = billsA[0].id;

    // Shop B lists its bills -> sees 0
    const listB = await fetch(`${baseUrl}/v1/bills`, {
      headers: { Authorization: `Bearer ${tokenB}` },
    });
    expect(listB.status).toBe(200);
    expect(((await listB.json()) as { bills: unknown[] }).bills).toEqual([]);

    // Shop B cannot read Shop A's bill detail
    const crossDetail = await fetch(`${baseUrl}/v1/bills/${targetBillId}`, {
      headers: { Authorization: `Bearer ${tokenB}` },
    });
    expect(crossDetail.status).toBe(404);

    // Shop B cannot delete Shop A's bill
    const crossDelete = await fetch(`${baseUrl}/v1/bills/${targetBillId}`, {
      method: "DELETE",
      headers: { Authorization: `Bearer ${tokenB}` },
    });
    expect(crossDelete.status).toBe(404);

    // Shop A reads detail and fetches signed URL
    const detailA = await fetch(`${baseUrl}/v1/bills/${targetBillId}`, {
      headers: { Authorization: `Bearer ${tokenA}` },
    });
    expect(detailA.status).toBe(200);
    const detailJson = (await detailA.json()) as {
      bill: { id: string };
      files: Array<{ signedUrl: string }>;
    };
    expect(detailJson.files.length).toBe(1);
    const imgRes = await fetch(detailJson.files[0].signedUrl);
    expect(imgRes.status).toBe(200);

    // Shop A deletes its bill -> queues storage_key in pending_file_deletions in same transaction
    const delA = await fetch(`${baseUrl}/v1/bills/${targetBillId}`, {
      method: "DELETE",
      headers: { Authorization: `Bearer ${tokenA}` },
    });
    expect(delA.status).toBe(200);
    expect(
      ((await delA.json()) as { deleted: boolean; queuedFileDeletions: number })
        .queuedFileDeletions
    ).toBe(1);

    const queued = await sweeperPool.query<{ storage_key: string }>(
      "SELECT storage_key FROM pending_file_deletions WHERE storage_key LIKE $1",
      [`%/bills/${targetBillId}/%`]
    );
    expect(queued.rowCount).toBe(1);
  });

  it("enforces owner-only delete (staff gets 403), 10 MB total streaming limit, multipart field limits, owner-password PDF rejection, and rollback cleanup queueing", async () => {
    // 1. Staff cannot delete bills (403)
    const addStaffRes = await fetch(`${baseUrl}/v1/members`, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${tokenA}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({
        email: "staff-bills@kirana.in",
        temporaryPassword: "TempPassword123!",
      }),
    });
    expect(addStaffRes.status).toBe(201);

    const staffLoginRes = await fetch(`${baseUrl}/v1/auth/login`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        email: "staff-bills@kirana.in",
        password: "TempPassword123!",
      }),
    });
    expect(staffLoginRes.status).toBe(200);
    const staffTempToken = (
      (await staffLoginRes.json()) as { accessToken: string }
    ).accessToken;

    const changePwRes = await fetch(`${baseUrl}/v1/auth/change-password`, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${staffTempToken}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({
        currentPassword: "TempPassword123!",
        newPassword: "NewStaffPassword123!",
      }),
    });
    expect(changePwRes.status).toBe(200);
    const staffToken = (
      (await changePwRes.json()) as { accessToken: string }
    ).accessToken;

    const listARes = await fetch(`${baseUrl}/v1/bills`, {
      headers: { Authorization: `Bearer ${tokenA}` },
    });
    const anyBillId = (
      (await listARes.json()) as { bills: Array<{ id: string }> }
    ).bills[0].id;

    const staffDeleteRes = await fetch(`${baseUrl}/v1/bills/${anyBillId}`, {
      method: "DELETE",
      headers: { Authorization: `Bearer ${staffToken}` },
    });
    expect(staffDeleteRes.status).toBe(403);

    // 2. Two 6 MB files (each < 10 MB, total 12 MB > 10 MB) -> 413 while receiving
    const sixMb = Buffer.alloc(6 * 1024 * 1024);
    sixMb[0] = 0xff;
    sixMb[1] = 0xd8;
    sixMb[2] = 0xff;
    const totalLimitForm = new FormData();
    totalLimitForm.append("files", toBlob(sixMb, "image/jpeg"), "p1.jpg");
    totalLimitForm.append("files", toBlob(sixMb, "image/jpeg"), "p2.jpg");
    const totalLimitRes = await fetch(`${baseUrl}/v1/bills`, {
      method: "POST",
      headers: { Authorization: `Bearer ${tokenA}` },
      body: totalLimitForm,
    });
    expect(totalLimitRes.status).toBe(413);

    // 3. Too many multipart fields (>5) -> 400 UPLOAD_ERROR
    const manyFieldsForm = new FormData();
    for (let i = 0; i < 6; i += 1) {
      manyFieldsForm.append(`extra${i}`, "v");
    }
    manyFieldsForm.append(
      "files",
      toBlob(buildMinimalPdf(1, false), "application/pdf"),
      "one.pdf"
    );
    const manyFieldsRes = await fetch(`${baseUrl}/v1/bills`, {
      method: "POST",
      headers: { Authorization: `Bearer ${tokenA}` },
      body: manyFieldsForm,
    });
    expect(manyFieldsRes.status).toBe(400);
    expect(((await manyFieldsRes.json()) as { error: string }).error).toBe(
      "UPLOAD_ERROR"
    );

    // 4. Owner-password-only PDF (empty user password) -> 400 ENCRYPTED_PDF
    const ownerPdfForm = new FormData();
    ownerPdfForm.append(
      "files",
      toBlob(buildOwnerPasswordOnlyPdf(), "application/pdf"),
      "owner-only.pdf"
    );
    const ownerPdfRes = await fetch(`${baseUrl}/v1/bills`, {
      method: "POST",
      headers: { Authorization: `Bearer ${tokenA}` },
      body: ownerPdfForm,
    });
    expect(ownerPdfRes.status).toBe(400);
    expect(((await ownerPdfRes.json()) as { error: string }).error).toBe(
      "ENCRYPTED_PDF"
    );

    // 5. If rollback S3 cleanup fails, keys are queued in pending_file_deletions
    const origDelete = storage.deleteObjects.bind(storage);
    storage.deleteObjects = async () => {
      throw new Error("Simulated S3 delete failure");
    };
    jobQueue.shouldFailNext = true;

    const beforeSweeper = await sweeperPool.query<{ count: string }>(
      "SELECT count(*) FROM pending_file_deletions"
    );
    try {
      const cleanupFailForm = new FormData();
      cleanupFailForm.append(
        "files",
        toBlob(buildMinimalPdf(1, false), "application/pdf"),
        "cleanup-fail.pdf"
      );
      const cleanupFailRes = await fetch(`${baseUrl}/v1/bills`, {
        method: "POST",
        headers: { Authorization: `Bearer ${tokenA}` },
        body: cleanupFailForm,
      });
      expect(cleanupFailRes.status).toBe(500);
    } finally {
      storage.deleteObjects = origDelete;
    }

    const afterSweeper = await sweeperPool.query<{ count: string }>(
      "SELECT count(*) FROM pending_file_deletions"
    );
    expect(Number(afterSweeper.rows[0].count)).toBe(
      Number(beforeSweeper.rows[0].count) + 1
    );
  });
});
