export interface ReviewLineSummary {
  id: string;
  row_index: number;
  raw_name: string;
  quantity: string | null;
  free_quantity: string | null;
  unit: string | null;
  rate: string | null;
  discount: string | null;
  tax_rate: string | null;
  tax_amount?: string | null;
  amount: string | null;
  batch?: string | null;
  expiry?: string | null;
}

export interface ReviewLineFormItem {
  id?: string;
  rowIndex: number;
  rawName: string;
  quantity: string;
  freeQuantity: string;
  unit: string;
  rate: string;
  discount: string;
  taxRate: string;
  taxAmount?: string;
  amount: string;
  batch?: string;
  expiry?: string;
}

export interface ReviewHeaderSnapshot {
  supplierName: string;
  supplierGstin: string;
  billNumber: string;
  billDate: string;
  taxable: string;
  cgst: string;
  sgst: string;
  igst: string;
  other: string;
  roundOff: string;
  total: string;
}

/**
 * Normalizes a numeric decimal string by value (stripping insignificant leading/trailing zeros)
 * so `"4.0000"` and `"4"` compare equal. Returns null for non-numeric strings.
 */
function normalizeDecimalForCompare(raw: string | null | undefined): string | null {
  if (raw === null || raw === undefined) return null;
  const trimmed = raw.trim();
  if (!trimmed) return null;
  const match = /^(-?)(\d+)(?:\.(\d+))?$/.exec(trimmed);
  if (!match) return null;
  const sign = match[1];
  const intPart = match[2].replace(/^0+(?=\d)/, "");
  const fracPart = (match[3] ?? "").replace(/0+$/, "");
  if (intPart === "0" && fracPart === "") return "0";
  return fracPart.length > 0 ? `${sign}${intPart}.${fracPart}` : `${sign}${intPart}`;
}

function sameOptionalText(a: string | null | undefined, b: string | null | undefined): boolean {
  return (a ?? "").trim() === (b ?? "").trim();
}

function sameOptionalDecimal(a: string | null | undefined, b: string | null | undefined): boolean {
  const ta = (a ?? "").trim();
  const tb = (b ?? "").trim();
  if (ta === tb) return true;
  if (!ta || !tb) return false;
  const na = normalizeDecimalForCompare(ta);
  const nb = normalizeDecimalForCompare(tb);
  return na !== null && nb !== null && na === nb;
}

/**
 * Formats a stored quantity string without insignificant trailing fractional zeros
 * (e.g. `"4.0000"` -> `"4"`, `"4000.0000"` -> `"4000"`, `"4.5000"` -> `"4.5"`).
 */
export function formatQuantityDisplay(
  val: string | number | null | undefined
): string {
  if (val === null || val === undefined) return "";
  const str = String(val).trim();
  if (!str) return "";
  const norm = normalizeDecimalForCompare(str);
  return norm ?? str;
}

/**
 * Formats a decimal amount/rate with at least 2 decimal places while trimming extra
 * insignificant zeros beyond 2 decimals (e.g. `"25.0000"` -> `"25.00"`, `"25.1250"` -> `"25.125"`).
 */
export function formatDecimalMin2(
  val: string | number | null | undefined
): string {
  if (val === null || val === undefined) return "";
  const str = String(val).trim();
  if (!str) return "";
  const norm = normalizeDecimalForCompare(str);
  if (norm === null) return str;
  const dotIdx = norm.indexOf(".");
  if (dotIdx === -1) return `${norm}.00`;
  const fracLen = norm.length - dotIdx - 1;
  return fracLen === 1 ? `${norm}0` : norm;
}

/**
 * Formats line quantity together with its unit (e.g. `"4.0000"` + `"bag"` -> `"4 bag"`).
 */
export function formatQuantityWithUnit(
  qty: string | number | null | undefined,
  unit: string | null | undefined
): string {
  const q = formatQuantityDisplay(qty);
  if (!q) return "";
  const u = (unit ?? "").trim();
  return u ? `${q} ${u}` : q;
}

/**
 * Displays a stored value or "-" when null, undefined, or blank.
 */
export function displayOrDash(val: string | number | null | undefined): string {
  if (val === null || val === undefined) return "-";
  const str = String(val).trim();
  return str === "" ? "-" : str;
}

