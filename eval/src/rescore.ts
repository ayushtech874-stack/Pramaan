import fs from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { GroundTruthBillSchema, type GroundTruthBill } from "@pramaan/shared";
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

/**
 * Re-parses and re-scores already-saved raw model outputs offline (zero API calls),
 * preserving the original v1 summary.json and writing summary-parser-<version>.json.
 */
async function rescoreSaved(modelId: ModelId) {
  const modelDir = path.join(RESULTS_DIR, modelId);
  const scores: Array<{ bill: GroundTruthBill; score: BillScore }> = [];

  for (let i = 1; i <= 10; i++) {
    const id = `syn-kirana-${String(i).padStart(3, "0")}`;
    const truth = GroundTruthBillSchema.parse(
      JSON.parse(await fs.readFile(path.join(SYNTHETIC_DIR, `${id}.json`), "utf8"))
    );
    const saved = JSON.parse(
      await fs.readFile(path.join(modelDir, `${id}.json`), "utf8")
    ) as SavedBillResult;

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
    scores.push({ bill: truth, score });
  }

  const allScores = scores.map((s) => s.score);
  const report = {
    modelId,
    parserVersion: PARSER_VERSION,
    overall: aggregateReport(allScores),
    bySlice: {
      hindi: aggregateReport(scores.filter((s) => isHindiBill(s.bill)).map((s) => s.score)),
      blurred: aggregateReport(
        scores.filter((s) => s.bill.meta.quality === "blurred").map((s) => s.score)
      ),
      rotated: aggregateReport(
        scores.filter((s) => s.bill.meta.quality === "rotated").map((s) => s.score)
      ),
    },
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
