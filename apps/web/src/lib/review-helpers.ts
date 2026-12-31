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
 * Formats base quantity with its canonical base unit (`g`, `ml`, `pcs`, `m`).
 */
export function formatBaseQuantityWithUnit(
  baseQuantity: string | null | undefined,
  baseUnit: string | null | undefined
): string {
  if (!baseQuantity) return "";
  return baseUnit ? `${baseQuantity} ${baseUnit}` : baseQuantity;
}

/**
 * Returns true if the review form has unsaved edits compared to the last loaded/saved bill.
 * Used to disable matching/confirming until changes are saved so edits are never discarded.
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
  const norm = (v: string | null | undefined) => (v ?? "").trim();
  if (norm(savedBill.supplier_name) !== norm(formHeader.supplierName)) return true;
  if (norm(savedBill.supplier_gstin) !== norm(formHeader.supplierGstin)) return true;
  if (norm(savedBill.number) !== norm(formHeader.billNumber)) return true;
  if (norm(savedBill.bill_date) !== norm(formHeader.billDate)) return true;
  if (norm(savedBill.taxable) !== norm(formHeader.taxable)) return true;
  if (norm(savedBill.cgst) !== norm(formHeader.cgst)) return true;
  if (norm(savedBill.sgst) !== norm(formHeader.sgst)) return true;
  if (norm(savedBill.igst) !== norm(formHeader.igst)) return true;
  if (norm(savedBill.other) !== norm(formHeader.other)) return true;
  if (norm(savedBill.round_off) !== norm(formHeader.roundOff)) return true;
  if (norm(savedBill.total) !== norm(formHeader.total)) return true;

  if (savedLines.length !== formItems.length) return true;
  for (let i = 0; i < savedLines.length; i++) {
    const s = savedLines[i];
    const f = formItems[i];
    if (s.id !== f.id) return true;
    if (s.row_index !== f.rowIndex) return true;
    if (norm(s.raw_name) !== norm(f.rawName)) return true;
    if (norm(s.quantity) !== norm(f.quantity)) return true;
    if (norm(s.free_quantity) !== norm(f.freeQuantity)) return true;
    if (norm(s.unit) !== norm(f.unit)) return true;
    if (norm(s.rate) !== norm(f.rate)) return true;
    if (norm(s.discount) !== norm(f.discount)) return true;
    if (norm(s.tax_rate) !== norm(f.taxRate)) return true;
    if (norm(s.tax_amount) !== norm(f.taxAmount)) return true;
    if (norm(s.amount) !== norm(f.amount)) return true;
    if (norm(s.batch) !== norm(f.batch)) return true;
    if (norm(s.expiry) !== norm(f.expiry)) return true;
  }
  return false;
}
