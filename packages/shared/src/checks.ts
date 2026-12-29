export type CheckStatus = "pass" | "warning" | "fail" | "cannot_check";

export interface BillCheckResult {
  code:
    | "LINE_AMOUNT"
    | "BILL_TOTAL"
    | "TAX_SPLIT"
    | "GSTIN_FORMAT"
    | "BILL_DATE"
    | "PHARMACY_EXPIRY";
  field: string;
  rowIndex?: number;
  status: CheckStatus;
  label: string;
  message: string;
}

export interface BillCheckLineInput {
  rowIndex: number;
  rawName: string;
  quantity: string | number | null;
  freeQuantity?: string | number | null;
  rate: string | number | null;
  discount?: string | number | null;
  taxRate?: string | number | null;
  taxAmount?: string | number | null;
  amount: string | number | null;
  expiry?: string | null;
}

export interface BillCheckInput {
  sector?: "kirana" | "pharmacy" | "hardware";
  supplierGstin?: string | null;
  billDate?: string | null;
  todayDate?: string;
  taxable?: string | number | null;
  cgst?: string | number | null;
  sgst?: string | number | null;
  igst?: string | number | null;
  other?: string | number | null;
  roundOff?: string | number | null;
  total?: string | number | null;
  lineItems: BillCheckLineInput[];
}

export type TaxMode = "inclusive" | "exclusive";

export interface BillChecksSummary {
  taxMode: TaxMode;
  checks: BillCheckResult[];
  hasFailures: boolean;
  hasWarnings: boolean;
}

const SCALE = 4;
const SCALE_FACTOR = 10_000n;
const HUNDRED_FACTOR = 1_000_000n;

/** Stated tolerances (at scale 4 = 10,000 units per ₹1) */
export const LINE_TOLERANCE_SCALED = 5_000n; // ₹0.50 per line
export const BILL_TOTAL_TOLERANCE_SCALED = 10_000n; // ₹1.00 per bill
export const TAX_SPLIT_TOLERANCE_SCALED = 200n; // ₹0.02 CGST/SGST rounding

const GSTIN_REGEX = /^[0-9]{2}[A-Z]{5}[0-9]{4}[A-Z][1-9A-Z]Z[0-9A-Z]$/;

/**
 * Parses a decimal string or number into a BigInt scaled by 10^4 (zero float math).
 */
export function parseDecimalScaled(
  value: string | number | null | undefined
): bigint | null {
  if (value === null || value === undefined) return null;
  const raw = String(value).trim();
  if (!raw) return null;
  const match = /^(-?)(\d+)(?:\.(\d+))?$/.exec(raw);
  if (!match) return null;

  const sign = match[1] === "-" ? -1n : 1n;
  const whole = BigInt(match[2]);
  const fracRaw = match[3] ?? "";
  const fracPadded = fracRaw.slice(0, SCALE).padEnd(SCALE, "0");
  let scaled = whole * SCALE_FACTOR + BigInt(fracPadded);

  if (fracRaw.length > SCALE && Number(fracRaw[SCALE]) >= 5) {
    scaled += 1n;
  }
  return sign * scaled;
}

function absBig(v: bigint): bigint {
  return v < 0n ? -v : v;
}

function mulScaled(a: bigint, b: bigint): bigint {
  const prod = a * b;
  const half = SCALE_FACTOR / 2n;
  return prod >= 0n
    ? (prod + half) / SCALE_FACTOR
    : (prod - half) / SCALE_FACTOR;
}

function formatRupees(scaled: bigint): string {
  const neg = scaled < 0n;
  const a = absBig(scaled);
  const whole = a / SCALE_FACTOR;
  const paise = (a % SCALE_FACTOR) / 100n;
  return `${neg ? "-" : ""}₹${whole}.${paise.toString().padStart(2, "0")}`;
}

/**
 * Infers whether line prices are tax-inclusive or tax-exclusive from bill totals.
 */
export function detectTaxMode(input: BillCheckInput): TaxMode {
  const total = parseDecimalScaled(input.total);
  if (total === null) return "exclusive";

  const taxable = parseDecimalScaled(input.taxable);
  const cgst = parseDecimalScaled(input.cgst) ?? 0n;
  const sgst = parseDecimalScaled(input.sgst) ?? 0n;
  const igst = parseDecimalScaled(input.igst) ?? 0n;
  const other = parseDecimalScaled(input.other) ?? 0n;
  const roundOff = parseDecimalScaled(input.roundOff) ?? 0n;
  const taxSum = cgst + sgst + igst;

  let lineSum = 0n;
  let hasLineAmounts = false;
  for (const item of input.lineItems) {
    const amt = parseDecimalScaled(item.amount);
    if (amt !== null) {
      lineSum += amt;
      hasLineAmounts = true;
    }
  }
  if (!hasLineAmounts) return "exclusive";

  const exclusiveTotal = (taxable ?? lineSum) + taxSum + other + roundOff;
  const inclusiveTotal = lineSum + other + roundOff;

  if (
    taxSum > 0n &&
    absBig(inclusiveTotal - total) <= BILL_TOTAL_TOLERANCE_SCALED &&
    absBig(lineSum + taxSum + other + roundOff - total) >
      BILL_TOTAL_TOLERANCE_SCALED
  ) {
    return "inclusive";
  }

  if (
    taxable !== null &&
    absBig(lineSum - taxable) <= BILL_TOTAL_TOLERANCE_SCALED &&
    absBig(exclusiveTotal - total) <= BILL_TOTAL_TOLERANCE_SCALED
  ) {
    return "exclusive";
  }

  if (
    taxSum > 0n &&
    absBig(inclusiveTotal - total) <= BILL_TOTAL_TOLERANCE_SCALED
  ) {
    return "inclusive";
  }

  return "exclusive";
}

