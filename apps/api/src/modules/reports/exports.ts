import zlib from "node:zlib";

export const MAX_ZIP_EXPORT_BILLS = 100;

/**
 * Neutralizes spreadsheet formula injection on TEXT cells only.
 * Never applied to numeric cells so negative numbers like `-0.50` remain numeric.
 */
export function sanitizeCsvText(raw: string | null | undefined): string {
  if (raw === null || raw === undefined) return "";
  const str = String(raw);
  if (/^[=+\-@\t\r]/.test(str) || /^[=+\-@]/.test(str.trimStart())) {
    return `'${str}`;
  }
  return str;
}

function quoteCsvCell(val: string): string {
  if (/[",\r\n]/.test(val)) {
    return `"${val.replace(/"/g, '""')}"`;
  }
  return val;
}

export function formatCsvTextCell(raw: string | null | undefined): string {
  return quoteCsvCell(sanitizeCsvText(raw));
}

export function formatCsvNumericCell(raw: string | null | undefined): string {
  if (raw === null || raw === undefined) return "";
  return quoteCsvCell(String(raw));
}

export interface ExportBillRow {
  id: string;
  number: string | null;
  bill_date: string | null;
  supplier_name: string | null;
  supplier_gstin: string | null;
  status: string;
  taxable: string | null;
  cgst: string | null;
  sgst: string | null;
  igst: string | null;
  other: string | null;
  round_off: string | null;
  total: string | null;
  is_mock: boolean;
  is_synthetic_demo: boolean;
}

export interface ExportLineItemRow {
  bill_id: string;
  row_index: number;
  raw_name: string;
  quantity: string | null;
  free_quantity: string | null;
  unit: string | null;
  base_quantity: string | null;
  rate: string | null;
  discount: string | null;
  tax_rate: string | null;
  tax_amount: string | null;
  amount: string | null;
  batch: string | null;
  expiry: string | null;
  product_name: string | null;
  category_name: string | null;
}

export function getBillSourceLabel(flags: {
  is_mock: boolean;
  is_synthetic_demo: boolean;
}): "Mock" | "Synthetic demo" | "Real" {
  if (flags.is_mock) return "Mock";
  if (flags.is_synthetic_demo) return "Synthetic demo";
  return "Real";
}

const ITEM_CSV_COLUMNS = [
  "row_index",
  "raw_name",
  "quantity",
  "free_quantity",
  "unit",
  "base_quantity",
  "rate",
  "discount",
  "tax_rate",
  "tax_amount",
  "amount",
  "batch",
  "expiry",
  "product",
  "category",
];

function formatItemCells(item: ExportLineItemRow): string[] {
  return [
    formatCsvNumericCell(String(item.row_index + 1)),
    formatCsvTextCell(item.raw_name),
    formatCsvNumericCell(item.quantity),
    formatCsvNumericCell(item.free_quantity),
    formatCsvTextCell(item.unit),
    formatCsvNumericCell(item.base_quantity),
    formatCsvNumericCell(item.rate),
    formatCsvNumericCell(item.discount),
    formatCsvNumericCell(item.tax_rate),
    formatCsvNumericCell(item.tax_amount),
    formatCsvNumericCell(item.amount),
    formatCsvTextCell(item.batch),
    formatCsvTextCell(item.expiry),
    formatCsvTextCell(item.product_name),
    formatCsvTextCell(item.category_name ?? "Uncategorised"),
  ];
}

/**
 * Builds a single-bill CSV with 3 sections: bill details, item table, and totals.
 * Prefixed with UTF-8 BOM for Excel Hindi/Devanagari compatibility.
 */
export function buildSingleBillCsv(
  bill: ExportBillRow,
  items: ExportLineItemRow[]
): string {
  const sourceLabel = getBillSourceLabel(bill);
  const lines: string[] = [
    [
      "section",
      "bill_id",
      "bill_number",
      "bill_date",
      "supplier_name",
      "supplier_gstin",
      "status",
      "source_label",
    ].join(","),
    [
      formatCsvTextCell("bill"),
      formatCsvTextCell(bill.id),
      formatCsvTextCell(bill.number),
      formatCsvTextCell(bill.bill_date),
      formatCsvTextCell(bill.supplier_name),
      formatCsvTextCell(bill.supplier_gstin),
      formatCsvTextCell(bill.status),
      formatCsvTextCell(sourceLabel),
    ].join(","),
    "",
    ITEM_CSV_COLUMNS.join(","),
    ...items.map((item) => formatItemCells(item).join(",")),
    "",
    [
      "section",
      "taxable",
      "cgst",
      "sgst",
      "igst",
      "other",
      "round_off",
      "total",
    ].join(","),
    [
      formatCsvTextCell("totals"),
      formatCsvNumericCell(bill.taxable),
      formatCsvNumericCell(bill.cgst),
      formatCsvNumericCell(bill.sgst),
      formatCsvNumericCell(bill.igst),
      formatCsvNumericCell(bill.other),
      formatCsvNumericCell(bill.round_off),
      formatCsvNumericCell(bill.total),
    ].join(","),
  ];

  return `\uFEFF${lines.join("\r\n")}\r\n`;
}

/**
 * Builds an all-items CSV across filtered bills: one row per item, never repeating bill totals.
 */
export function buildAllItemsCsv(
  billsById: Map<string, ExportBillRow>,
  items: ExportLineItemRow[]
): string {
  const header = [
    "bill_id",
    "bill_number",
    "bill_date",
    "supplier_name",
    "supplier_gstin",
    "status",
    "source_label",
    ...ITEM_CSV_COLUMNS,
  ].join(",");

  const rows: string[] = [];
  for (const item of items) {
    const bill = billsById.get(item.bill_id);
    if (!bill) continue;
    rows.push(
      [
        formatCsvTextCell(bill.id),
        formatCsvTextCell(bill.number),
        formatCsvTextCell(bill.bill_date),
        formatCsvTextCell(bill.supplier_name),
        formatCsvTextCell(bill.supplier_gstin),
        formatCsvTextCell(bill.status),
        formatCsvTextCell(getBillSourceLabel(bill)),
        ...formatItemCells(item),
      ].join(",")
    );
  }

  return `\uFEFF${[header, ...rows].join("\r\n")}\r\n`;
}

/**
 * Produces a filesystem-safe, collision-free CSV filename for a bill inside a ZIP archive.
 */
export function makeSafeBillCsvFilename(
  bill: Pick<ExportBillRow, "id" | "number" | "bill_date">,
  usedNames: Set<string>
): string {
  const rawSlug = (bill.number ?? bill.bill_date ?? "bill")
    .replace(/\.{2,}/g, "-")
    .replace(/[^A-Za-z0-9_-]+/g, "-")
    .replace(/^[-_]+|[-_]+$/g, "")
    .slice(0, 40);
  const safeSlug = rawSlug || "bill";
  const shortId = bill.id.replace(/[^A-Za-z0-9]/g, "").slice(0, 8);
  let candidate = `${safeSlug}-${shortId}.csv`;
  let counter = 2;
  while (usedNames.has(candidate.toLowerCase())) {
    candidate = `${safeSlug}-${shortId}-${counter}.csv`;
    counter += 1;
  }
  usedNames.add(candidate.toLowerCase());
  return candidate;
}

/**
 * Creates a standard Deflate-compressed ZIP archive with UTF-8 filenames.
 */
export function buildZipArchive(
  entries: Array<{ filename: string; content: Buffer }>
): Buffer {
  const localChunks: Buffer[] = [];
  const centralChunks: Buffer[] = [];
  let offset = 0;

  for (const entry of entries) {
    const nameBuf = Buffer.from(entry.filename, "utf8");
    const uncompressed = entry.content;
    const compressed = zlib.deflateRawSync(uncompressed);
    const crc = zlib.crc32(uncompressed) >>> 0;

    // Local file header (30 bytes + filename)
    const localHeader = Buffer.alloc(30);
    localHeader.writeUInt32LE(0x04034b50, 0); // signature
    localHeader.writeUInt16LE(20, 4); // version needed (2.0)
    localHeader.writeUInt16LE(0x0800, 6); // UTF-8 filename flag
    localHeader.writeUInt16LE(8, 8); // compression method: deflate
    localHeader.writeUInt16LE(0, 10); // mod time
    localHeader.writeUInt16LE(0x5421, 12); // mod date
    localHeader.writeUInt32LE(crc, 14);
    localHeader.writeUInt32LE(compressed.length, 18);
    localHeader.writeUInt32LE(uncompressed.length, 22);
    localHeader.writeUInt16LE(nameBuf.length, 26);
    localHeader.writeUInt16LE(0, 28); // extra len

    localChunks.push(localHeader, nameBuf, compressed);

    // Central directory header (46 bytes + filename)
    const centralHeader = Buffer.alloc(46);
    centralHeader.writeUInt32LE(0x02014b50, 0); // signature
    centralHeader.writeUInt16LE(20, 4); // version made by
    centralHeader.writeUInt16LE(20, 6); // version needed
    centralHeader.writeUInt16LE(0x0800, 8); // UTF-8 flag
    centralHeader.writeUInt16LE(8, 10); // deflate
    centralHeader.writeUInt16LE(0, 12); // mod time
    centralHeader.writeUInt16LE(0x5421, 14); // mod date
    centralHeader.writeUInt32LE(crc, 16);
    centralHeader.writeUInt32LE(compressed.length, 20);
    centralHeader.writeUInt32LE(uncompressed.length, 24);
    centralHeader.writeUInt16LE(nameBuf.length, 28);
    centralHeader.writeUInt16LE(0, 30); // extra len
    centralHeader.writeUInt16LE(0, 32); // comment len
    centralHeader.writeUInt16LE(0, 34); // disk start
    centralHeader.writeUInt16LE(0, 36); // internal attrs
    centralHeader.writeUInt32LE(0, 38); // external attrs
    centralHeader.writeUInt32LE(offset, 42); // relative offset

    centralChunks.push(centralHeader, nameBuf);
    offset += localHeader.length + nameBuf.length + compressed.length;
  }

  const centralDir = Buffer.concat(centralChunks);
  const eocd = Buffer.alloc(22);
  eocd.writeUInt32LE(0x06054b50, 0); // EOCD signature
  eocd.writeUInt16LE(0, 4); // disk number
  eocd.writeUInt16LE(0, 6); // start disk
  eocd.writeUInt16LE(entries.length, 8);
  eocd.writeUInt16LE(entries.length, 10);
  eocd.writeUInt32LE(centralDir.length, 12);
  eocd.writeUInt32LE(offset, 16);
  eocd.writeUInt16LE(0, 20); // comment len

  return Buffer.concat([...localChunks, centralDir, eocd]);
}
