import { runBillConsistencyChecks } from "./checks.js";
import type { Sector } from "./index.js";

export type SpendGroupBy = "category" | "brand" | "product";

export interface ReportLineInput {
  id: string;
  rawName: string;
  productId: string | null;
  productName: string | null;
  categoryId: string | null;
  categoryName: string | null;
  brandId: string | null;
  brandName: string | null;
  quantity: string | null;
  freeQuantity: string | null;
  rate: string | null;
  discount: string | null;
  taxRate: string | null;
  taxAmount: string | null;
  amount: string | null;
  expiry: string | null;
}

export interface ReportBillInput {
  id: string;
  sector: Sector;
  supplierId: string | null;
  supplierGstin: string | null;
  number: string | null;
  billDate: string | null;
  taxable: string | null;
  cgst: string | null;
  sgst: string | null;
  igst: string | null;
  other: string | null;
  roundOff: string | null;
  total: string | null;
  duplicateOfBillId: string | null;
  isMock: boolean;
  lineItems: ReportLineInput[];
}

export interface SpendGroupRow {
  key: string;
  id: string | null;
  name: string;
  spend: string;
  sharePercent: number;
  billCount: number;
  lineCount: number;
}

export interface MonthlySpendReport {
  month: string;
  prevMonth: string;
  groupBy: SpendGroupBy;
  summary: {
    itemSpend: string;
    unexplainedDifference: string;
    hasUnexplainedDifference: boolean;
    unexplainedBillIds: string[];
    cgst: string;
    sgst: string;
    igst: string;
    taxTotal: string;
    other: string;
    roundOff: string;
    grandTotal: string;
    billCount: number;
  };
  comparison: {
    prevGrandTotal: string;
    deltaAmount: string;
    deltaPercent: number | null;
  };
  warnings: {
    undatedApprovedCount: number;
    missingTotalApprovedCount: number;
    duplicateWarningCount: number;
    duplicateBillIds: string[];
    includesMockData: boolean;
  };
  rows: SpendGroupRow[];
}

export function parsePaise(raw: string | null | undefined): bigint | null {
  if (raw === null || raw === undefined) return null;
  const s = raw.trim();
  if (!s) return null;
  const match = /^(-?)(\d+)(?:\.(\d+))?$/.exec(s);
  if (!match) return null;
  const neg = match[1] === "-";
  const intPart = BigInt(match[2]);
  const fracRaw = (match[3] ?? "").slice(0, 3).padEnd(3, "0");
  // Round half-up from 3rd decimal place to 2 decimal places (paise)
  const milli = intPart * 1000n + BigInt(fracRaw);
  const paise = (milli + 5n) / 10n;
  return neg ? -paise : paise;
}

function parseRate4(raw: string | null | undefined): bigint | null {
  if (raw === null || raw === undefined) return null;
  const s = raw.trim();
  if (!s) return null;
  const match = /^(\d+)(?:\.(\d+))?$/.exec(s);
  if (!match) return null;
  const intPart = BigInt(match[1]);
  const fracRaw = (match[2] ?? "").slice(0, 4).padEnd(4, "0");
  return intPart * 10_000n + BigInt(fracRaw);
}

export function formatPaise(paise: bigint): string {
  const neg = paise < 0n;
  const abs = neg ? -paise : paise;
  const intPart = abs / 100n;
  const fracPart = (abs % 100n).toString().padStart(2, "0");
  const out = `${intPart}.${fracPart}`;
  return neg && out !== "0.00" ? `-${out}` : out;
}

export function getPreviousMonth(month: string): string {
  const [yStr, mStr] = month.split("-");
  let y = Number(yStr);
  let m = Number(mStr) - 1;
  if (m === 0) {
    m = 12;
    y -= 1;
  }
  return `${y}-${String(m).padStart(2, "0")}`;
}

function computeLinePreTaxPaise(
  line: ReportLineInput,
  taxMode: "inclusive" | "exclusive" | "ambiguous" | "neither",
  billTargetTaxablePaise: bigint | null,
  billLineSumPaise: bigint
): bigint {
  const amtPaise = parsePaise(line.amount);
  if (amtPaise === null) return 0n;

  if (taxMode !== "inclusive") {
    return amtPaise;
  }

  // Inclusive Priority 1: printed tax_amount
  const taxAmtPaise = parsePaise(line.taxAmount);
  if (taxAmtPaise !== null) {
    return amtPaise - taxAmtPaise;
  }

  // Inclusive Priority 2: printed tax_rate -> amount * 100 / (100 + rate)
  const rate4 = parseRate4(line.taxRate);
  if (rate4 !== null && rate4 >= 0n) {
    const den = 1_000_000n + rate4; // (100 + rate) * 10^4
    const num = amtPaise * 1_000_000n;
    return amtPaise >= 0n ? (num + den / 2n) / den : -((-num + den / 2n) / den);
  }

  // Inclusive Priority 3: proportional allocation when neither tax_amount nor tax_rate is printed
  if (billLineSumPaise > 0n && billTargetTaxablePaise !== null) {
    const num = amtPaise * billTargetTaxablePaise;
    return num >= 0n
      ? (num + billLineSumPaise / 2n) / billLineSumPaise
      : -((-num + billLineSumPaise / 2n) / billLineSumPaise);
  }

  return amtPaise;
}

