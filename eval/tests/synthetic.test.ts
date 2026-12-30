import crypto from "node:crypto";
import fs from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import {
  SYNTHETIC_ALLOWLIST,
  isAllowlistedSyntheticHash,
  runBillConsistencyChecks,
} from "@pramaan/shared";
import {
  ALL_SYNTHETIC_SPECS,
  EXTENDED_SYNTHETIC_SPECS,
  PLANTED_BILL_ERRORS,
  SYNTHETIC_SPECS,
  validateSvgLayout,
} from "../src/generate-synthetic.js";
import { validateSupplierSplit } from "../src/score.js";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const SYNTHETIC_DIR = path.resolve(__dirname, "../synthetic");

describe("Phase 2 & 7(a): Synthetic Bill Layout, Allowlist & Arithmetic Checks", () => {
  it("has zero overlapping or border-clipped text boxes across all 40 synthetic bills", () => {
    const allErrors: string[] = [];
    for (const spec of ALL_SYNTHETIC_SPECS) {
      allErrors.push(...validateSvgLayout(spec));
    }
    expect(allErrors).toEqual([]);
  });

  it("uses 3 distinct layouts and keeps CGST equal to SGST on 007 and 008", () => {
    const layouts = new Set(SYNTHETIC_SPECS.map((s) => s.layout));
    expect(layouts.size).toBe(3);

    const b7 = SYNTHETIC_SPECS.find((s) => s.bill.meta.bill_id === "syn-kirana-007")!.bill;
    expect(b7.totals.cgst).toBe("80.09");
    expect(b7.totals.sgst).toBe("80.09");
    expect(b7.totals.round_off).toBe("-0.01");

    const b8 = SYNTHETIC_SPECS.find((s) => s.bill.meta.bill_id === "syn-kirana-008")!.bill;
    expect(b8.totals.cgst).toBe("91.53");
    expect(b8.totals.sgst).toBe("91.53");
    expect(b8.totals.round_off).toBe("-0.01");
  });

  it("enforces supplier-level dev/test split across all 40 bills and verifies every allowlisted hash matches a committed synthetic PNG", async () => {
    expect(ALL_SYNTHETIC_SPECS).toHaveLength(40);
    expect(validateSupplierSplit(ALL_SYNTHETIC_SPECS.map((s) => s.bill))).toEqual({
      valid: true,
      overlappingSuppliers: [],
    });

    const allowlistEntries = Object.entries(SYNTHETIC_ALLOWLIST);
    expect(allowlistEntries).toHaveLength(40);

    for (const [expectedHash, billId] of allowlistEntries) {
      const pngPath = path.join(SYNTHETIC_DIR, `${billId}.png`);
      const buf = await fs.readFile(pngPath);
      const actualHash = crypto.createHash("sha256").update(buf).digest("hex");
      expect(actualHash).toBe(expectedHash);
      expect(isAllowlistedSyntheticHash(actualHash.toUpperCase())).toBe(true);
    }

    expect(isAllowlistedSyntheticHash("0".repeat(64))).toBe(false);
  });

  it("runs consistency checks on 011..040: normal bills have zero failures and each planted bill flags its intended check", () => {
    for (const spec of EXTENDED_SYNTHETIC_SPECS) {
      const b = spec.bill;
      const summary = runBillConsistencyChecks({
        sector: "kirana",
        supplierGstin: b.supplier.gstin,
        billDate: b.bill.date,
        taxable: b.totals.taxable,
        cgst: b.totals.cgst,
        sgst: b.totals.sgst,
        igst: b.totals.igst,
        other: b.totals.other,
        roundOff: b.totals.round_off,
        total: b.totals.total,
        lineItems: b.items.map((it, idx) => ({
          rowIndex: idx,
          rawName: it.raw_name,
          quantity: it.quantity,
          freeQuantity: it.free_quantity,
          rate: it.rate,
          discount: it.discount,
          taxRate: it.tax_rate,
          taxAmount: it.tax_amount,
          amount: it.amount,
          expiry: it.expiry,
        })),
      });

      const planted = PLANTED_BILL_ERRORS[b.meta.bill_id];
      if (!planted) {
        expect(summary.hasFailures, `${b.meta.bill_id} should have no failures`).toBe(false);
      } else {
        const hit = summary.checks.find(
          (c) => c.code === planted.code && c.status === planted.status
        );
        expect(hit, `${b.meta.bill_id} should flag ${planted.code}=${planted.status}`).toBeDefined();
        if (b.meta.bill_id === "syn-kirana-015") {
          expect(summary.taxMode).not.toBe("inclusive");
        }
      }
    }
  });
});
