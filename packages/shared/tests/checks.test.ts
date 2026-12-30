import { describe, expect, it } from "vitest";
import { runBillConsistencyChecks } from "../src/checks.js";

describe("Phase 4(b): Exact-Decimal Bill Consistency Checks", () => {
  it("passes a clean tax-exclusive kirana bill with free quantity excluded from amount", () => {
    const res = runBillConsistencyChecks({
      sector: "kirana",
      supplierGstin: "27AABCU9603R1ZM",
      billDate: "2026-12-15",
      todayDate: "2026-12-29",
      taxable: "500.00",
      cgst: "12.50",
      sgst: "12.50",
      igst: "0.00",
      other: "0.00",
      roundOff: "0.00",
      total: "525.00",
      lineItems: [
        {
          rowIndex: 0,
          rawName: "Sunflower Oil 1L",
          quantity: "10",
          freeQuantity: "2",
          rate: "50.00",
          discount: "0.00",
          taxRate: "5.00",
          amount: "500.00",
        },
      ],
    });

    expect(res.taxMode).toBe("exclusive");
    expect(res.hasFailures).toBe(false);
    expect(res.hasWarnings).toBe(false);
    expect(res.checks.every((c) => c.status === "pass")).toBe(true);
    expect(JSON.stringify(res).toLowerCase()).not.toMatch(/genuine|fake/);
  });

  it("detects tax-inclusive bills from totals even when line tax_amount is empty", () => {
    const res = runBillConsistencyChecks({
      sector: "kirana",
      supplierGstin: "27AABCU9603R1ZM",
      billDate: "2026-12-15",
      todayDate: "2026-12-29",
      taxable: "200.00",
      cgst: "5.00",
      sgst: "5.00",
      total: "210.00",
      lineItems: [
        {
          rowIndex: 0,
          rawName: "Biscuits MRP Pack",
          quantity: "2",
          rate: "105.00",
          taxRate: "5.00",
          taxAmount: null,
          amount: "210.00",
        },
      ],
    });

    expect(res.taxMode).toBe("inclusive");
    expect(res.hasFailures).toBe(false);
    expect(res.checks.find((c) => c.code === "BILL_TOTAL")?.status).toBe("pass");
    expect(res.checks.find((c) => c.code === "LINE_AMOUNT")?.status).toBe("pass");
  });

  it("shows 'Cannot check' when required values are missing", () => {
    const res = runBillConsistencyChecks({
      sector: "pharmacy",
      supplierGstin: null,
      billDate: null,
      total: null,
      cgst: null,
      sgst: null,
      igst: null,
      lineItems: [
        {
          rowIndex: 0,
          rawName: "Paracetamol",
          quantity: null,
          rate: "20.00",
          amount: "40.00",
          expiry: "2026-01-01",
        },
      ],
    });

    expect(res.hasFailures).toBe(false);
    for (const c of res.checks) {
      expect(c.status).toBe("cannot_check");
      expect(c.label).toBe("Cannot check");
    }
  });

  it("flags line mismatch, total mismatch (>₹1), CGST!=SGST, IGST+CGST, future date, pharmacy expiry, and warns on unusual GSTIN state code", () => {
    const res = runBillConsistencyChecks({
      sector: "pharmacy",
      supplierGstin: "99AABCU9603R1ZM", // valid format, unusual state code 99 -> warning
      billDate: "2027-01-10", // future
      todayDate: "2026-12-29",
      taxable: "100.00",
      cgst: "5.00",
      sgst: "6.00", // != cgst
      igst: "10.00", // IGST + CGST/SGST
      total: "145.00", // off by >₹1
      lineItems: [
        {
          rowIndex: 0,
          rawName: "Cough Syrup",
          quantity: "2",
          rate: "50.00",
          amount: "110.00", // expected 100.00
          expiry: "2026-12-01", // earlier than billDate
        },
      ],
    });

    expect(res.hasFailures).toBe(true);
    expect(res.hasWarnings).toBe(true);
    expect(res.checks.find((c) => c.code === "LINE_AMOUNT")?.status).toBe("fail");
    expect(res.checks.find((c) => c.code === "BILL_TOTAL")?.status).toBe("fail");
    expect(res.checks.find((c) => c.code === "TAX_SPLIT")?.status).toBe("fail");
    expect(res.checks.find((c) => c.code === "BILL_DATE")?.status).toBe("fail");
    expect(res.checks.find((c) => c.code === "PHARMACY_EXPIRY")?.status).toBe(
      "fail"
    );
    const gstinCheck = res.checks.find((c) => c.code === "GSTIN_FORMAT");
    expect(gstinCheck?.status).toBe("warning");
    expect(gstinCheck?.label).toBe("Unusual state code");
  });

  it("handles invalid GSTIN format and exact decimal arithmetic without float drift", () => {
    const res = runBillConsistencyChecks({
      supplierGstin: "NOT-A-GSTIN",
      billDate: "2026-12-20",
      todayDate: "2026-12-29",
      taxable: "59.97",
      cgst: "0.00",
      sgst: "0.00",
      total: "59.97",
      lineItems: [
        {
          rowIndex: 0,
          rawName: "Soap",
          quantity: "3",
          rate: "19.99",
          amount: "59.97",
        },
      ],
    });

    expect(res.checks.find((c) => c.code === "GSTIN_FORMAT")?.status).toBe(
      "fail"
    );
    expect(res.checks.find((c) => c.code === "LINE_AMOUNT")?.status).toBe(
      "pass"
    );
    expect(res.checks.find((c) => c.code === "BILL_TOTAL")?.status).toBe("pass");
  });

  it("returns 'Cannot check' when only one of CGST or SGST is present", () => {
    const res = runBillConsistencyChecks({
      billDate: "2026-12-20",
      todayDate: "2026-12-29",
      taxable: "100.00",
      cgst: "5.00",
      sgst: null,
      igst: null,
      total: "110.00",
      lineItems: [
        { rowIndex: 0, rawName: "Item", quantity: "1", rate: "100.00", amount: "100.00" },
      ],
    });
    const taxCheck = res.checks.find((c) => c.code === "TAX_SPLIT");
    expect(taxCheck?.status).toBe("cannot_check");
    expect(taxCheck?.label).toBe("Cannot check");
  });

  it("uses Asia/Kolkata date for today (02:30 IST is Dec 30 even though UTC is Dec 29)", () => {
    const ist0230 = new Date("2026-12-29T21:00:00.000Z"); // 2026-12-30 02:30 IST
    const res = runBillConsistencyChecks({
      billDate: "2026-12-30",
      now: ist0230,
      taxable: "100.00",
      cgst: "0.00",
      sgst: "0.00",
      total: "100.00",
      lineItems: [
        { rowIndex: 0, rawName: "Item", quantity: "1", rate: "100.00", amount: "100.00" },
      ],
    });
    expect(res.checks.find((c) => c.code === "BILL_DATE")?.status).toBe("pass");
  });

  it("catches wrong taxable amount on exclusive bills, missing line amount in inclusive bills, and 'neither' mode", () => {
    // 1. Wrong taxable on tax-exclusive bill
    const wrongTaxable = runBillConsistencyChecks({
      billDate: "2026-12-20",
      todayDate: "2026-12-29",
      taxable: "90.00", // line sum is 100.00!
      cgst: "5.00",
      sgst: "5.00",
      total: "110.00",
      lineItems: [
        { rowIndex: 0, rawName: "Item", quantity: "1", rate: "100.00", amount: "100.00" },
      ],
    });
    expect(wrongTaxable.hasFailures).toBe(true);
    expect(
      wrongTaxable.checks.some(
        (c) => c.field === "totals.taxable" && c.status === "fail"
      )
    ).toBe(true);

    // 2. Missing line amount when tax is present -> Cannot check total
    const missingLine = runBillConsistencyChecks({
      billDate: "2026-12-20",
      todayDate: "2026-12-29",
      cgst: "5.00",
      sgst: "5.00",
      total: "110.00",
      lineItems: [
        { rowIndex: 0, rawName: "Item A", quantity: "1", rate: "50.00", amount: "50.00" },
        { rowIndex: 1, rawName: "Item B", quantity: "1", rate: "50.00", amount: null },
      ],
    });
    expect(missingLine.checks.find((c) => c.code === "BILL_TOTAL")?.status).toBe(
      "cannot_check"
    );

    // 3. Neither inclusive nor exclusive fits -> says neither fits
    const neitherFits = runBillConsistencyChecks({
      sector: "other",
      billDate: "2026-12-20",
      todayDate: "2026-12-29",
      taxable: "100.00",
      cgst: "5.00",
      sgst: "5.00",
      total: "150.00",
      lineItems: [
        { rowIndex: 0, rawName: "Item", quantity: "1", rate: "100.00", amount: "100.00" },
      ],
    });
    expect(neitherFits.taxMode).toBe("neither");
    const totalCheck = neitherFits.checks.find((c) => c.code === "BILL_TOTAL");
    expect(totalCheck?.status).toBe("fail");
    expect(totalCheck?.message.toLowerCase()).toContain("neither");
  });

  it("enforces tiered line tolerances: pass <= ₹0.05, warning <= ₹0.50, fail > ₹0.50", () => {
    const res = runBillConsistencyChecks({
      billDate: "2026-12-20",
      todayDate: "2026-12-29",
      total: "60.85",
      lineItems: [
        { rowIndex: 0, rawName: "Pass 0.04", quantity: "1", rate: "20.00", amount: "20.04" },
        { rowIndex: 1, rawName: "Warn 0.30", quantity: "1", rate: "20.00", amount: "20.30" },
        { rowIndex: 2, rawName: "Fail 0.51", quantity: "1", rate: "20.00", amount: "20.51" },
      ],
    });
    const lineChecks = res.checks.filter((c) => c.code === "LINE_AMOUNT");
    expect(lineChecks[0].status).toBe("pass");
    expect(lineChecks[1].status).toBe("warning");
    expect(lineChecks[2].status).toBe("fail");
  });
});