function computeMonthTotals(
  bills: ReportBillInput[],
  groupBy: SpendGroupBy,
  filters?: { categoryId?: string; brandId?: string }
) {
  let itemSpendPaise = 0n;
  let unexplainedPaise = 0n;
  let cgstPaise = 0n;
  let sgstPaise = 0n;
  let igstPaise = 0n;
  let otherPaise = 0n;
  let roundOffPaise = 0n;
  let grandTotalPaise = 0n;
  let billCount = 0;
  let includesMockData = false;
  const unexplainedBillIds: string[] = [];

  const groups = new Map<
    string,
    { id: string | null; name: string; spend: bigint; billIds: Set<string>; lineCount: number }
  >();

  // Detect duplicate-looking approved bills in this month
  const seenByNumDate = new Map<string, string[]>();
  const duplicateBillSet = new Set<string>();
  const monthBillIds = new Set(bills.map((b) => b.id));

  for (const bill of bills) {
    if (bill.duplicateOfBillId && monthBillIds.has(bill.duplicateOfBillId)) {
      duplicateBillSet.add(bill.id);
      duplicateBillSet.add(bill.duplicateOfBillId);
    }
    if (bill.number && bill.billDate) {
      const k = `${bill.number.trim().toLowerCase()}::${bill.billDate}`;
      const arr = seenByNumDate.get(k) ?? [];
      arr.push(bill.id);
      seenByNumDate.set(k, arr);
    }
  }
  for (const ids of seenByNumDate.values()) {
    if (ids.length > 1) {
      for (const id of ids) duplicateBillSet.add(id);
    }
  }

  for (const bill of bills) {
    const totalPaise = parsePaise(bill.total);
    if (totalPaise === null) continue;

    billCount += 1;
    if (bill.isMock) includesMockData = true;

    const cgst = parsePaise(bill.cgst) ?? 0n;
    const sgst = parsePaise(bill.sgst) ?? 0n;
    const igst = parsePaise(bill.igst) ?? 0n;
    const tax = cgst + sgst + igst;
    const other = parsePaise(bill.other) ?? 0n;
    const roundOff = parsePaise(bill.roundOff) ?? 0n;

    cgstPaise += cgst;
    sgstPaise += sgst;
    igstPaise += igst;
    otherPaise += other;
    roundOffPaise += roundOff;
    grandTotalPaise += totalPaise;

    const checks = runBillConsistencyChecks({
      sector: bill.sector,
      supplierGstin: bill.supplierGstin,
      billDate: bill.billDate,
      taxable: bill.taxable,
      cgst: bill.cgst,
      sgst: bill.sgst,
      igst: bill.igst,
      other: bill.other,
      roundOff: bill.roundOff,
      total: bill.total,
      lineItems: bill.lineItems.map((li, idx) => ({
        rowIndex: idx,
        rawName: li.rawName,
        quantity: li.quantity,
        freeQuantity: li.freeQuantity,
        rate: li.rate,
        discount: li.discount,
        taxRate: li.taxRate,
        taxAmount: li.taxAmount,
        amount: li.amount,
        expiry: li.expiry,
      })),
    });

    const billLineSumPaise = bill.lineItems.reduce(
      (acc, li) => acc + (parsePaise(li.amount) ?? 0n),
      0n
    );
    const billTargetTaxablePaise =
      parsePaise(bill.taxable) ?? totalPaise - tax - other - roundOff;

    let billItemSpend = 0n;
    for (const li of bill.lineItems) {
      const linePreTax = computeLinePreTaxPaise(
        li,
        checks.taxMode,
        billTargetTaxablePaise,
        billLineSumPaise
      );
      billItemSpend += linePreTax;

      if (filters?.categoryId && li.categoryId !== filters.categoryId) continue;
      if (filters?.brandId && li.brandId !== filters.brandId) continue;

      let gKey: string;
      let gId: string | null;
      let gName: string;
      if (groupBy === "category") {
        gId = li.categoryId;
        gName = li.categoryName ?? "Uncategorised";
        gKey = gId ?? "uncategorised";
      } else if (groupBy === "brand") {
        gId = li.brandId;
        gName = li.brandName ?? "Unbranded";
        gKey = gId ?? "unbranded";
      } else {
        gId = li.productId;
        gName = li.productName ?? `Unmatched: ${li.rawName}`;
        gKey = gId ?? `unmatched:${li.rawName.trim().toLowerCase()}`;
      }

      const existing = groups.get(gKey) ?? {
        id: gId,
        name: gName,
        spend: 0n,
        billIds: new Set<string>(),
        lineCount: 0,
      };
      existing.spend += linePreTax;
      existing.billIds.add(bill.id);
      existing.lineCount += 1;
      groups.set(gKey, existing);
    }

    itemSpendPaise += billItemSpend;
    const billUnexplained = totalPaise - tax - other - roundOff - billItemSpend;
    unexplainedPaise += billUnexplained;
    if (billUnexplained > 100n || billUnexplained < -100n) {
      unexplainedBillIds.push(bill.id);
    }
  }

  const taxTotalPaise = cgstPaise + sgstPaise + igstPaise;
  const rows: SpendGroupRow[] = Array.from(groups.entries())
    .map(([key, g]) => ({
      key,
      id: g.id,
      name: g.name,
      spend: formatPaise(g.spend),
      sharePercent:
        itemSpendPaise > 0n
          ? Number(((Number(g.spend) / Number(itemSpendPaise)) * 100).toFixed(1))
          : 0,
      billCount: g.billIds.size,
      lineCount: g.lineCount,
    }))
    .sort((a, b) => {
      const diff = (parsePaise(b.spend) ?? 0n) - (parsePaise(a.spend) ?? 0n);
      if (diff !== 0n) return diff > 0n ? 1 : -1;
      return a.name.localeCompare(b.name);
    });

  return {
    itemSpendPaise,
    unexplainedPaise,
    unexplainedBillIds,
    cgstPaise,
    sgstPaise,
    igstPaise,
    taxTotalPaise,
    otherPaise,
    roundOffPaise,
    grandTotalPaise,
    billCount,
    includesMockData,
    duplicateBillIds: Array.from(duplicateBillSet),
    rows,
  };
}

