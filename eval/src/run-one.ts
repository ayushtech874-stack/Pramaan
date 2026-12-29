import fs from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { GroundTruthBillSchema } from "@pramaan/shared";
import { assertSyntheticOnly, extractBillPage } from "./extract.js";
import { createVisionProvider, type ModelId } from "./provider.js";
import { scoreExtraction, scoreFailedExtraction } from "./score.js";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const SYNTHETIC_DIR = path.resolve(__dirname, "../synthetic");

async function main() {
  const [, , modelArg, billId] = process.argv;
  if (!modelArg || !billId) {
    console.error("Usage: npx tsx eval/src/run-one.ts <modelId> <billId>");
    process.exit(1);
  }

  const modelId = modelArg as ModelId;
  const imagePath = path.join(SYNTHETIC_DIR, `${billId}.png`);
  const truthPath = path.join(SYNTHETIC_DIR, `${billId}.json`);

  const truth = GroundTruthBillSchema.parse(
    JSON.parse(await fs.readFile(truthPath, "utf8"))
  );
  assertSyntheticOnly({ imagePath, groundTruth: truth });

  const imageBase64 = (await fs.readFile(imagePath)).toString("base64");
  const provider = createVisionProvider(modelId);
  const outcome = await extractBillPage(provider, {
    imageBase64,
    mimeType: "image/png",
    imagePath,
    groundTruth: truth,
  });

  const score =
    outcome.ok && outcome.data
      ? scoreExtraction(truth, outcome.data, {
          costUsd: outcome.costUsd,
          latencyMs: outcome.latencyMs,
        })
      : scoreFailedExtraction(truth, {
          costUsd: outcome.costUsd,
          latencyMs: outcome.latencyMs,
        });

  console.log(
    JSON.stringify(
      {
        billId,
        modelId,
        source: truth.meta.source,
        ok: outcome.ok,
        error: outcome.error ?? null,
        usage: outcome.usage,
        latencyMs: outcome.latencyMs,
        extracted: outcome.data ?? null,
        score,
      },
      null,
      2
    )
  );
}

main().catch((err) => {
  console.error(err instanceof Error ? err.message : err);
  process.exit(1);
});
