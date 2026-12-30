import { describe, expect, it } from "vitest";
import { computeMonthlySpendReport, type ReportBillInput } from "../src/reports.js";

describe("Phase 6(a): Exact-Decimal Spend Calculation & Reconciliation", () => {
  it("reconciles mixed GST rates (inclusive, tax_rate only), no taxable amount, and negative round_off", () => {
    const bills: ReportBillInput[] = [
      // Bill 1: Tax-inclusive, mixed GST rates (5% and 18%), taxable is NULL, negative round_off -0.50
      // Line 1: 105.00 @ 5% -> pre-tax = 100.00 (tax = 5.00)
      // Line 2: 236.00 @ 18% -> pre-tax = 200.00 (tax = 36.00)
      // Total tax = 41.00 (cgst 20.50 + sgst 20.50), round_off = -0.50 -> total = 340.50
      {
        id: "b1",
        sector: "kirana",
        supplierId: "s1",
        supplierGstin: null,
        number: "INC-1",
        billDate: "2026-12-10",
        taxable: null,
        cgst: "20.50",
        sgst: "20.50",
        igst: "0.00",
        other: "10.00",
        roundOff: "-0.50",
        total: "350.50",
        duplicateOfBillId: null,
        isMock: false,
        lineItems: [
          {
            id: "l1",
            rawName: "Atta 5kg",
            productId: "p1",
            productName: "Aashirvaad Atta 5kg",
            categoryId: "c1",
            categoryName: "Staples & Grains",
            brandId: "br1",
            brandName: "Aashirvaad",
            quantity: "1",
            freeQuantity: null,
            rate: "105.00",
            discount: null,
            taxRate: "5.00",
            taxAmount: null,
            amount: "105.00",
            expiry: null,
          },
          {
            id: "l2",
            rawName: "Soap",
            productId: null,
            productName: null,
            categoryId: null,
            categoryName: null,
            brandId: null,
            brandName: null,
            quantity: "2",
            freeQuantity: null,
            rate: "118.00",
            discount: null,
            taxRate: "18.00",
            taxAmount: null,
            amount: "236.00",
            expiry: null,
          },
        ],
      },
      // Bill 2: Tax-exclusive, taxable = 500.00, tax = 25.00, total = 525.00
      {
        id: "b2",
        sector: "kirana",
        supplierId: "s2",
        supplierGstin: null,
        number: "EXC-1",
        billDate: "2026-12-15",
        taxable: "500.00",
        cgst: "12.50",
        sgst: "12.50",
        igst: "0.00",
        other: "0.00",
        roundOff: "0.00",
        total: "525.00",
        duplicateOfBillId: null,
        isMock: false,
        lineItems: [
          {
            id: "l3",
            rawName: "Oil 5L",
            productId: "p2",
            productName: "Fortune Oil 5L",
            categoryId: "c2",
            categoryName: "Oil & Ghee",
            brandId: "br2",
            brandName: "Fortune",
            quantity: "1",
            freeQuantity: null,
            rate: "500.00",
            discount: null,
            taxRate: "5.00",
            taxAmount: "25.00",
            amount: "500.00",
            expiry: null,
          },
        ],
      },
    ];

    const prevBills: ReportBillInput[] = [
      {
        id: "b0",
        sector: "kirana",
        supplierId: "s1",
        supplierGstin: null,
        number: "PREV-1",
        billDate: "2026-11-20",
        taxable: "400.00",
        cgst: "0.00",
        sgst: "0.00",
        igst: "0.00",
        other: "0.00",
        roundOff: "0.00",
        total: "400.00",
        duplicateOfBillId: null,
        isMock: false,
        lineItems: [],
      },
    ];

    const report = computeMonthlySpendReport({
      month: "2026-12",
      groupBy: "category",
      currentMonthBills: bills,
      prevMonthBills: prevBills,
      undatedApprovedCount: 1,
      missingTotalApprovedCount: 2,
    });

    expect(report.summary.itemSpend).toBe("800.00");
    expect(report.summary.unexplainedDifference).toBe("0.00");
    expect(report.summary.hasUnexplainedDifference).toBe(false);
    expect(report.summary.taxTotal).toBe("66.00");
    expect(report.summary.other).toBe("10.00");
    expect(report.summary.roundOff).toBe("-0.50");
    expect(report.summary.grandTotal).toBe("875.50");

    expect(report.rows.find((r) => r.name === "Uncategorised")?.spend).toBe("200.00");
    expect(report.rows.find((r) => r.name === "Oil & Ghee")?.spend).toBe("500.00");
    expect(report.rows.find((r) => r.name === "Staples & Grains")?.spend).toBe("100.00");

    expect(report.comparison.prevGrandTotal).toBe("400.00");
    expect(report.comparison.deltaAmount).toBe("475.50");
    expect(report.warnings.undatedApprovedCount).toBe(1);
    expect(report.warnings.missingTotalApprovedCount).toBe(2);
  });

  it("flags Unexplained difference > Rs 1 on a mismatched approved bill ('neither' mode) and warns on duplicates", () => {
    const bills: ReportBillInput[] = [
      {
        id: "bad-1",
        sector: "kirana",
        supplierId: "s1",
        supplierGstin: null,
        number: "DUP-1",
        billDate: "2026-12-05",
        taxable: "100.00",
        cgst: "5.00",
        sgst: "5.00",
        igst: "0.00",
        other: "0.00",
        roundOff: "0.00",
        total: "150.00", // Mismatch: 100 + 10 = 110, unexplained = +40.00
        duplicateOfBillId: null,
        isMock: false,
        lineItems: [
          {
            id: "l1",
            rawName: "Item A",
            productId: null,
            productName: null,
            categoryId: null,
            categoryName: null,
            brandId: null,
            brandName: null,
            quantity: "1",
            freeQuantity: null,
            rate: "100.00",
            discount: null,
            taxRate: null,
            taxAmount: null,
            amount: "100.00",
            expiry: null,
          },
        ],
      },
      {
        id: "dup-2",
        sector: "kirana",
        supplierId: "s1",
        supplierGstin: null,
        number: "DUP-1",
        billDate: "2026-12-05",
        taxable: "100.00",
        cgst: "0.00",
        sgst: "0.00",
        igst: "0.00",
        other: "0.00",
        roundOff: "0.00",
        total: "100.00",
        duplicateOfBillId: "bad-1",
        isMock: false,
        lineItems: [
          {
            id: "l2",
            rawName: "Item B",
            productId: null,
            productName: null,
            categoryId: null,
            categoryName: null,
            brandId: null,
            brandName: null,
            quantity: "1",
            freeQuantity: null,
            rate: "100.00",
            discount: null,
            taxRate: null,
            taxAmount: null,
            amount: "100.00",
            expiry: null,
          },
        ],
      },
    ];

    const report = computeMonthlySpendReport({
      month: "2026-12",
      groupBy: "brand",
      currentMonthBills: bills,
      prevMonthBills: [],
      undatedApprovedCount: 0,
      missingTotalApprovedCount: 0,
    });

    expect(report.summary.unexplainedDifference).toBe("40.00");
    expect(report.summary.hasUnexplainedDifference).toBe(true);
    expect(report.summary.unexplainedBillIds).toEqual(["bad-1"]);
    expect(report.warnings.duplicateWarningCount).toBe(2);
    expect(report.rows[0].name).toBe("Unbranded");
  });
});
