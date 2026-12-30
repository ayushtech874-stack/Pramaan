import type {
  BoundingBox,
  ExtractedItem,
  ExtractionResult,
  GroundTruthBill,
} from "@pramaan/shared";

export interface BillScore {
  billId: string;
  failed: boolean;
  source: "synthetic" | "real";
  style: GroundTruthBill["meta"]["style"];
  keyHeaderMatched: number;
  keyHeaderTotal: number;
  keyHeaderAccuracy: number;
  headerMatched: number;
  headerTotal: number;
  headerAccuracy: number;
  nonNullMatched: number;
  nonNullTotal: number;
  nullToNullMatches: number;
  inventedNullErrors: number;
  missingErrors: number;
  lineMatched: number;
  linePredicted: number;
  lineTruth: number;
  linePrecision: number;
  lineRecall: number;
  lineF1: number;
  lineFullMatched: number;
  lineItemFullAccuracy: number;
  bboxCount: number;
  bboxMeanIoU: number | null;
  bboxHitRateAt50: number | null;
  costUsd: number;
  latencyMs: number;
}

export interface AggregateReport {
  totalBills: number;
  failedBills: number;
  schemaValidRate: number;
  keyHeaderAccuracy: number;
  allFieldsNonNullAccuracy: number;
  nullToNullMatches: number;
  inventedNullErrors: number;
  missingErrors: number;
  linePrecision: number;
  lineRecall: number;
  lineF1: number;
  lineItemFullAccuracy: number;
  bboxMeanIoU: number | null;
  bboxHitRateAt50: number | null;
  totalCostUsd: number;
  avgLatencyMs: number;
}

export interface SplitValidationResult {
  valid: boolean;
  overlappingSuppliers: string[];
}

/**
 * Ensures dev and test splits are strictly separated by `supplier_key`
 * so the model is never evaluated on a supplier layout it was tuned on.
 */
export function validateSupplierSplit(
  bills: GroundTruthBill[]
): SplitValidationResult {
  const devSuppliers = new Set<string>();
  const testSuppliers = new Set<string>();

  for (const b of bills) {
    if (b.meta.split === "dev") {
      devSuppliers.add(b.meta.supplier_key);
    } else {
      testSuppliers.add(b.meta.supplier_key);
    }
  }

  const overlappingSuppliers = [...devSuppliers].filter((s) =>
    testSuppliers.has(s)
  );
  return {
    valid: overlappingSuppliers.length === 0,
    overlappingSuppliers,
  };
}

/**
 * Normalises a decimal string without converting to JS floating point
 * (e.g. "270.00" -> "270", "05.50" -> "5.5", "-0.00" -> "0").
 */
export function normalizeDecimalString(val: string | null): string | null {
  if (val === null) return null;
  const trimmed = val.trim();
  const neg = trimmed.startsWith("-");
  const unsigned = neg ? trimmed.slice(1) : trimmed;
  const [intPartRaw, fracPartRaw = ""] = unsigned.split(".");
  const intPart = intPartRaw.replace(/^0+(?=\d)/, "") || "0";
  const fracPart = fracPartRaw.replace(/0+$/, "");
  const normalized = fracPart.length > 0 ? `${intPart}.${fracPart}` : intPart;
  if (normalized === "0") return "0";
  return neg ? `-${normalized}` : normalized;
}

function normalizeText(val: string | null): string | null {
  if (val === null) return null;
  return val.trim().replace(/\s+/g, " ").toLowerCase();
}

/**
 * Computes character-level Levenshtein similarity in [0, 1].
 */
export function charSimilarity(a: string, b: string): number {
  if (a === b) return 1;
  const m = a.length;
  const n = b.length;
  if (m === 0 || n === 0) return 0;

  const prev = new Array<number>(n + 1);
  const curr = new Array<number>(n + 1);
  for (let j = 0; j <= n; j++) prev[j] = j;

  for (let i = 1; i <= m; i++) {
    curr[0] = i;
    for (let j = 1; j <= n; j++) {
      const cost = a[i - 1] === b[j - 1] ? 0 : 1;
      curr[j] = Math.min(
        prev[j] + 1,
        curr[j - 1] + 1,
        prev[j - 1] + cost
      );
    }
    for (let j = 0; j <= n; j++) prev[j] = curr[j];
  }

  return 1 - prev[n] / Math.max(m, n);
}

