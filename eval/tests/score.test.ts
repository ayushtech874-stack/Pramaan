import fs from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { GroundTruthBillSchema, type ExtractionResult } from "@pramaan/shared";
import {
  aggregateReport,
  charSimilarity,
  computeIoU,
  scoreExtraction,
  scoreFailedExtraction,
  validateSupplierSplit,
} from "../src/score.js";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const SYNTHETIC_DIR = path.resolve(__dirname, "../synthetic");

async function loadSyntheticFixture(id = "syn-kirana-001") {
  const raw = await fs.readFile(
    path.join(SYNTHETIC_DIR, `${id}.json`),
    "utf8"
  );
  return GroundTruthBillSchema.parse(JSON.parse(raw));
}

describe("Phase 2(a): Extraction Schema, Scorer & Synthetic Fixtures", () => {
  it("validates all 10 synthetic bills and enforces supplier-level dev/test split", async () => {
    const bills = [];
    for (let i = 1; i <= 10; i++) {
      const id = `syn-kirana-${String(i).padStart(3, "0")}`;
      const bill = await loadSyntheticFixture(id);
      const pngStat = await fs.stat(path.join(SYNTHETIC_DIR, `${id}.png`));
      expect(pngStat.size).toBeGreaterThan(1000);
      bills.push(bill);
    }

    expect(bills).toHaveLength(10);
    expect(validateSupplierSplit(bills)).toEqual({
      valid: true,
      overlappingSuppliers: [],
    });
  });

  it("scores all 11 header/total fields including totals.other and reports key headers + null-to-null separately", async () => {
    const truth = await loadSyntheticFixture("syn-kirana-002"); // has totals.other = "20.00"
    const pred: ExtractionResult = structuredClone(truth);
    pred.totals.other = "99.00"; // wrong totals.other, but all 5 key headers still match!

    const score = scoreExtraction(truth, pred);
    expect(score.headerTotal).toBe(11);
    expect(score.keyHeaderTotal).toBe(5);
    expect(score.keyHeaderAccuracy).toBe(1);
    expect(score.headerMatched).toBe(10);
    expect(score.nullToNullMatches).toBeGreaterThan(0);
    expect(score.nonNullMatched).toBeLessThan(score.nonNullTotal);
  });

  it("counts invented values where ground truth is null as errors", async () => {
    const truth = await loadSyntheticFixture("syn-kirana-001");
    const predicted: ExtractionResult = structuredClone(truth);
    predicted.totals.igst = "0.00";
    predicted.items[0].tax_amount = "12.86";

    const score = scoreExtraction(truth, predicted);
    expect(score.inventedNullErrors).toBe(2);
    expect(score.headerAccuracy).toBeLessThan(1);
    expect(score.lineItemFullAccuracy).toBe(0.5);
  });

  it("matches rows using character-level name similarity plus quantity and amount", async () => {
    expect(charSimilarity("amul taaza 500ml", "amul taza 500ml")).toBeGreaterThan(0.9);

    const truth = await loadSyntheticFixture("syn-kirana-001");
    const predicted: ExtractionResult = structuredClone(truth);
    // Slight OCR typo in name, same quantity & amount -> still matches row 0!
    predicted.items[0].raw_name = "AMUL TAZA 500ML";

    const score = scoreExtraction(truth, predicted);
    expect(score.lineMatched).toBe(2);
    expect(score.linePrecision).toBe(1);
    expect(score.lineRecall).toBe(1);
  });

  it("computes precision/recall for missing/invented rows and aggregates failed extractions as 0", async () => {
    const b1 = await loadSyntheticFixture("syn-kirana-001");
    const b2 = await loadSyntheticFixture("syn-kirana-002");

    const pred1: ExtractionResult = structuredClone(b1);
    pred1.items = [
      pred1.items[0],
      {
        raw_name: "INVENTED ITEM 500G",
        quantity: "1",
        free_quantity: null,
        unit: "pcs",
        rate: "99.00",
        discount: null,
        tax_rate: null,
        tax_amount: null,
        amount: "99.00",
        batch: null,
        expiry: null,
      },
    ];

    const s1 = scoreExtraction(b1, pred1, { costUsd: 0, latencyMs: 1000 });
    const s2Failed = scoreFailedExtraction(b2, { costUsd: 0, latencyMs: 500 });

    const report = aggregateReport([s1, s2Failed]);
    expect(report.totalBills).toBe(2);
    expect(report.failedBills).toBe(1);
    expect(report.schemaValidRate).toBe(0.5);
    expect(report.keyHeaderAccuracy).toBe(0.5);
    expect(report.lineRecall).toBe(0.25); // 1 matched out of 4 total true items
    expect(report.avgLatencyMs).toBe(750);
  });

  it("computes bounding-box IoU and penalizes mismatched pages or shifted boxes", () => {
    const boxA = { page: 1, box: [100, 100, 200, 200] as [number, number, number, number] };
    const boxShifted = { page: 1, box: [100, 150, 200, 250] as [number, number, number, number] };
    const boxWrongPage = { page: 2, box: [100, 100, 200, 200] as [number, number, number, number] };

    expect(computeIoU(boxA, boxShifted)).toBeCloseTo(1 / 3, 5);
    expect(computeIoU(boxA, boxWrongPage)).toBe(0);
  });
});
