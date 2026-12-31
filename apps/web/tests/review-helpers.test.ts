import { describe, expect, it } from "vitest";
import {
  displayOrDash,
  findLineDetailById,
  formatBaseQuantityWithUnit,
  formatDecimalMin2,
  formatQuantityDisplay,
  formatQuantityWithUnit,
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

  it("formats NUMERIC(12,4) quantities and rates without trailing .0000 clutter", () => {
    expect(formatQuantityDisplay("4.0000")).toBe("4");
    expect(formatQuantityDisplay("4000.0000")).toBe("4000");
    expect(formatQuantityDisplay("4.5000")).toBe("4.5");
    expect(formatQuantityDisplay("0.2500")).toBe("0.25");
    expect(formatQuantityDisplay("0.0000")).toBe("0");
    expect(formatQuantityDisplay("-0.0000")).toBe("0");
    expect(formatQuantityDisplay("1000")).toBe("1000");
    expect(formatQuantityDisplay(null)).toBe("");

    expect(formatQuantityWithUnit("4.0000", "bag")).toBe("4 bag");
    expect(formatQuantityWithUnit("2.5000", "kg")).toBe("2.5 kg");
    expect(formatQuantityWithUnit("10.0000", null)).toBe("10");
    expect(formatQuantityWithUnit(null, "bag")).toBe("");

    expect(formatBaseQuantityWithUnit("4000.0000", "g")).toBe("4000 g");
    expect(formatBaseQuantityWithUnit("1.5000", "ml")).toBe("1.5 ml");

    expect(formatDecimalMin2("25.0000")).toBe("25.00");
    expect(formatDecimalMin2("25.5000")).toBe("25.50");
    expect(formatDecimalMin2("25.1250")).toBe("25.125");
    expect(formatDecimalMin2("0.0000")).toBe("0.00");
    expect(formatDecimalMin2("-0.5000")).toBe("-0.50");
    expect(formatDecimalMin2(null)).toBe("");
  });

  it("does not flag unsaved changes when formatted form numbers match DB NUMERIC(12,4) strings", () => {
    const savedBill = {
      supplier_name: "Mahalaxmi Provision Mart",
      supplier_gstin: null,
      number: "SYN-17",
      bill_date: "2026-10-03",
      taxable: "560.00",
      cgst: "20.45",
      sgst: "20.45",
      igst: null,
      other: null,
      round_off: "0.00",
      total: "600.90",
    };
    const savedLines = [
      {
        id: "line-salt",
        row_index: 0,
        raw_name: "TATA SALT 1 KG",
        quantity: "4.0000",
        free_quantity: null,
        unit: "bag",
        rate: "25.0000",
        discount: null,
        tax_rate: "0.00",
        amount: "100.00",
      },
    ];
    const formattedHeader = {
      supplierName: "Mahalaxmi Provision Mart",
      supplierGstin: "",
      billNumber: "SYN-17",
      billDate: "2026-10-03",
      taxable: formatDecimalMin2(savedBill.taxable),
      cgst: formatDecimalMin2(savedBill.cgst),
      sgst: formatDecimalMin2(savedBill.sgst),
      igst: "",
      other: "",
      roundOff: formatDecimalMin2(savedBill.round_off),
      total: formatDecimalMin2(savedBill.total),
    };
    const formattedLines = [
      {
        id: "line-salt",
        rowIndex: 0,
        rawName: "TATA SALT 1 KG",
        quantity: formatQuantityDisplay(savedLines[0].quantity),
        freeQuantity: "",
        unit: "bag",
        rate: formatDecimalMin2(savedLines[0].rate),
        discount: "",
        taxRate: formatDecimalMin2(savedLines[0].tax_rate),
        amount: formatDecimalMin2(savedLines[0].amount),
      },
    ];

    expect(
      hasUnsavedBillChanges(savedBill, savedLines, formattedHeader, formattedLines)
    ).toBe(false);
    expect(
      hasUnsavedBillChanges(savedBill, savedLines, formattedHeader, [
        { ...formattedLines[0], quantity: "5" },
      ])
    ).toBe(true);
  });
});