/**
 * Computes Intersection over Union (IoU) between two [ymin, xmin, ymax, xmax] boxes.
 * Returns 0 if on different pages or non-overlapping.
 */
export function computeIoU(a: BoundingBox, b: BoundingBox): number {
  if (a.page !== b.page) return 0;
  const [ay1, ax1, ay2, ax2] = a.box;
  const [by1, bx1, by2, bx2] = b.box;

  const iy1 = Math.max(ay1, by1);
  const ix1 = Math.max(ax1, bx1);
  const iy2 = Math.min(ay2, by2);
  const ix2 = Math.min(ax2, bx2);

  const interH = Math.max(0, iy2 - iy1);
  const interW = Math.max(0, ix2 - ix1);
  const interArea = interH * interW;
  if (interArea === 0) return 0;

  const areaA = Math.max(0, ay2 - ay1) * Math.max(0, ax2 - ax1);
  const areaB = Math.max(0, by2 - by1) * Math.max(0, bx2 - bx1);
  const unionArea = areaA + areaB - interArea;
  return unionArea > 0 ? interArea / unionArea : 0;
}

/**
 * Matches rows by character-level name similarity (0.65) + quantity (0.15) + amount (0.20).
 */
function itemSimilarity(truth: ExtractedItem, pred: ExtractedItem): number {
  const tName = normalizeText(truth.raw_name) ?? "";
  const pName = normalizeText(pred.raw_name) ?? "";
  const nameSim = charSimilarity(tName, pName);

  const tQty = normalizeDecimalString(truth.quantity);
  const pQty = normalizeDecimalString(pred.quantity);
  const qtyMatch = tQty !== null && tQty === pQty ? 1 : 0;

  const tAmt = normalizeDecimalString(truth.amount);
  const pAmt = normalizeDecimalString(pred.amount);
  const amtMatch = tAmt !== null && tAmt === pAmt ? 1 : 0;

  return nameSim * 0.65 + qtyMatch * 0.15 + amtMatch * 0.2;
}

interface FieldCompareResult {
  matched: boolean;
  nullToNull: boolean;
  nonNullTruth: boolean;
  inventedNull: boolean;
  missing: boolean;
}

function compareField(
  truth: string | null,
  pred: string | null,
  kind: "text" | "decimal"
): FieldCompareResult {
  const t =
    kind === "decimal" ? normalizeDecimalString(truth) : normalizeText(truth);
  const p =
    kind === "decimal" ? normalizeDecimalString(pred) : normalizeText(pred);

  if (t === null && p === null) {
    return {
      matched: true,
      nullToNull: true,
      nonNullTruth: false,
      inventedNull: false,
      missing: false,
    };
  }
  if (t === null && p !== null) {
    return {
      matched: false,
      nullToNull: false,
      nonNullTruth: false,
      inventedNull: true,
      missing: false,
    };
  }
  if (t !== null && p === null) {
    return {
      matched: false,
      nullToNull: false,
      nonNullTruth: true,
      inventedNull: false,
      missing: true,
    };
  }
  return {
    matched: t === p,
    nullToNull: false,
    nonNullTruth: true,
    inventedNull: false,
    missing: false,
  };
}

/**
 * Records a failed extraction (invalid JSON or schema error) as 0 matched across all fields/rows.
 */