/**
 * Runs all server-side consistency checks using exact decimal arithmetic.
 * Never labels a bill "genuine" or "fake".
 */
export function runBillConsistencyChecks(
  input: BillCheckInput
): BillChecksSummary {
  const checks: BillCheckResult[] = [];
  const taxMode = detectTaxMode(input);

  // 1. Line item arithmetic checks (free_quantity adds no amount)
  for (const item of input.lineItems) {
    const qty = parseDecimalScaled(item.quantity);
    const rate = parseDecimalScaled(item.rate);
    const amount = parseDecimalScaled(item.amount);
    const discount = parseDecimalScaled(item.discount) ?? 0n;
    const taxRate = parseDecimalScaled(item.taxRate);
    const taxAmount = parseDecimalScaled(item.taxAmount);

    if (qty === null || rate === null || amount === null) {
      checks.push({
        code: "LINE_AMOUNT",
        field: `lineItems[${item.rowIndex}].amount`,
        rowIndex: item.rowIndex,
        status: "cannot_check",
        label: "Cannot check",
        message: `Row ${item.rowIndex + 1} (${item.rawName}): missing quantity, rate, or amount.`,
      });
      continue;
    }

    const base = mulScaled(qty, rate) - discount;
    let matches = absBig(base - amount) <= LINE_TOLERANCE_SCALED;

    if (!matches && taxMode === "inclusive") {
      if (taxAmount !== null) {
        matches = absBig(base + taxAmount - amount) <= LINE_TOLERANCE_SCALED;
      } else if (taxRate !== null) {
        const withTax = base + (base * taxRate) / HUNDRED_FACTOR;
        matches = absBig(withTax - amount) <= LINE_TOLERANCE_SCALED;
      }
    }

    if (matches) {
      checks.push({
        code: "LINE_AMOUNT",
        field: `lineItems[${item.rowIndex}].amount`,
        rowIndex: item.rowIndex,
        status: "pass",
        label: "Numbers agree",
        message: `Row ${item.rowIndex + 1} (${item.rawName}) matches within ₹0.50.`,
      });
    } else {
      checks.push({
        code: "LINE_AMOUNT",
        field: `lineItems[${item.rowIndex}].amount`,
        rowIndex: item.rowIndex,
        status: "fail",
        label: "Check needed",
        message: `Row ${item.rowIndex + 1} (${item.rawName}): expected ${formatRupees(base)}, printed ${formatRupees(amount)}.`,
      });
    }
  }

  // 2. Bill total reconciliation (within ₹1.00)
  const total = parseDecimalScaled(input.total);
  const taxable = parseDecimalScaled(input.taxable);
  const cgst = parseDecimalScaled(input.cgst);
  const sgst = parseDecimalScaled(input.sgst);
  const igst = parseDecimalScaled(input.igst);
  const other = parseDecimalScaled(input.other) ?? 0n;
  const roundOff = parseDecimalScaled(input.roundOff) ?? 0n;

  const lineAmounts = input.lineItems
    .map((l) => parseDecimalScaled(l.amount))
    .filter((v): v is bigint => v !== null);
  const hasAllLineAmounts =
    input.lineItems.length > 0 && lineAmounts.length === input.lineItems.length;

  if (total === null || (!hasAllLineAmounts && taxable === null)) {
    checks.push({
      code: "BILL_TOTAL",
      field: "totals.total",
      status: "cannot_check",
      label: "Cannot check",
      message: "Total or line/taxable values are missing.",
    });
  } else {
    const lineSum = lineAmounts.reduce((acc, v) => acc + v, 0n);
    const taxSum = (cgst ?? 0n) + (sgst ?? 0n) + (igst ?? 0n);
    const expectedTotal =
      taxMode === "inclusive"
        ? lineSum + other + roundOff
        : (hasAllLineAmounts ? lineSum : taxable!) + taxSum + other + roundOff;

    if (absBig(expectedTotal - total) <= BILL_TOTAL_TOLERANCE_SCALED) {
      checks.push({
        code: "BILL_TOTAL",
        field: "totals.total",
        status: "pass",
        label: "Numbers agree",
        message: `Bill total (${taxMode} tax) agrees within ₹1.00.`,
      });
    } else {
      checks.push({
        code: "BILL_TOTAL",
        field: "totals.total",
        status: "fail",
        label: "Check needed",
        message: `Expected total ${formatRupees(expectedTotal)}, printed ${formatRupees(total)}.`,
      });
    }
  }

  // 3. CGST / SGST / IGST rules
  if (cgst === null && sgst === null && igst === null) {
    checks.push({
      code: "TAX_SPLIT",
      field: "totals.cgst",
      status: "cannot_check",
      label: "Cannot check",
      message: "No GST amounts printed to check.",
    });
  } else if ((igst ?? 0n) > 0n && ((cgst ?? 0n) > 0n || (sgst ?? 0n) > 0n)) {
    checks.push({
      code: "TAX_SPLIT",
      field: "totals.igst",
      status: "fail",
      label: "Check needed",
      message: "IGST appears alongside CGST/SGST on the same bill.",
    });
  } else if (
    cgst !== null &&
    sgst !== null &&
    absBig(cgst - sgst) > TAX_SPLIT_TOLERANCE_SCALED
  ) {
    checks.push({
      code: "TAX_SPLIT",
      field: "totals.cgst",
      status: "fail",
      label: "Check needed",
      message: `CGST (${formatRupees(cgst)}) does not equal SGST (${formatRupees(sgst)}).`,
    });
  } else {
    checks.push({
      code: "TAX_SPLIT",
      field: "totals.cgst",
      status: "pass",
      label: "Numbers agree",
      message: "GST split values agree.",
    });
  }

  // 4. GSTIN format check (unusual state code is a warning, not an error)
  const gstin = input.supplierGstin?.trim().toUpperCase() ?? null;
  if (!gstin) {
    checks.push({
      code: "GSTIN_FORMAT",
      field: "supplier.gstin",
      status: "cannot_check",
      label: "Cannot check",
      message: "Supplier GSTIN is missing.",
    });
  } else if (!GSTIN_REGEX.test(gstin)) {
    checks.push({
      code: "GSTIN_FORMAT",
      field: "supplier.gstin",
      status: "fail",
      label: "Check needed",
      message: "GSTIN does not match the 15-character format.",
    });
  } else {
    const stateCode = Number(gstin.slice(0, 2));
    if (stateCode < 1 || stateCode > 38) {
      checks.push({
        code: "GSTIN_FORMAT",
        field: "supplier.gstin",
        status: "warning",
        label: "Unusual state code",
        message: `State code ${gstin.slice(0, 2)} is outside 01–38 (format valid; does not prove registration).`,
      });
    } else {
      checks.push({
        code: "GSTIN_FORMAT",
        field: "supplier.gstin",
        status: "pass",
        label: "Format valid",
        message: "GSTIN format is valid (does not prove registration).",
      });
    }
  }

  // 5. Bill date & Pharmacy expiry checks
  const today = input.todayDate ?? new Date().toISOString().slice(0, 10);
  if (!input.billDate) {
    checks.push({
      code: "BILL_DATE",
      field: "billDate",
      status: "cannot_check",
      label: "Cannot check",
      message: "Bill date is missing.",
    });
  } else if (input.billDate > today) {
    checks.push({
      code: "BILL_DATE",
      field: "billDate",
      status: "fail",
      label: "Check needed",
      message: `Bill date (${input.billDate}) is in the future.`,
    });
  } else {
    checks.push({
      code: "BILL_DATE",
      field: "billDate",
      status: "pass",
      label: "Numbers agree",
      message: "Bill date is not in the future.",
    });
  }

  if (input.sector === "pharmacy") {
    for (const item of input.lineItems) {
      if (!item.expiry) continue;
      if (!input.billDate) {
        checks.push({
          code: "PHARMACY_EXPIRY",
          field: `lineItems[${item.rowIndex}].expiry`,
          rowIndex: item.rowIndex,
          status: "cannot_check",
          label: "Cannot check",
          message: `Row ${item.rowIndex + 1} (${item.rawName}): cannot check expiry without bill date.`,
        });
      } else if (item.expiry < input.billDate) {
        checks.push({
          code: "PHARMACY_EXPIRY",
          field: `lineItems[${item.rowIndex}].expiry`,
          rowIndex: item.rowIndex,
          status: "fail",
          label: "Check needed",
          message: `Row ${item.rowIndex + 1} (${item.rawName}): expiry (${item.expiry}) is earlier than bill date (${input.billDate}).`,
        });
      } else {
        checks.push({
          code: "PHARMACY_EXPIRY",
          field: `lineItems[${item.rowIndex}].expiry`,
          rowIndex: item.rowIndex,
          status: "pass",
          label: "Numbers agree",
          message: `Row ${item.rowIndex + 1} (${item.rawName}) expiry is valid.`,
        });
      }
    }
  }

  return {
    taxMode,
    checks,
    hasFailures: checks.some((c) => c.status === "fail"),
    hasWarnings: checks.some((c) => c.status === "warning"),
  };
}
