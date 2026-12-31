import { describe, expect, it } from "vitest";
import {
  displayOrDash,
  findLineDetailById,
  formatBaseQuantityWithUnit,
  getBillOriginBanner,
  hasUnsavedBillChanges,
} from "../src/lib/review-helpers";

describe("Phase 5(c): Review Screen Helpers (id-only lookup, dirty check, base_unit display)", () => {
  it("matches line items strictly by id and never falls back to array index", () => {
    const saved = [
      { id: "line-1", name: "Item 1" },
      { id: "line-2", name: "Item 2" },
    ];
    expect(findLineDetailById(saved, "line-2")?.name).toBe("Item 2");
    // Unsaved new row (id undefined) must return undefined, NOT saved[0]
    expect(findLineDetailById(saved, undefined)).toBeUndefined();
    expect(findLineDetailById(saved, "missing-id")).toBeUndefined();
  });

  it("formats base_quantity with its unit (g, ml, pcs, m)", () => {
    expect(formatBaseQuantityWithUnit("25000", "g")).toBe("25000 g");
    expect(formatBaseQuantityWithUnit("3000", "ml")).toBe("3000 ml");
    expect(formatBaseQuantityWithUnit("24", "pcs")).toBe("24 pcs");
    expect(formatBaseQuantityWithUnit(null, "g")).toBe("");
  });

  it("detects unsaved header or line edits so matching/confirming stays disabled until saved", () => {
    const savedBill = {
      supplier_name: "Test Traders",
      supplier_gstin: null,
      number: "INV-1",
      bill_date: "2026-12-20",
      taxable: "100.00",
      cgst: null,
      sgst: null,
      igst: null,
      other: null,
      round_off: null,
      total: "100.00",
    };
    const savedLines = [
      {
        id: "line-1",
        row_index: 0,
        raw_name: "Sugar 1kg",
        quantity: "2",
        free_quantity: null,
        unit: "pkt",
        rate: "50.00",
        discount: null,
        tax_rate: null,
        amount: "100.00",
      },
    ];
    const headerForm = {
      supplierName: "Test Traders",
      supplierGstin: "",
      billNumber: "INV-1",
      billDate: "2026-12-20",
      taxable: "100.00",
      cgst: "",
      sgst: "",
      igst: "",
      other: "",
      roundOff: "",
      total: "100.00",
    };
    const lineForm = [
      {
        id: "line-1",
        rowIndex: 0,
        rawName: "Sugar 1kg",
        quantity: "2",
        freeQuantity: "",
        unit: "pkt",
        rate: "50.00",
        discount: "",
        taxRate: "",
        amount: "100.00",
      },
    ];

    expect(hasUnsavedBillChanges(savedBill, savedLines, headerForm, lineForm)).toBe(false);
    expect(
      hasUnsavedBillChanges(
        savedBill,
        savedLines,
        { ...headerForm, supplierName: "Changed" },
        lineForm
      )
    ).toBe(true);
    expect(
      hasUnsavedBillChanges(savedBill, savedLines, headerForm, [
        ...lineForm,
        {
          rowIndex: 1,
          rawName: "New Row",
          quantity: "1",
          freeQuantity: "",
          unit: "pcs",
          rate: "10",
          discount: "",
          taxRate: "",
          amount: "10",
        },
      ])
    ).toBe(true);
  });

  it("returns 'Synthetic demo bill' for live synthetic results and 'Sample data, not read from your bill' for mock results", () => {
    expect(
      getBillOriginBanner({ isMock: false, isSyntheticDemo: true })
    ).toBe("Synthetic demo bill");
    expect(
      getBillOriginBanner({ isMock: true, isSyntheticDemo: false })
    ).toBe("Sample data, not read from your bill");
    expect(
      getBillOriginBanner({ isMock: false, isSyntheticDemo: false })
    ).toBeNull();
  });

  it("formats missing or blank values as '-' via displayOrDash", () => {
    expect(displayOrDash(null)).toBe("-");
    expect(displayOrDash(undefined)).toBe("-");
    expect(displayOrDash("")).toBe("-");
    expect(displayOrDash("   ")).toBe("-");
    expect(displayOrDash("28.00")).toBe("28.00");
  });
});