/**
 * Returns the banner label to display on the review screen for mock or
 * synthetic-demo extractions, or null for ordinary bills.
 */
export function getBillOriginBanner(flags: {
  isMock: boolean;
  isSyntheticDemo?: boolean;
}): "Sample data, not read from your bill" | "Synthetic demo bill" | null {
  if (flags.isMock) {
    return "Sample data, not read from your bill";
  }
  if (flags.isSyntheticDemo) {
    return "Synthetic demo bill";
  }
  return null;
}

/**
 * Matches a form row to its saved backend line item strictly by `id`.
 * Never falls back to array index so unsaved or reordered rows cannot borrow another item's match.
 */
export function findLineDetailById<T extends { id: string }>(
  savedLines: T[],
  formId: string | undefined
): T | undefined {
  if (!formId) return undefined;
  return savedLines.find((line) => line.id === formId);
}

/**
 * Formats base quantity with its canonical base unit (`g`, `ml`, `pcs`, `m`),
 * stripping insignificant trailing zeros (e.g. `"4000.0000"` + `"g"` -> `"4000 g"`).
 */
export function formatBaseQuantityWithUnit(
  baseQuantity: string | null | undefined,
  baseUnit: string | null | undefined
): string {
  const qty = formatQuantityDisplay(baseQuantity);
  if (!qty) return "";
  return baseUnit ? `${qty} ${baseUnit}` : qty;
}

/**
 * Returns true if the review form has unsaved edits compared to the last loaded/saved bill.
 * Compares numeric fields by value so formatting `"4.0000"` as `"4"` does not look dirty.
 */
export function hasUnsavedBillChanges(
  savedBill: {
    supplier_name: string | null;
    supplier_gstin: string | null;
    number: string | null;
    bill_date: string | null;
    taxable: string | null;
    cgst: string | null;
    sgst: string | null;
    igst: string | null;
    other: string | null;
    round_off: string | null;
    total: string | null;
  },
  savedLines: ReviewLineSummary[],
  formHeader: ReviewHeaderSnapshot,
  formItems: ReviewLineFormItem[]
): boolean {
  if (!sameOptionalText(savedBill.supplier_name, formHeader.supplierName)) return true;
  if (!sameOptionalText(savedBill.supplier_gstin, formHeader.supplierGstin)) return true;
  if (!sameOptionalText(savedBill.number, formHeader.billNumber)) return true;
  if (!sameOptionalText(savedBill.bill_date, formHeader.billDate)) return true;
  if (!sameOptionalDecimal(savedBill.taxable, formHeader.taxable)) return true;
  if (!sameOptionalDecimal(savedBill.cgst, formHeader.cgst)) return true;
  if (!sameOptionalDecimal(savedBill.sgst, formHeader.sgst)) return true;
  if (!sameOptionalDecimal(savedBill.igst, formHeader.igst)) return true;
  if (!sameOptionalDecimal(savedBill.other, formHeader.other)) return true;
  if (!sameOptionalDecimal(savedBill.round_off, formHeader.roundOff)) return true;
  if (!sameOptionalDecimal(savedBill.total, formHeader.total)) return true;

  if (savedLines.length !== formItems.length) return true;
  for (let i = 0; i < savedLines.length; i++) {
    const s = savedLines[i];
    const f = formItems[i];
    if (s.id !== f.id) return true;
    if (s.row_index !== f.rowIndex) return true;
    if (!sameOptionalText(s.raw_name, f.rawName)) return true;
    if (!sameOptionalDecimal(s.quantity, f.quantity)) return true;
    if (!sameOptionalDecimal(s.free_quantity, f.freeQuantity)) return true;
    if (!sameOptionalText(s.unit, f.unit)) return true;
    if (!sameOptionalDecimal(s.rate, f.rate)) return true;
    if (!sameOptionalDecimal(s.discount, f.discount)) return true;
    if (!sameOptionalDecimal(s.tax_rate, f.taxRate)) return true;
    if (!sameOptionalDecimal(s.tax_amount, f.taxAmount)) return true;
    if (!sameOptionalDecimal(s.amount, f.amount)) return true;
    if (!sameOptionalText(s.batch, f.batch)) return true;
    if (!sameOptionalText(s.expiry, f.expiry)) return true;
  }
  return false;
}
