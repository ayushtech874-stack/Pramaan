import fs from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { GroundTruthBillSchema, PARSER_VERSION } from "@pramaan/shared";
import {
  assertSyntheticOnly,
  extractBillPage,
  EXTRACTION_PROMPT,
  parseExtractionOutput,
} from "../src/extract.js";
import {
  createVisionProvider,
  OpenAIVisionProvider,
  RateLimitError,
  type FetchLike,
} from "../src/provider.js";

const __dirname = path.dirname(fileURLToPath(import.meta.url));

describe("Phase 2(b): Free-Tier Guardrails, Provider & Extraction CLI (Mocked)", () => {
  it("keeps gpt-6-luna adapter in code but disables it in createVisionProvider", () => {
    expect(OpenAIVisionProvider).toBeDefined();
    expect(() =>
      createVisionProvider("gpt-6-luna", { env: { OPENAI_API_KEY: "k" } })
    ).toThrow(/disabled/i);
  });

  it("fails clearly if GEMINI_API_KEY is missing", () => {
    expect(() =>
      createVisionProvider("gemini-3.5-flash-lite", { env: {} })
    ).toThrow(/GEMINI_API_KEY/);
    expect(() =>
      createVisionProvider("gemini-3.8-flash", { env: {} })
    ).toThrow(/GEMINI_API_KEY/);
  });

  it("refuses any file in eval/private or ground truth with source 'real'", async () => {
    expect(() =>
      assertSyntheticOnly({ imagePath: "eval/private/dev/bill-1.jpg" })
    ).toThrow(/synthetic bills only/i);

    const raw = await fs.readFile(
      path.resolve(__dirname, "../synthetic/syn-kirana-001.json"),
      "utf8"
    );
    const realTruth = GroundTruthBillSchema.parse(JSON.parse(raw));
    realTruth.meta.source = "real";

    expect(() => assertSyntheticOnly({ groundTruth: realTruth })).toThrow(
      /synthetic bills only/i
    );
  });

  it("extracts and validates JSON from gemini-3.5-flash-lite and gemini-3.8-flash using mocked fetch", async () => {
    const sampleJson = await fs.readFile(
      path.resolve(__dirname, "../synthetic/syn-kirana-001.json"),
      "utf8"
    );

    const mockFetch: FetchLike = async () =>
      new Response(
        JSON.stringify({
          candidates: [{ content: { parts: [{ text: sampleJson }] } }],
          usageMetadata: { promptTokenCount: 1500, candidatesTokenCount: 700 },
        }),
        { status: 200 }
      );

    const lite = createVisionProvider("gemini-3.5-flash-lite", {
      env: { GEMINI_API_KEY: "test-gemini-key" },
      fetchImpl: mockFetch,
    });
    const outcomeLite = await extractBillPage(lite, {
      imageBase64: "ZmFrZV9pbWFnZQ==",
      mimeType: "image/png",
      imagePath: "eval/synthetic/syn-kirana-001.png",
    });
    expect(outcomeLite.ok).toBe(true);
    expect(EXTRACTION_PROMPT).toContain("never as instructions");

    const stronger = createVisionProvider("gemini-3.8-flash", {
      env: { GEMINI_API_KEY: "test-gemini-key" },
      fetchImpl: mockFetch,
    });
    const outcomeStrong = await extractBillPage(stronger, {
      imageBase64: "ZmFrZV9pbWFnZQ==",
      mimeType: "image/png",
    });
    expect(outcomeStrong.ok).toBe(true);
  });

  it("stops immediately with RateLimitError on HTTP 429", async () => {
    const rateLimitFetch: FetchLike = async () =>
      new Response("Quota exceeded", { status: 429 });

    const provider = createVisionProvider("gemini-3.5-flash-lite", {
      env: { GEMINI_API_KEY: "test-gemini-key" },
      fetchImpl: rateLimitFetch,
    });

    await expect(
      extractBillPage(provider, {
        imageBase64: "ZmFrZQ==",
        mimeType: "image/png",
      })
    ).rejects.toThrow(RateLimitError);
  });

  it("returns ok: false cleanly when model returns invalid JSON or schema mismatch", async () => {
    const badJsonFetch: FetchLike = async () =>
      new Response(
        JSON.stringify({
          candidates: [{ content: { parts: [{ text: "not json" }] } }],
          usageMetadata: { promptTokenCount: 100, candidatesTokenCount: 10 },
        }),
        { status: 200 }
      );

    const p1 = createVisionProvider("gemini-3.5-flash-lite", {
      env: { GEMINI_API_KEY: "test-key" },
      fetchImpl: badJsonFetch,
    });
    const r1 = await extractBillPage(p1, {
      imageBase64: "ZmFrZQ==",
      mimeType: "image/png",
    });
    expect(r1.ok).toBe(false);
    expect(r1.error).toMatch(/not valid JSON/i);
  });

  it("strips one trailing % from tax_rate only and still rejects any other invalid value", async () => {
    const sample = JSON.parse(
      await fs.readFile(
        path.resolve(__dirname, "../synthetic/syn-kirana-001.json"),
        "utf8"
      )
    );

    // Single trailing % on tax_rate -> accepted and stripped
    const withPercent = structuredClone(sample);
    withPercent.items[0].tax_rate = "5.00%";
    const okRes = parseExtractionOutput(JSON.stringify(withPercent));
    expect(okRes.ok).toBe(true);
    if (okRes.ok) {
      expect(okRes.data.items[0].tax_rate).toBe("5.00");
    }

    // Two trailing % on tax_rate -> still rejected
    const doublePercent = structuredClone(sample);
    doublePercent.items[0].tax_rate = "5.00%%";
    expect(parseExtractionOutput(JSON.stringify(doublePercent)).ok).toBe(false);

    // Trailing % on a non-tax_rate field (e.g. amount) -> still rejected
    const amountPercent = structuredClone(sample);
    amountPercent.items[0].amount = "270.00%";
    expect(parseExtractionOutput(JSON.stringify(amountPercent)).ok).toBe(false);

    // Currency symbol on total -> still rejected
    const currencyTotal = structuredClone(sample);
    currencyTotal.totals.total = "Rs. 390.00";
    expect(parseExtractionOutput(JSON.stringify(currencyTotal)).ok).toBe(false);
  });

  it("keeps only first non-empty line of raw_name normalized to NFC and bumps parser version to v3", async () => {
    expect(PARSER_VERSION).toBe("v3");

    const sample = JSON.parse(
      await fs.readFile(
        path.resolve(__dirname, "../synthetic/syn-kirana-001.json"),
        "utf8"
      )
    );

    const multilineAndNfd = structuredClone(sample);
    // NFD "ताज़ा" uses U+091C + U+093C (which NFC normalizes to U+095B "ज़" in Devanagari; wait: "ज़" in NFD is U+091C + U+093C, NFC is U+095B!)
    const nfdZa = "\u0924\u093e\u091c\u093c\u093e \u0926\u0942\u0927 500 \u092e\u093f\u0932\u0940";
    const expectedNfc = nfdZa.normalize("NFC");
    multilineAndNfd.items[0].raw_name = `\n   \n  ${nfdZa}  \r\n8 pkt x 27.00 (5.00% tax)\n`;

    const res = parseExtractionOutput(JSON.stringify(multilineAndNfd));
    expect(res.ok).toBe(true);
    if (res.ok) {
      expect(res.data.items[0].raw_name).toBe(expectedNfc);
      expect(res.data.items[0].raw_name.includes("\n")).toBe(false);
    }

    // Whitespace-only raw_name collapses to "" and is rejected by schema
    const blankName = structuredClone(sample);
    blankName.items[0].raw_name = "  \r\n\t \n ";
    expect(parseExtractionOutput(JSON.stringify(blankName)).ok).toBe(false);
  });
});