/**
 * Computes the reconciled monthly spend report for `month` (and previous month comparison).
 * Guarantees: `itemSpend + unexplainedDifference + taxTotal + other + roundOff === grandTotal`.
 */
export function computeMonthlySpendReport(params: {
  month: string;
  groupBy: SpendGroupBy;
  currentMonthBills: ReportBillInput[];
  prevMonthBills: ReportBillInput[];
  undatedApprovedCount: number;
  missingTotalApprovedCount: number;
  categoryId?: string;
  brandId?: string;
}): MonthlySpendReport {
  const prevMonth = getPreviousMonth(params.month);
  const cur = computeMonthTotals(params.currentMonthBills, params.groupBy, {
    categoryId: params.categoryId,
    brandId: params.brandId,
  });
  const prev = computeMonthTotals(params.prevMonthBills, params.groupBy);

  const deltaPaise = cur.grandTotalPaise - prev.grandTotalPaise;
  const deltaPercent =
    prev.grandTotalPaise > 0n
      ? Number(((Number(deltaPaise) / Number(prev.grandTotalPaise)) * 100).toFixed(1))
      : null;

  return {
    month: params.month,
    prevMonth,
    groupBy: params.groupBy,
    summary: {
      itemSpend: formatPaise(cur.itemSpendPaise),
      unexplainedDifference: formatPaise(cur.unexplainedPaise),
      hasUnexplainedDifference:
        cur.unexplainedPaise > 100n || cur.unexplainedPaise < -100n,
      unexplainedBillIds: cur.unexplainedBillIds,
      cgst: formatPaise(cur.cgstPaise),
      sgst: formatPaise(cur.sgstPaise),
      igst: formatPaise(cur.igstPaise),
      taxTotal: formatPaise(cur.taxTotalPaise),
      other: formatPaise(cur.otherPaise),
      roundOff: formatPaise(cur.roundOffPaise),
      grandTotal: formatPaise(cur.grandTotalPaise),
      billCount: cur.billCount,
    },
    comparison: {
      prevGrandTotal: formatPaise(prev.grandTotalPaise),
      deltaAmount: formatPaise(deltaPaise),
      deltaPercent,
    },
    warnings: {
      undatedApprovedCount: params.undatedApprovedCount,
      missingTotalApprovedCount: params.missingTotalApprovedCount,
      duplicateWarningCount: cur.duplicateBillIds.length,
      duplicateBillIds: cur.duplicateBillIds,
      includesMockData: cur.includesMockData,
    },
    rows: cur.rows,
  };
}
