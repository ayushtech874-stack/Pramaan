import fs from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import {
  GroundTruthBillSchema,
  type ExtractionResult,
  type GroundTruthBill,
} from "@pramaan/shared";
import { parseExtractionOutput, PARSER_VERSION } from "./extract.js";
import type { ModelId } from "./provider.js";
import type { SavedBillResult } from "./run-eval.js";
import {
  aggregateReport,
  scoreExtraction,
  scoreFailedExtraction,
  type BillScore,
} from "./score.js";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const SYNTHETIC_DIR = path.resolve(__dirname, "../synthetic");
const RESULTS_DIR = path.resolve(__dirname, "../results");
const DEVANAGARI_RE = /[\u0900-\u097F]/;

function isHindiBill(bill: GroundTruthBill): boolean {
  if (bill.supplier.name && DEVANAGARI_RE.test(bill.supplier.name)) return true;
  return bill.items.some((it) => DEVANAGARI_RE.test(it.raw_name));
}

function collectMismatches(
  billId: string,
  split: "dev" | "test",
  truth: GroundTruthBill,
  pred: ExtractionResult
): Array<{
  billId: string;
  split: "dev" | "test";
  field: string;
  expected: string | null;
  got: string | null;
}> {
  const out: Array<{
    billId: string;
    split: "dev" | "test";
    field: string;
    expected: string | null;
    got: string | null;
  }> = [];
  const check = (field: string, exp: string | null, got: string | null) => {
    const norm = (v: string | null) =>
      v === null ? null : v.trim().replace(/\s+/g, " ");
    const ne = norm(exp);
    const ng = norm(got);
    if (ne === ng) return;
    if (ne !== null && ng !== null && /^-?\d+(\.\d+)?$/.test(ne) && /^-?\d+(\.\d+)?$/.test(ng)) {
      if (Number(ne) === Number(ng)) return;
    }
    out.push({ billId, split, field, expected: exp, got });
  };

  check("supplier.name", truth.supplier.name, pred.supplier.name);
  check("supplier.gstin", truth.supplier.gstin, pred.supplier.gstin);
  check("bill.number", truth.bill.number, pred.bill.number);
  check("bill.date", truth.bill.date, pred.bill.date);
  check("totals.taxable", truth.totals.taxable, pred.totals.taxable);
  check("totals.cgst", truth.totals.cgst, pred.totals.cgst);
  check("totals.sgst", truth.totals.sgst, pred.totals.sgst);
  check("totals.igst", truth.totals.igst, pred.totals.igst);
  check("totals.other", truth.totals.other, pred.totals.other);
  check("totals.round_off", truth.totals.round_off, pred.totals.round_off);
  check("totals.total", truth.totals.total, pred.totals.total);

  const count = Math.max(truth.items.length, pred.items.length);
  for (let i = 0; i < count; i++) {
    const ti = truth.items[i];
    const pi = pred.items[i];
    if (!ti || !pi) {
      out.push({
        billId,
        split,
        field: `items[${i}]`,
        expected: ti ? ti.raw_name : null,
        got: pi ? pi.raw_name : null,
      });
      continue;
    }
    for (const k of [
      "raw_name",
      "quantity",
      "free_quantity",
      "unit",
      "rate",
      "discount",
      "tax_rate",
      "tax_amount",
      "amount",
      "batch",
      "expiry",
    ] as const) {
      check(`items[${i}].${k}`, ti[k], pi[k]);
    }
  }
  return out;
}

/**
 * Re-parses and re-scores all already-saved raw model outputs offline (zero API calls),
 * preserving the baseline summary.json and writing summary-parser-<version>.json.
 */
async function rescoreSaved(modelId: ModelId) {
  const modelDir = path.join(RESULTS_DIR, modelId);
  const files = (await fs.readdir(SYNTHETIC_DIR))
    .filter((name) => /^syn-kirana-\d+\.json$/.test(name))
    .sort();

  const scores: Array<{
    bill: GroundTruthBill;
    split: "dev" | "test";
    score: BillScore;
  }> = [];
  const failedBillIds: string[] = [];
  const notRunBillIds: string[] = [];
  const wrongFields: Array<{
    billId: string;
    split: "dev" | "test";
    field: string;
    expected: string | null;
    got: string | null;
  }> = [];

  for (const fileName of files) {
    const id = fileName.replace(/\.json$/, "");
    const truth = GroundTruthBillSchema.parse(
      JSON.parse(await fs.readFile(path.join(SYNTHETIC_DIR, fileName), "utf8"))
    );
    const split: "dev" | "test" = truth.meta.split === "test" ? "test" : "dev";

    let saved: SavedBillResult;
    try {
      saved = JSON.parse(
        await fs.readFile(path.join(modelDir, `${id}.json`), "utf8")
      ) as SavedBillResult;
    } catch {
      notRunBillIds.push(id);
      continue;
    }

    const parsed = parseExtractionOutput(saved.rawText);
    const score = parsed.ok
      ? scoreExtraction(truth, parsed.data, {
          costUsd: saved.costUsd,
          latencyMs: saved.latencyMs,
        })
      : scoreFailedExtraction(truth, {
          costUsd: saved.costUsd,
          latencyMs: saved.latencyMs,
        });

    if (score.failed || !parsed.ok) {
      failedBillIds.push(id);
    } else {
      wrongFields.push(...collectMismatches(id, split, truth, parsed.data));
    }
    scores.push({ bill: truth, split, score });
  }

  const allScores = scores.map((s) => s.score);
  const report = {
    modelId,
    baselineParserVersion: "v2",
    baselineFile: "summary.json",
    parserVersion: PARSER_VERSION,
    totalBillsInSet: files.length,
    scoredBills: scores.length,
    failedBillIds,
    notRunBillIds,
    previouslySeenNote:
      "Offline re-score on saved raw responses (0 Gemini API calls). Test-split bills were already inspected under v2 before parser v3, so v3 test metrics are not a blind held-out result.",
    overall: aggregateReport(allScores),
    bySplit: {
      dev: aggregateReport(
        scores.filter((s) => s.split === "dev").map((s) => s.score)
      ),
      test: aggregateReport(
        scores.filter((s) => s.split === "test").map((s) => s.score)
      ),
    },
    bySlice: {
      hindi: aggregateReport(
        scores.filter((s) => isHindiBill(s.bill)).map((s) => s.score)
      ),
      blurred: aggregateReport(
        scores.filter((s) => s.bill.meta.quality === "blurred").map((s) => s.score)
      ),
      rotated: aggregateReport(
        scores.filter((s) => s.bill.meta.quality === "rotated").map((s) => s.score)
      ),
    },
    wrongFields,
  };

  await fs.writeFile(
    path.join(modelDir, `summary-parser-${PARSER_VERSION}.json`),
    `${JSON.stringify(report, null, 2)}\n`,
    "utf8"
  );
  console.log(JSON.stringify(report, null, 2));
}

rescoreSaved("gemini-3.5-flash-lite").catch((err) => {
  console.error(err);
  process.exit(1);
});