export function scoreFailedExtraction(
  truth: GroundTruthBill,
  runMetrics: { costUsd?: number; latencyMs?: number } = {}
): BillScore {
  const headerFields: Array<string | null> = [
    truth.supplier.name,
    truth.supplier.gstin,
    truth.bill.number,
    truth.bill.date,
    truth.totals.taxable,
    truth.totals.cgst,
    truth.totals.sgst,
    truth.totals.igst,
    truth.totals.other,
    truth.totals.round_off,
    truth.totals.total,
  ];
  const nonNullHeader = headerFields.filter((v) => v !== null).length;
  const nonNullItemFields = truth.items.reduce((acc, it) => {
    const vals = [
      it.raw_name,
      it.quantity,
      it.free_quantity,
      it.unit,
      it.rate,
      it.discount,
      it.tax_rate,
      it.tax_amount,
      it.amount,
      it.batch,
      it.expiry,
    ];
    return acc + vals.filter((v) => v !== null).length;
  }, 0);

  const bboxCount =
    (truth.bboxes ? Object.keys(truth.bboxes).length : 0) +
    truth.items.filter((i) => i.bbox !== undefined).length;

  return {
    billId: truth.meta.bill_id,
    failed: true,
    source: truth.meta.source,
    style: truth.meta.style,
    keyHeaderMatched: 0,
    keyHeaderTotal: 5,
    keyHeaderAccuracy: 0,
    headerMatched: 0,
    headerTotal: headerFields.length,
    headerAccuracy: 0,
    nonNullMatched: 0,
    nonNullTotal: nonNullHeader + nonNullItemFields,
    nullToNullMatches: 0,
    inventedNullErrors: 0,
    missingErrors: nonNullHeader + nonNullItemFields,
    lineMatched: 0,
    linePredicted: 0,
    lineTruth: truth.items.length,
    linePrecision: 0,
    lineRecall: 0,
    lineF1: 0,
    lineFullMatched: 0,
    lineItemFullAccuracy: 0,
    bboxCount,
    bboxMeanIoU: bboxCount > 0 ? 0 : null,
    bboxHitRateAt50: bboxCount > 0 ? 0 : null,
    costUsd: runMetrics.costUsd ?? 0,
    latencyMs: runMetrics.latencyMs ?? 0,
  };
}

/**
 * Scores a single predicted extraction against ground truth:
 * - Scores every extraction field including `totals.other` and all 11 item fields
 * - Reports key header fields separately (`supplier.name`, `gstin`, `bill.number`, `date`, `total`)
 * - Counts null-to-null matches separately from non-null matches
 * - Counts invented values where ground truth is `null` as errors
 * - Matches rows by character-level name similarity + quantity + amount
 */
