import { describe, expect, it } from "vitest";
import { SYNTHETIC_SPECS, validateSvgLayout } from "../src/generate-synthetic.js";

describe("Phase 2: Synthetic Bill Layout & Arithmetic Checks", () => {
  it("has zero overlapping or border-clipped text boxes across all 10 synthetic bills", () => {
    const allErrors: string[] = [];
    for (const spec of SYNTHETIC_SPECS) {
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
});
