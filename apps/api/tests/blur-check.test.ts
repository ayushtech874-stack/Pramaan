import fs from "node:fs/promises";
import path from "node:path";
import sharp from "sharp";
import { describe, expect, it } from "vitest";
import { ALL_SYNTHETIC_SPECS } from "../../../eval/src/generate-synthetic.js";
import {
  BLUR_LAPLACIAN_VARIANCE_THRESHOLD,
  computeImageBlurScore,
  validateBillUpload,
} from "../src/modules/bills/file-validation.js";

describe("Phase 7(b) Blur Fix: Signed Top-Tile Laplacian on RGBA, Wide Margins & Synthetic Dev/Test Splits", () => {
  it("does NOT flag RGBA clean synthetic bill syn-kirana-017.png as blurry, and flags blurred ones", async () => {
    const clean17 = await fs.readFile(
      path.resolve(process.cwd(), "eval/synthetic/syn-kirana-017.png")
    );
    const meta17 = await sharp(clean17).metadata();
    expect(meta17.channels).toBe(4); // RGBA image that broke Sharp convolve

    const uploadedClean = await validateBillUpload([
      { buffer: clean17 },
    ]);
    expect(uploadedClean.blurWarning).toBe(false);

    const blurred16 = await fs.readFile(
      path.resolve(process.cwd(), "eval/synthetic/syn-kirana-016.png")
    );
    const uploadedBlur = await validateBillUpload([
      { buffer: blurred16 },
    ]);
    expect(uploadedBlur.blurWarning).toBe(true);
  });

  it("does NOT flag a sharp bill with very wide blank white margins", async () => {
    // 1000x1000 white canvas with crisp dark text only in top ~18%
    const svg = `
      <svg xmlns="http://www.w3.org/2000/svg" width="1000" height="1000">
        <rect width="1000" height="1000" fill="#ffffff"/>
        <text x="60" y="70" font-family="DejaVu Sans" font-size="22" font-weight="bold" fill="#111111">SHARMA GENERAL STORE</text>
        <text x="60" y="105" font-family="DejaVu Sans" font-size="16" fill="#111111">Amul Taaza 500ml  10 pkt  28.00  280.00</text>
        <text x="60" y="135" font-family="DejaVu Sans" font-size="16" fill="#111111">Tata Salt 1kg      5 pkt   25.00  125.00</text>
      </svg>`;
    const wideMarginPng = await sharp(Buffer.from(svg)).png().toBuffer();
    const score = await computeImageBlurScore(wideMarginPng);
    expect(score).toBeGreaterThanOrEqual(BLUR_LAPLACIAN_VARIANCE_THRESHOLD);
  });

  it("separates blurred from clean/rotated bills across dev (26) and held-out test (14) synthetic bills", async () => {
    for (const splitFilter of ["dev", "test"] as const) {
      const subset = ALL_SYNTHETIC_SPECS.filter(
        (s) => s.bill.meta.split === splitFilter
      );
      expect(subset.length).toBeGreaterThan(0);

      for (const spec of subset) {
        const id = spec.bill.meta.bill_id;
        const buf = await fs.readFile(
          path.resolve(process.cwd(), "eval/synthetic", `${id}.png`)
        );
        const score = await computeImageBlurScore(buf);
        const flagged = score < BLUR_LAPLACIAN_VARIANCE_THRESHOLD;
        if (spec.bill.meta.quality === "blurred") {
          expect(flagged, `${id} (${splitFilter}) should be blurry (score=${score})`).toBe(true);
        } else {
          expect(flagged, `${id} (${splitFilter}, ${spec.bill.meta.quality}) should NOT be blurry (score=${score})`).toBe(false);
        }
      }
    }
  });
});