export function scoreExtraction(
  truth: GroundTruthBill,
  predicted: ExtractionResult,
  runMetrics: { costUsd?: number; latencyMs?: number } = {}
): BillScore {
  const headerSpecs: Array<{
    key: boolean;
    t: string | null;
    p: string | null;
    kind: "text" | "decimal";
  }> = [
    { key: true, t: truth.supplier.name, p: predicted.supplier.name, kind: "text" },
    { key: true, t: truth.supplier.gstin, p: predicted.supplier.gstin, kind: "text" },
    { key: true, t: truth.bill.number, p: predicted.bill.number, kind: "text" },
    { key: true, t: truth.bill.date, p: predicted.bill.date, kind: "text" },
    { key: false, t: truth.totals.taxable, p: predicted.totals.taxable, kind: "decimal" },
    { key: false, t: truth.totals.cgst, p: predicted.totals.cgst, kind: "decimal" },
    { key: false, t: truth.totals.sgst, p: predicted.totals.sgst, kind: "decimal" },
    { key: false, t: truth.totals.igst, p: predicted.totals.igst, kind: "decimal" },
    { key: false, t: truth.totals.other, p: predicted.totals.other, kind: "decimal" },
    { key: false, t: truth.totals.round_off, p: predicted.totals.round_off, kind: "decimal" },
    { key: true, t: truth.totals.total, p: predicted.totals.total, kind: "decimal" },
  ];

  let keyHeaderMatched = 0;
  let keyHeaderTotal = 0;
  let headerMatched = 0;
  let nonNullMatched = 0;
  let nonNullTotal = 0;
  let nullToNullMatches = 0;
  let inventedNullErrors = 0;
  let missingErrors = 0;

  for (const spec of headerSpecs) {
    const cmp = compareField(spec.t, spec.p, spec.kind);
    if (spec.key) {
      keyHeaderTotal++;
      if (cmp.matched) keyHeaderMatched++;
    }
    if (cmp.matched) headerMatched++;
    if (cmp.nullToNull) nullToNullMatches++;
    if (cmp.nonNullTruth) {
      nonNullTotal++;
      if (cmp.matched) nonNullMatched++;
    }
    if (cmp.inventedNull) inventedNullErrors++;
    if (cmp.missing) missingErrors++;
  }

  // Greedy bipartite matching between truth items and predicted items
  const candidates: Array<{ ti: number; pi: number; sim: number }> = [];
  for (let ti = 0; ti < truth.items.length; ti++) {
    for (let pi = 0; pi < predicted.items.length; pi++) {
      const sim = itemSimilarity(truth.items[ti], predicted.items[pi]);
      if (sim >= 0.45) {
        candidates.push({ ti, pi, sim });
      }
    }
  }
  candidates.sort((a, b) => b.sim - a.sim);

  const usedTruth = new Set<number>();
  const usedPred = new Set<number>();
  const pairs: Array<{ ti: number; pi: number }> = [];

  for (const c of candidates) {
    if (!usedTruth.has(c.ti) && !usedPred.has(c.pi)) {
      usedTruth.add(c.ti);
      usedPred.add(c.pi);
      pairs.push({ ti: c.ti, pi: c.pi });
    }
  }

  let lineFullMatched = 0;
  const ious: number[] = [];

  for (const { ti, pi } of pairs) {
    const tItem = truth.items[ti];
    const pItem = predicted.items[pi];

    const fieldChecks = [
      compareField(tItem.raw_name, pItem.raw_name, "text"),
      compareField(tItem.quantity, pItem.quantity, "decimal"),
      compareField(tItem.free_quantity, pItem.free_quantity, "decimal"),
      compareField(tItem.unit, pItem.unit, "text"),
      compareField(tItem.rate, pItem.rate, "decimal"),
      compareField(tItem.discount, pItem.discount, "decimal"),
      compareField(tItem.tax_rate, pItem.tax_rate, "decimal"),
      compareField(tItem.tax_amount, pItem.tax_amount, "decimal"),
      compareField(tItem.amount, pItem.amount, "decimal"),
      compareField(tItem.batch, pItem.batch, "text"),
      compareField(tItem.expiry, pItem.expiry, "text"),
    ];

    let allOk = true;
    for (const fc of fieldChecks) {
      if (!fc.matched) allOk = false;
      if (fc.nullToNull) nullToNullMatches++;
      if (fc.nonNullTruth) {
        nonNullTotal++;
        if (fc.matched) nonNullMatched++;
      }
      if (fc.inventedNull) inventedNullErrors++;
      if (fc.missing) missingErrors++;
    }
    if (allOk) lineFullMatched++;

    if (tItem.bbox) {
      ious.push(pItem.bbox ? computeIoU(tItem.bbox, pItem.bbox) : 0);
    }
  }

  // Unmatched truth items count toward nonNullTotal and missingErrors
  for (let ti = 0; ti < truth.items.length; ti++) {
    if (usedTruth.has(ti)) continue;
    const tItem = truth.items[ti];
    const vals = [
      tItem.raw_name,
      tItem.quantity,
      tItem.free_quantity,
      tItem.unit,
      tItem.rate,
      tItem.discount,
      tItem.tax_rate,
      tItem.tax_amount,
      tItem.amount,
      tItem.batch,
      tItem.expiry,
    ];
    const nonNulls = vals.filter((v) => v !== null).length;
    nonNullTotal += nonNulls;
    missingErrors += nonNulls;
    if (tItem.bbox) ious.push(0);
  }

  if (truth.bboxes) {
    for (const [key, tBox] of Object.entries(truth.bboxes)) {
      const pBox = predicted.bboxes?.[key];
      ious.push(pBox ? computeIoU(tBox, pBox) : 0);
    }
  }

  const lineMatched = pairs.length;
  const lineTruth = truth.items.length;
  const linePredicted = predicted.items.length;

  const linePrecision =
    linePredicted > 0 ? lineMatched / linePredicted : lineTruth === 0 ? 1 : 0;
  const lineRecall =
    lineTruth > 0 ? lineMatched / lineTruth : linePredicted === 0 ? 1 : 0;
  const lineF1 =
    linePrecision + lineRecall > 0
      ? (2 * linePrecision * lineRecall) / (linePrecision + lineRecall)
      : 0;

  const bboxCount = ious.length;
  const bboxMeanIoU =
    bboxCount > 0 ? ious.reduce((s, v) => s + v, 0) / bboxCount : null;
  const bboxHitRateAt50 =
    bboxCount > 0 ? ious.filter((v) => v >= 0.5).length / bboxCount : null;

  return {
    billId: truth.meta.bill_id,
    failed: false,
    source: truth.meta.source,
    style: truth.meta.style,
    keyHeaderMatched,
    keyHeaderTotal,
    keyHeaderAccuracy: keyHeaderMatched / keyHeaderTotal,
    headerMatched,
    headerTotal: headerSpecs.length,
    headerAccuracy: headerMatched / headerSpecs.length,
    nonNullMatched,
    nonNullTotal,
    nullToNullMatches,
    inventedNullErrors,
    missingErrors,
    lineMatched,
    linePredicted,
    lineTruth,
    linePrecision,
    lineRecall,
    lineF1,
    lineFullMatched,
    lineItemFullAccuracy: lineTruth > 0 ? lineFullMatched / lineTruth : 1,
    bboxCount,
    bboxMeanIoU,
    bboxHitRateAt50,
    costUsd: runMetrics.costUsd ?? 0,
    latencyMs: runMetrics.latencyMs ?? 0,
  };
}

/**
 * Aggregates per-bill scores into a summary report across all bills
 * (failed extractions are already scored as 0 and included in denominators).
 */
export function aggregateReport(scores: BillScore[]): AggregateReport {
  const totalBills = scores.length;
  if (totalBills === 0) {
    return {
      totalBills: 0,
      failedBills: 0,
      schemaValidRate: 0,
      keyHeaderAccuracy: 0,
      allFieldsNonNullAccuracy: 0,
      nullToNullMatches: 0,
      inventedNullErrors: 0,
      missingErrors: 0,
      linePrecision: 0,
      lineRecall: 0,
      lineF1: 0,
      lineItemFullAccuracy: 0,
      bboxMeanIoU: null,
      bboxHitRateAt50: null,
      totalCostUsd: 0,
      avgLatencyMs: 0,
    };
  }

  let failedBills = 0;
  let keyHeaderMatched = 0;
  let keyHeaderTotal = 0;
  let nonNullMatched = 0;
  let nonNullTotal = 0;
  let nullToNullMatches = 0;
  let inventedNullErrors = 0;
  let missingErrors = 0;
  let lineMatched = 0;
  let linePredicted = 0;
  let lineTruth = 0;
  let lineFullMatched = 0;
  let bboxWeight = 0;
  let bboxIoUSum = 0;
  let bboxHitSum = 0;
  let totalCostUsd = 0;
  let totalLatencyMs = 0;

  for (const s of scores) {
    if (s.failed) failedBills++;
    keyHeaderMatched += s.keyHeaderMatched;
    keyHeaderTotal += s.keyHeaderTotal;
    nonNullMatched += s.nonNullMatched;
    nonNullTotal += s.nonNullTotal;
    nullToNullMatches += s.nullToNullMatches;
    inventedNullErrors += s.inventedNullErrors;
    missingErrors += s.missingErrors;
    lineMatched += s.lineMatched;
    linePredicted += s.linePredicted;
    lineTruth += s.lineTruth;
    lineFullMatched += s.lineFullMatched;
    if (s.bboxCount > 0 && s.bboxMeanIoU !== null && s.bboxHitRateAt50 !== null) {
      bboxWeight += s.bboxCount;
      bboxIoUSum += s.bboxMeanIoU * s.bboxCount;
      bboxHitSum += s.bboxHitRateAt50 * s.bboxCount;
    }
    totalCostUsd += s.costUsd;
    totalLatencyMs += s.latencyMs;
  }

  const linePrecision =
    linePredicted > 0 ? lineMatched / linePredicted : lineTruth === 0 ? 1 : 0;
  const lineRecall =
    lineTruth > 0 ? lineMatched / lineTruth : linePredicted === 0 ? 1 : 0;
  const lineF1 =
    linePrecision + lineRecall > 0
      ? (2 * linePrecision * lineRecall) / (linePrecision + lineRecall)
      : 0;

  return {
    totalBills,
    failedBills,
    schemaValidRate: (totalBills - failedBills) / totalBills,
    keyHeaderAccuracy: keyHeaderTotal > 0 ? keyHeaderMatched / keyHeaderTotal : 1,
    allFieldsNonNullAccuracy: nonNullTotal > 0 ? nonNullMatched / nonNullTotal : 1,
    nullToNullMatches,
    inventedNullErrors,
    missingErrors,
    linePrecision,
    lineRecall,
    lineF1,
    lineItemFullAccuracy: lineTruth > 0 ? lineFullMatched / lineTruth : 1,
    bboxMeanIoU: bboxWeight > 0 ? bboxIoUSum / bboxWeight : null,
    bboxHitRateAt50: bboxWeight > 0 ? bboxHitSum / bboxWeight : null,
    totalCostUsd,
    avgLatencyMs: totalLatencyMs / totalBills,
  };
}
