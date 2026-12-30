import crypto from "node:crypto";
import fs from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import sharp from "sharp";
import { GroundTruthBillSchema, type GroundTruthBill } from "@pramaan/shared";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const SYNTHETIC_DIR = path.resolve(__dirname, "../synthetic");
const ALLOWLIST_PATH = path.resolve(
  __dirname,
  "../../packages/shared/src/synthetic-allowlist.json"
);

export interface BillSpec {
  bill: GroundTruthBill;
  layout: "gst-table" | "thermal" | "wholesale";
  displayDate: string;
  blurSigma?: number;
  rotateDeg?: number;
  fontFamily?: string;
}

export interface TextBox {
  label: string;
  x1: number;
  y1: number;
  x2: number;
  y2: number;
}

function escapeXml(s: string): string {
  return s
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;");
}

function estimateTextBox(
  label: string,
  text: string,
  x: number,
  y: number,
  fontSize: number,
  anchor: "start" | "middle" | "end" = "start"
): TextBox {
  // Conservative width estimate so overlap check catches tight spacing early
  const w = Math.ceil(text.length * fontSize * 0.62);
  const h = Math.ceil(fontSize * 1.15);
  let x1 = x;
  if (anchor === "middle") x1 = x - w / 2;
  if (anchor === "end") x1 = x - w;
  return { label, x1, y1: y - h, x2: x1 + w, y2: y };
}

function boxesOverlap(a: TextBox, b: TextBox): boolean {
  return a.x1 < b.x2 && a.x2 > b.x1 && a.y1 < b.y2 && a.y2 > b.y1;
}

function buildTotalsLines(bill: GroundTruthBill): string[] {
  const lines: string[] = [];
  if (bill.totals.taxable !== null) {
    lines.push(`Taxable: ${bill.totals.taxable}`);
  }
  if (bill.totals.cgst !== null && bill.totals.sgst !== null) {
    lines.push(`CGST: ${bill.totals.cgst}   SGST: ${bill.totals.sgst}`);
  }
  if (bill.totals.igst !== null) {
    lines.push(`IGST: ${bill.totals.igst}`);
  }
  if (bill.totals.other !== null) {
    lines.push(`Other Charges: ${bill.totals.other}`);
  }
  if (bill.totals.round_off !== null) {
    lines.push(`Round Off: ${bill.totals.round_off}`);
  }
  return lines;
}

/**
 * Renders one of three visibly distinct kirana bill layouts and returns both
 * the SVG markup and estimated text bounding boxes for automated overlap/clipping checks.
 */
export function renderBillSvg(spec: BillSpec): {
  svg: string;
  width: number;
  height: number;
  boxes: TextBox[];
} {
  const { bill, layout, displayDate } = spec;
  const boxes: TextBox[] = [];
  const totalsLines = buildTotalsLines(bill);

  if (layout === "thermal") {
    const width = 560;
    const pad = 28;
    const headerH = 165;
    const rowH = 58; // 2-line thermal item: name on line 1, qty x rate / tax / amount on line 2
    const footerH = 85 + totalsLines.length * 26 + 75;
    const height = headerH + bill.items.length * rowH + footerH;
    const font =
      spec.fontFamily ?? "'Nirmala UI', 'Noto Sans Devanagari', Consolas, monospace";

    const parts: string[] = [
      `<svg xmlns="http://www.w3.org/2000/svg" width="${width}" height="${height}" style="font-family: ${font};">`,
      `<rect width="100%" height="100%" fill="#faf9f5"/>`,
      `<rect x="14" y="14" width="${width - 28}" height="${height - 28}" fill="none" stroke="#444" stroke-width="1.2" stroke-dasharray="6,4"/>`,
    ];

    const name = bill.supplier.name ?? "";
    parts.push(`<text x="${width / 2}" y="52" font-size="21" font-weight="bold" text-anchor="middle" fill="#111">${escapeXml(name)}</text>`);
    boxes.push(estimateTextBox("supplier.name", name, width / 2, 52, 21, "middle"));

    if (bill.supplier.gstin) {
      const gst = `GSTIN: ${bill.supplier.gstin}`;
      parts.push(`<text x="${width / 2}" y="78" font-size="14" text-anchor="middle" fill="#333">${escapeXml(gst)}</text>`);
      boxes.push(estimateTextBox("supplier.gstin", gst, width / 2, 78, 14, "middle"));
    }

    const billNo = `Bill: ${bill.bill.number ?? ""}`;
    const dateStr = `Dt: ${displayDate}`;
    parts.push(`<text x="${pad}" y="114" font-size="14" fill="#111">${escapeXml(billNo)}</text>`);
    parts.push(`<text x="${width - pad}" y="114" font-size="14" text-anchor="end" fill="#111">${escapeXml(dateStr)}</text>`);
    boxes.push(estimateTextBox("bill.number", billNo, pad, 114, 14, "start"));
    boxes.push(estimateTextBox("bill.date", dateStr, width - pad, 114, 14, "end"));

    parts.push(`<line x1="${pad}" y1="132" x2="${width - pad}" y2="132" stroke="#555" stroke-dasharray="4,3"/>`);
    parts.push(`<text x="${pad}" y="152" font-size="13" font-weight="bold" fill="#222">ITEM / QTY x RATE (TAX)</text>`);
    parts.push(`<text x="${width - pad}" y="152" font-size="13" font-weight="bold" text-anchor="end" fill="#222">AMT</text>`);
    parts.push(`<line x1="${pad}" y1="162" x2="${width - pad}" y2="162" stroke="#555" stroke-dasharray="4,3"/>`);

    bill.items.forEach((item, idx) => {
      const y1 = headerH + 26 + idx * rowH;
      const y2 = y1 + 22;
      const qtyPart = `${item.quantity ?? ""}${item.free_quantity ? `+${item.free_quantity}` : ""}${item.unit ? ` ${item.unit}` : ""}`;
      const detail = `${qtyPart}  x  ${item.rate ?? ""}${item.tax_rate ? `  (${item.tax_rate}% tax)` : ""}`;
      const amt = item.amount ?? "";

      parts.push(`<text x="${pad}" y="${y1}" font-size="15" font-weight="bold" fill="#111">${escapeXml(item.raw_name)}</text>`);
      parts.push(`<text x="${pad + 12}" y="${y2}" font-size="14" fill="#333">${escapeXml(detail)}</text>`);
      parts.push(`<text x="${width - pad}" y="${y2}" font-size="15" text-anchor="end" fill="#111">${escapeXml(amt)}</text>`);

      boxes.push(estimateTextBox(`item[${idx}].name`, item.raw_name, pad, y1, 15, "start"));
      boxes.push(estimateTextBox(`item[${idx}].detail`, detail, pad + 12, y2, 14, "start"));
      boxes.push(estimateTextBox(`item[${idx}].amt`, amt, width - pad, y2, 15, "end"));
    });

    const fy = headerH + 24 + bill.items.length * rowH;
    parts.push(`<line x1="${pad}" y1="${fy}" x2="${width - pad}" y2="${fy}" stroke="#555" stroke-dasharray="4,3"/>`);

    totalsLines.forEach((line, i) => {
      const ty = fy + 28 + i * 26;
      parts.push(`<text x="${width - pad}" y="${ty}" font-size="14" text-anchor="end" fill="#222">${escapeXml(line)}</text>`);
      boxes.push(estimateTextBox(`totals[${i}]`, line, width - pad, ty, 14, "end"));
    });

    const grandY = fy + 38 + totalsLines.length * 26 + 24;
    const totalTxt = `TOTAL: Rs. ${bill.totals.total ?? ""}`;
    parts.push(`<text x="${width - pad}" y="${grandY}" font-size="20" font-weight="bold" text-anchor="end" fill="#000">${escapeXml(totalTxt)}</text>`);
    boxes.push(estimateTextBox("totals.total", totalTxt, width - pad, grandY, 20, "end"));
    parts.push(`</svg>`);

    return { svg: parts.join("\n"), width, height, boxes };
  }

  if (layout === "wholesale") {
    const width = 940;
    const pad = 32;
    const headerH = 180;
    const rowH = 44;
    const footerH = 70 + totalsLines.length * 26 + 85;
    const height = headerH + bill.items.length * rowH + footerH;
    const font =
      spec.fontFamily ?? "'Nirmala UI', 'Noto Sans Devanagari', Georgia, serif";

    const parts: string[] = [
      `<svg xmlns="http://www.w3.org/2000/svg" width="${width}" height="${height}" style="font-family: ${font};">`,
      `<rect width="100%" height="100%" fill="#ffffff"/>`,
      `<rect x="18" y="18" width="${width - 36}" height="${height - 36}" fill="none" stroke="#1f2937" stroke-width="2"/>`,
      `<rect x="18" y="18" width="${width - 36}" height="82" fill="#f1f5f9" stroke="#1f2937" stroke-width="1"/>`,
    ];

    const name = bill.supplier.name ?? "";
    parts.push(`<text x="${pad}" y="54" font-size="22" font-weight="bold" fill="#0f172a">${escapeXml(name)}</text>`);
    boxes.push(estimateTextBox("supplier.name", name, pad, 54, 22, "start"));

    if (bill.supplier.gstin) {
      const gst = `GSTIN: ${bill.supplier.gstin}`;
      parts.push(`<text x="${pad}" y="80" font-size="14" fill="#334155">${escapeXml(gst)}</text>`);
      boxes.push(estimateTextBox("supplier.gstin", gst, pad, 80, 14, "start"));
    }

    const billNo = `Invoice #: ${bill.bill.number ?? ""}`;
    const dateStr = `Date: ${displayDate}`;
    parts.push(`<text x="${width - pad}" y="52" font-size="15" font-weight="bold" text-anchor="end" fill="#0f172a">${escapeXml(billNo)}</text>`);
    parts.push(`<text x="${width - pad}" y="78" font-size="14" text-anchor="end" fill="#334155">${escapeXml(dateStr)}</text>`);
    boxes.push(estimateTextBox("bill.number", billNo, width - pad, 52, 15, "end"));
    boxes.push(estimateTextBox("bill.date", dateStr, width - pad, 78, 14, "end"));

    parts.push(`<rect x="${pad}" y="122" width="${width - pad * 2}" height="34" fill="#e2e8f0"/>`);
    parts.push(`<text x="${pad + 8}" y="145" font-size="14" font-weight="bold" fill="#1e293b">#</text>`);
    parts.push(`<text x="${pad + 48}" y="145" font-size="14" font-weight="bold" fill="#1e293b">Particulars</text>`);
    parts.push(`<text x="580" y="145" font-size="14" font-weight="bold" text-anchor="end" fill="#1e293b">Qty</text>`);
    parts.push(`<text x="690" y="145" font-size="14" font-weight="bold" text-anchor="end" fill="#1e293b">Rate</text>`);
    parts.push(`<text x="780" y="145" font-size="14" font-weight="bold" text-anchor="end" fill="#1e293b">Tax</text>`);
    parts.push(`<text x="${width - pad - 8}" y="145" font-size="14" font-weight="bold" text-anchor="end" fill="#1e293b">Amount</text>`);

    bill.items.forEach((item, idx) => {
      const y = headerH + 22 + idx * rowH;
      const sno = `${idx + 1}.`;
      const qtyTxt = `${item.quantity ?? ""}${item.free_quantity ? `+${item.free_quantity}` : ""}${item.unit ? ` ${item.unit}` : ""}`;
      const rateTxt = item.rate ?? "";
      const taxTxt = item.tax_rate ? `${item.tax_rate}%` : "-";
      const amtTxt = item.amount ?? "";

      parts.push(`<text x="${pad + 8}" y="${y}" font-size="15" fill="#111">${sno}</text>`);
      parts.push(`<text x="${pad + 48}" y="${y}" font-size="15" fill="#111">${escapeXml(item.raw_name)}</text>`);
      parts.push(`<text x="580" y="${y}" font-size="15" text-anchor="end" fill="#111">${escapeXml(qtyTxt)}</text>`);
      parts.push(`<text x="690" y="${y}" font-size="15" text-anchor="end" fill="#111">${escapeXml(rateTxt)}</text>`);
      parts.push(`<text x="780" y="${y}" font-size="15" text-anchor="end" fill="#111">${escapeXml(taxTxt)}</text>`);
      parts.push(`<text x="${width - pad - 8}" y="${y}" font-size="15" text-anchor="end" fill="#111">${escapeXml(amtTxt)}</text>`);

      boxes.push(estimateTextBox(`item[${idx}].sno`, sno, pad + 8, y, 15, "start"));
      boxes.push(estimateTextBox(`item[${idx}].name`, item.raw_name, pad + 48, y, 15, "start"));
      boxes.push(estimateTextBox(`item[${idx}].qty`, qtyTxt, 580, y, 15, "end"));
      boxes.push(estimateTextBox(`item[${idx}].rate`, rateTxt, 690, y, 15, "end"));
      boxes.push(estimateTextBox(`item[${idx}].tax`, taxTxt, 780, y, 15, "end"));
      boxes.push(estimateTextBox(`item[${idx}].amt`, amtTxt, width - pad - 8, y, 15, "end"));
    });

    const fy = headerH + 22 + bill.items.length * rowH;
    parts.push(`<line x1="${pad}" y1="${fy}" x2="${width - pad}" y2="${fy}" stroke="#1f2937" stroke-width="1.5"/>`);

    totalsLines.forEach((line, i) => {
      const ty = fy + 28 + i * 26;
      parts.push(`<text x="${width - pad - 8}" y="${ty}" font-size="15" text-anchor="end" fill="#222">${escapeXml(line)}</text>`);
      boxes.push(estimateTextBox(`totals[${i}]`, line, width - pad - 8, ty, 15, "end"));
    });

    const grandY = fy + 38 + totalsLines.length * 26 + 24;
    const totalTxt = `NET TOTAL: Rs. ${bill.totals.total ?? ""}`;
    parts.push(`<text x="${width - pad - 8}" y="${grandY}" font-size="20" font-weight="bold" text-anchor="end" fill="#000">${escapeXml(totalTxt)}</text>`);
    boxes.push(estimateTextBox("totals.total", totalTxt, width - pad - 8, grandY, 20, "end"));
    parts.push(`</svg>`);

    return { svg: parts.join("\n"), width, height, boxes };
  }

  // Default: gst-table layout (clean centered header, classic GST column grid)
  const width = 920;
  const pad = 32;
  const headerH = 175;
  const rowH = 42;
  const footerH = 70 + totalsLines.length * 26 + 85;
  const height = headerH + bill.items.length * rowH + footerH;
  const font =
    spec.fontFamily ?? "'Nirmala UI', 'Noto Sans Devanagari', Arial, sans-serif";

  const parts: string[] = [
    `<svg xmlns="http://www.w3.org/2000/svg" width="${width}" height="${height}" style="font-family: ${font};">`,
    `<rect width="100%" height="100%" fill="#fdfcf8"/>`,
    `<rect x="16" y="16" width="${width - 32}" height="${height - 32}" fill="none" stroke="#333" stroke-width="1.5"/>`,
  ];

  const name = bill.supplier.name ?? "";
  parts.push(`<text x="${width / 2}" y="52" font-size="22" font-weight="bold" text-anchor="middle" fill="#111">${escapeXml(name)}</text>`);
  boxes.push(estimateTextBox("supplier.name", name, width / 2, 52, 22, "middle"));

  if (bill.supplier.gstin) {
    const gst = `GSTIN: ${bill.supplier.gstin}`;
    parts.push(`<text x="${width / 2}" y="78" font-size="14" text-anchor="middle" fill="#333">${escapeXml(gst)}</text>`);
    boxes.push(estimateTextBox("supplier.gstin", gst, width / 2, 78, 14, "middle"));
  }

  const billNo = `Bill No: ${bill.bill.number ?? ""}`;
  const dateStr = `Date: ${displayDate}`;
  parts.push(`<text x="${pad}" y="114" font-size="15" fill="#111">${escapeXml(billNo)}</text>`);
  parts.push(`<text x="${width - pad}" y="114" font-size="15" text-anchor="end" fill="#111">${escapeXml(dateStr)}</text>`);
  boxes.push(estimateTextBox("bill.number", billNo, pad, 114, 15, "start"));
  boxes.push(estimateTextBox("bill.date", dateStr, width - pad, 114, 15, "end"));

  parts.push(`<line x1="${pad}" y1="132" x2="${width - pad}" y2="132" stroke="#555" stroke-width="1"/>`);
  parts.push(`<text x="${pad}" y="154" font-size="14" font-weight="bold" fill="#222">Item</text>`);
  parts.push(`<text x="580" y="154" font-size="14" font-weight="bold" text-anchor="end" fill="#222">Qty</text>`);
  parts.push(`<text x="690" y="154" font-size="14" font-weight="bold" text-anchor="end" fill="#222">Rate</text>`);
  parts.push(`<text x="780" y="154" font-size="14" font-weight="bold" text-anchor="end" fill="#222">Tax</text>`);
  parts.push(`<text x="${width - pad}" y="154" font-size="14" font-weight="bold" text-anchor="end" fill="#222">Amount</text>`);
  parts.push(`<line x1="${pad}" y1="164" x2="${width - pad}" y2="164" stroke="#555" stroke-width="1"/>`);

  bill.items.forEach((item, idx) => {
    const y = headerH + 28 + idx * rowH;
    const qtyTxt = `${item.quantity ?? ""}${item.free_quantity ? `+${item.free_quantity}` : ""}${item.unit ? ` ${item.unit}` : ""}`;
    const rateTxt = item.rate ?? "";
    const taxTxt = item.tax_rate ? `${item.tax_rate}%` : "-";
    const amtTxt = item.amount ?? "";

    parts.push(`<text x="${pad}" y="${y}" font-size="16" fill="#111">${escapeXml(item.raw_name)}</text>`);
    parts.push(`<text x="580" y="${y}" font-size="16" text-anchor="end" fill="#111">${escapeXml(qtyTxt)}</text>`);
    parts.push(`<text x="690" y="${y}" font-size="16" text-anchor="end" fill="#111">${escapeXml(rateTxt)}</text>`);
    parts.push(`<text x="780" y="${y}" font-size="16" text-anchor="end" fill="#111">${escapeXml(taxTxt)}</text>`);
    parts.push(`<text x="${width - pad}" y="${y}" font-size="16" text-anchor="end" fill="#111">${escapeXml(amtTxt)}</text>`);

    boxes.push(estimateTextBox(`item[${idx}].name`, item.raw_name, pad, y, 16, "start"));
    boxes.push(estimateTextBox(`item[${idx}].qty`, qtyTxt, 580, y, 16, "end"));
    boxes.push(estimateTextBox(`item[${idx}].rate`, rateTxt, 690, y, 16, "end"));
    boxes.push(estimateTextBox(`item[${idx}].tax`, taxTxt, 780, y, 16, "end"));
    boxes.push(estimateTextBox(`item[${idx}].amt`, amtTxt, width - pad, y, 16, "end"));
  });

  const fy = headerH + 26 + bill.items.length * rowH;
  parts.push(`<line x1="${pad}" y1="${fy}" x2="${width - pad}" y2="${fy}" stroke="#555" stroke-width="1"/>`);

  totalsLines.forEach((line, i) => {
    const ty = fy + 28 + i * 26;
    parts.push(`<text x="${width - pad}" y="${ty}" font-size="15" text-anchor="end" fill="#222">${escapeXml(line)}</text>`);
    boxes.push(estimateTextBox(`totals[${i}]`, line, width - pad, ty, 15, "end"));
  });

  const grandY = fy + 38 + totalsLines.length * 26 + 24;
  const totalTxt = `TOTAL: Rs. ${bill.totals.total ?? ""}`;
  parts.push(`<text x="${width - pad}" y="${grandY}" font-size="20" font-weight="bold" text-anchor="end" fill="#000">${escapeXml(totalTxt)}</text>`);
  boxes.push(estimateTextBox("totals.total", totalTxt, width - pad, grandY, 20, "end"));
  parts.push(`</svg>`);

  return { svg: parts.join("\n"), width, height, boxes };
}

/**
 * Automated layout check: asserts no text box overlaps another and no text box
 * crosses the inner border margin.
 */
export function validateSvgLayout(spec: BillSpec): string[] {
  const { width, height, boxes } = renderBillSvg(spec);
  const errors: string[] = [];
  const margin = 20;

  for (const b of boxes) {
    if (b.x1 < margin || b.x2 > width - margin || b.y1 < margin || b.y2 > height - margin) {
      errors.push(`${spec.bill.meta.bill_id}: "${b.label}" clips outside border (${b.x1.toFixed(0)},${b.y1.toFixed(0)})-(${b.x2.toFixed(0)},${b.y2.toFixed(0)})`);
    }
  }

  for (let i = 0; i < boxes.length; i++) {
    for (let j = i + 1; j < boxes.length; j++) {
      if (boxesOverlap(boxes[i], boxes[j])) {
        errors.push(`${spec.bill.meta.bill_id}: "${boxes[i].label}" overlaps "${boxes[j].label}"`);
      }
    }
  }

  return errors;
}

export const SYNTHETIC_SPECS: BillSpec[] = [
  {
    layout: "gst-table",
    displayDate: "18/12/2026",
    bill: {
      meta: { bill_id: "syn-kirana-001", supplier_key: "syn-ganesh-agencies", split: "dev", source: "synthetic", style: "printed", quality: "clean", pages: 1 },
      supplier: { name: "Shree Ganesh Agencies", gstin: "27AABCU9603R1ZM" },
      bill: { number: "INV-1042", date: "2026-12-18" },
      items: [
        { raw_name: "AMUL TAAZA 500ML", quantity: "10", free_quantity: "1", unit: "pcs", rate: "27.00", discount: null, tax_rate: "5.00", tax_amount: null, amount: "270.00", batch: null, expiry: null },
        { raw_name: "TATA SALT 1KG", quantity: "5", free_quantity: null, unit: "pcs", rate: "24.00", discount: null, tax_rate: "0.00", tax_amount: null, amount: "120.00", batch: null, expiry: null },
      ],
      totals: { taxable: "377.14", cgst: "6.43", sgst: "6.43", igst: null, other: null, round_off: "0.00", total: "390.00" },
    },
  },
  {
    layout: "thermal",
    displayDate: "19-Dec-26",
    blurSigma: 1.2,
    bill: {
      meta: { bill_id: "syn-kirana-002", supplier_key: "syn-ganesh-agencies", split: "dev", source: "synthetic", style: "printed", quality: "blurred", pages: 1 },
      supplier: { name: "Shree Ganesh Agencies", gstin: "27AABCU9603R1ZM" },
      bill: { number: "INV-1088", date: "2026-12-19" },
      items: [
        { raw_name: "PARLE G GOLD 100G", quantity: "24", free_quantity: null, unit: "pcs", rate: "9.00", discount: null, tax_rate: "18.00", tax_amount: null, amount: "216.00", batch: null, expiry: null },
        { raw_name: "FORTUNE OIL 1L", quantity: "6", free_quantity: null, unit: "pcs", rate: "135.00", discount: null, tax_rate: "5.00", tax_amount: null, amount: "810.00", batch: null, expiry: null },
      ],
      totals: { taxable: "954.49", cgst: "35.76", sgst: "35.76", igst: null, other: "20.00", round_off: "-0.01", total: "1046.00" },
    },
  },
  {
    layout: "wholesale",
    displayDate: "20-12-2026",
    rotateDeg: 3,
    bill: {
      meta: { bill_id: "syn-kirana-003", supplier_key: "syn-mahavir-traders", split: "dev", source: "synthetic", style: "printed", quality: "rotated", pages: 1 },
      supplier: { name: "Mahavir Wholesale Traders", gstin: "09AAACM4154G1Z5" },
      bill: { number: "MW-441", date: "2026-12-20" },
      items: [
        { raw_name: "AASHIRVAAD ATTA 5KG", quantity: "4", free_quantity: null, unit: "bag", rate: "225.00", discount: null, tax_rate: "5.00", tax_amount: null, amount: "900.00", batch: null, expiry: null },
        { raw_name: "SURF EXCEL EASY WASH 1KG", quantity: "8", free_quantity: null, unit: "pcs", rate: "118.00", discount: null, tax_rate: "18.00", tax_amount: null, amount: "944.00", batch: null, expiry: null },
      ],
      totals: { taxable: "1657.14", cgst: "93.43", sgst: "93.43", igst: null, other: null, round_off: "0.00", total: "1844.00" },
    },
  },
  {
    layout: "gst-table",
    displayDate: "21/12/26",
    bill: {
      meta: { bill_id: "syn-kirana-004", supplier_key: "syn-hindi-bhandar", split: "dev", source: "synthetic", style: "printed", quality: "clean", pages: 1 },
      supplier: { name: "श्री बालाजी किराना भंडार", gstin: "07AABCB1234F1Z2" },
      bill: { number: "HB-201", date: "2026-12-21" },
      items: [
        { raw_name: "अमूल ताज़ा 500ml", quantity: "12", free_quantity: null, unit: "pcs", rate: "27.00", discount: null, tax_rate: "5.00", tax_amount: null, amount: "324.00", batch: null, expiry: null },
        { raw_name: "टाटा नमक 1kg", quantity: "10", free_quantity: null, unit: "pcs", rate: "25.00", discount: null, tax_rate: "0.00", tax_amount: null, amount: "250.00", batch: null, expiry: null },
      ],
      totals: { taxable: "558.57", cgst: "7.71", sgst: "7.71", igst: null, other: null, round_off: "0.01", total: "574.00" },
    },
  },
  {
    layout: "thermal",
    displayDate: "22 Dec 2026",
    rotateDeg: -3,
    blurSigma: 1.0,
    bill: {
      meta: { bill_id: "syn-kirana-005", supplier_key: "syn-hindi-bhandar", split: "dev", source: "synthetic", style: "printed", quality: "blurred", pages: 1 },
      supplier: { name: "श्री बालाजी किराना भंडार", gstin: "07AABCB1234F1Z2" },
      bill: { number: "HB-219", date: "2026-12-22" },
      items: [
        { raw_name: "चीनी 1kg", quantity: "15", free_quantity: null, unit: "kg", rate: "42.00", discount: null, tax_rate: "5.00", tax_amount: null, amount: "630.00", batch: null, expiry: null },
        { raw_name: "सरसों तेल 1L", quantity: "4", free_quantity: null, unit: "pcs", rate: "160.00", discount: null, tax_rate: "5.00", tax_amount: null, amount: "640.00", batch: null, expiry: null },
      ],
      totals: { taxable: "1209.52", cgst: "30.24", sgst: "30.24", igst: null, other: "15.00", round_off: "0.00", total: "1285.00" },
    },
  },
  {
    layout: "wholesale",
    displayDate: "22/12/2026",
    bill: {
      meta: { bill_id: "syn-kirana-006", supplier_key: "syn-kaveri-distributors", split: "dev", source: "synthetic", style: "printed", quality: "clean", pages: 1 },
      supplier: { name: "Kaveri Distributors", gstin: "29AABCK9911D1Z8" },
      bill: { number: "KD-772", date: "2026-12-22" },
      items: [
        { raw_name: "RED LABEL TEA 250G", quantity: "10", free_quantity: null, unit: "pcs", rate: "130.00", discount: null, tax_rate: "5.00", tax_amount: null, amount: "1300.00", batch: null, expiry: null },
        { raw_name: "MAGGI 70G PACK", quantity: "36", free_quantity: "2", unit: "pcs", rate: "13.00", discount: null, tax_rate: "12.00", tax_amount: null, amount: "468.00", batch: null, expiry: null },
      ],
      totals: { taxable: "1655.95", cgst: null, sgst: null, igst: "112.05", other: null, round_off: "0.00", total: "1768.00" },
    },
  },
  {
    layout: "gst-table",
    displayDate: "23-12-2026",
    bill: {
      meta: { bill_id: "syn-kirana-007", supplier_key: "syn-lakshmi-fmcg", split: "test", source: "synthetic", style: "printed", quality: "clean", pages: 1 },
      supplier: { name: "Lakshmi FMCG Supply", gstin: "33AABCL5522K1Z1" },
      bill: { number: "LF-901", date: "2026-12-23" },
      items: [
        { raw_name: "DETTOL SOAP 125G", quantity: "12", free_quantity: null, unit: "pcs", rate: "40.00", discount: null, tax_rate: "18.00", tax_amount: null, amount: "480.00", batch: null, expiry: null },
        { raw_name: "COLGATE MAXFRESH 150G", quantity: "6", free_quantity: null, unit: "pcs", rate: "95.00", discount: null, tax_rate: "18.00", tax_amount: null, amount: "570.00", batch: null, expiry: null },
      ],
      totals: { taxable: "889.83", cgst: "80.09", sgst: "80.09", igst: null, other: null, round_off: "-0.01", total: "1050.00" },
    },
  },
  {
    layout: "thermal",
    displayDate: "24-Dec-26",
    blurSigma: 1.2,
    bill: {
      meta: { bill_id: "syn-kirana-008", supplier_key: "syn-lakshmi-fmcg", split: "test", source: "synthetic", style: "printed", quality: "blurred", pages: 1 },
      supplier: { name: "Lakshmi FMCG Supply", gstin: "33AABCL5522K1Z1" },
      bill: { number: "LF-915", date: "2026-12-24" },
      items: [
        { raw_name: "BRU INSTANT COFFEE 50G", quantity: "8", free_quantity: null, unit: "pcs", rate: "105.00", discount: null, tax_rate: "18.00", tax_amount: null, amount: "840.00", batch: null, expiry: null },
        { raw_name: "GOOD DAY BUTTER 100G", quantity: "20", free_quantity: null, unit: "pcs", rate: "18.00", discount: null, tax_rate: "18.00", tax_amount: null, amount: "360.00", batch: null, expiry: null },
      ],
      totals: { taxable: "1016.95", cgst: "91.53", sgst: "91.53", igst: null, other: null, round_off: "-0.01", total: "1200.00" },
    },
  },
  {
    layout: "wholesale",
    displayDate: "25/12/2026",
    rotateDeg: 3,
    bill: {
      meta: { bill_id: "syn-kirana-009", supplier_key: "syn-annapurna-hindi", split: "test", source: "synthetic", style: "printed", quality: "rotated", pages: 1 },
      supplier: { name: "अन्नपूर्णा दाल मिल", gstin: null },
      bill: { number: "ADM-55", date: "2026-12-25" },
      items: [
        { raw_name: "तूर दाल 1kg", quantity: "10", free_quantity: null, unit: "kg", rate: "145.00", discount: null, tax_rate: null, tax_amount: null, amount: "1450.00", batch: null, expiry: null },
        { raw_name: "मूंग दाल 1kg", quantity: "5", free_quantity: null, unit: "kg", rate: "110.00", discount: null, tax_rate: null, tax_amount: null, amount: "550.00", batch: null, expiry: null },
      ],
      totals: { taxable: null, cgst: null, sgst: null, igst: null, other: "30.00", round_off: null, total: "2030.00" },
    },
  },
  {
    layout: "gst-table",
    displayDate: "26 Dec 2026",
    rotateDeg: -2.5,
    bill: {
      meta: { bill_id: "syn-kirana-010", supplier_key: "syn-annapurna-hindi", split: "test", source: "synthetic", style: "printed", quality: "rotated", pages: 1 },
      supplier: { name: "अन्नपूर्णा दाल मिल", gstin: null },
      bill: { number: "ADM-62", date: "2026-12-26" },
      items: [
        { raw_name: "बासमती चावल 5kg", quantity: "3", free_quantity: null, unit: "bag", rate: "480.00", discount: null, tax_rate: "5.00", tax_amount: null, amount: "1440.00", batch: null, expiry: null },
        { raw_name: "पोहा 1kg", quantity: "10", free_quantity: null, unit: "kg", rate: "52.00", discount: null, tax_rate: null, tax_amount: null, amount: "520.00", batch: null, expiry: null },
      ],
      totals: { taxable: null, cgst: null, sgst: null, igst: null, other: null, round_off: "0.00", total: "1960.00" },
    },
  },
];

export const PLANTED_BILL_ERRORS: Record<
  string,
  { code: string; status: "fail" | "warning" | "cannot_check"; description: string }
> = {
  "syn-kirana-015": {
    code: "LINE_AMOUNT",
    status: "fail",
    description: "Line 0 amount printed as 340.00 instead of 280.00 (qty 10 x rate 28.00)",
  },
  "syn-kirana-022": {
    code: "BILL_TOTAL",
    status: "fail",
    description: "Grand total printed Rs 5.00 higher than taxable + tax",
  },
  "syn-kirana-028": {
    code: "TAX_SPLIT",
    status: "fail",
    description: "SGST Rs 1.00 higher than CGST",
  },
  "syn-kirana-033": {
    code: "GSTIN_FORMAT",
    status: "warning",
    description: "Unusual GSTIN state code 99",
  },
  "syn-kirana-036": {
    code: "BILL_DATE",
    status: "cannot_check",
    description: "Missing bill date (N/A) and missing taxable amount",
  },
};

function buildExtendedSyntheticSpecs(): BillSpec[] {
  const suppliers = [
    { key: "syn-mahalaxmi", name: "Mahalaxmi Provision Mart", gstin: "27AABCM1234R1Z5", split: "dev" as const, layout: "gst-table" as const },
    { key: "syn-bharat-traders", name: "Bharat Kirana & Oil", gstin: "27AAACB5678Q1Z2", split: "dev" as const, layout: "wholesale" as const },
    { key: "syn-shanti-hindi", name: "शांति किराना भंडार", gstin: null, split: "dev" as const, layout: "thermal" as const },
    { key: "syn-kaveri-dairy", name: "Kaveri Dairy & Foods", gstin: "29AAACK9012M1Z8", split: "dev" as const, layout: "gst-table" as const },
    { key: "syn-deccan-test", name: "Deccan Wholesale Co", gstin: "27AAACD3456N1Z1", split: "test" as const, layout: "wholesale" as const },
    { key: "syn-ganesh-hindi-test", name: "गणेश जनरल स्टोर्स", gstin: null, split: "test" as const, layout: "thermal" as const },
  ];

  const months = [
    { ym: "2026-10", disp: (d: string) => `${d}/10/2026` },
    { ym: "2026-11", disp: (d: string) => `${d}-Nov-26` },
    { ym: "2026-12", disp: (d: string) => `${d} Dec 2026` },
  ];

  // Product pools with spelling variants of repeated products across bills
  const englishPool: Array<Array<GroundTruthBill["items"][number]>> = [
    [
      { raw_name: "AMUL TAAZA 500ML", quantity: "10", free_quantity: "1", unit: "pkt", rate: "28.00", discount: null, tax_rate: "0.00", tax_amount: null, amount: "280.00", batch: null, expiry: null },
      { raw_name: "Amul Taza 500 ml", quantity: "10", free_quantity: null, unit: "pcs", rate: "28.00", discount: null, tax_rate: "0.00", tax_amount: null, amount: "280.00", batch: null, expiry: null },
      { raw_name: "Amul Taaza Toned 500ml", quantity: "10", free_quantity: null, unit: "pkt", rate: "28.00", discount: null, tax_rate: "0.00", tax_amount: null, amount: "280.00", batch: null, expiry: null },
    ],
    [
      { raw_name: "Tata Salt 1kg", quantity: "5", free_quantity: null, unit: "pkt", rate: "25.00", discount: null, tax_rate: "0.00", tax_amount: null, amount: "125.00", batch: null, expiry: null },
      { raw_name: "TATA SALT 1 KG", quantity: "4", free_quantity: null, unit: "bag", rate: "25.00", discount: null, tax_rate: "0.00", tax_amount: null, amount: "100.00", batch: null, expiry: null },
      { raw_name: "Tata Iodised Salt 1kg", quantity: "6", free_quantity: null, unit: "pkt", rate: "25.00", discount: null, tax_rate: "0.00", tax_amount: null, amount: "150.00", batch: null, expiry: null },
    ],
    [
      { raw_name: "Fortune Oil 1L", quantity: "4", free_quantity: null, unit: "btl", rate: "145.00", discount: null, tax_rate: "5.00", tax_amount: null, amount: "580.00", batch: null, expiry: null },
      { raw_name: "FORTUNE SOYA OIL 1 LTR", quantity: "2", free_quantity: null, unit: "pcs", rate: "145.00", discount: null, tax_rate: "5.00", tax_amount: null, amount: "290.00", batch: null, expiry: null },
    ],
    [
      { raw_name: "Parle-G 100g", quantity: "12", free_quantity: null, unit: "pkt", rate: "10.00", discount: null, tax_rate: "18.00", tax_amount: null, amount: "120.00", batch: null, expiry: null },
      { raw_name: "PARLE G BISCUIT 100G", quantity: "10", free_quantity: null, unit: "pkt", rate: "10.00", discount: null, tax_rate: "18.00", tax_amount: null, amount: "100.00", batch: null, expiry: null },
    ],
    [
      { raw_name: "Maggi 2-Min 70g", quantity: "10", free_quantity: null, unit: "pkt", rate: "14.00", discount: null, tax_rate: "12.00", tax_amount: null, amount: "140.00", batch: null, expiry: null },
      { raw_name: "MAGGI NOODLES 70G", quantity: "5", free_quantity: null, unit: "pcs", rate: "14.00", discount: null, tax_rate: "12.00", tax_amount: null, amount: "70.00", batch: null, expiry: null },
    ],
    [
      { raw_name: "Surf Excel 1kg", quantity: "2", free_quantity: null, unit: "pkt", rate: "130.00", discount: null, tax_rate: "18.00", tax_amount: null, amount: "260.00", batch: null, expiry: null },
      { raw_name: "SURF EXCEL EASY WASH 1KG", quantity: "3", free_quantity: null, unit: "bag", rate: "130.00", discount: null, tax_rate: "18.00", tax_amount: null, amount: "390.00", batch: null, expiry: null },
    ],
  ];

  const hindiPool: Array<Array<GroundTruthBill["items"][number]>> = [
    [
      { raw_name: "आशीर्वाद आटा 5 किलो", quantity: "2", free_quantity: null, unit: "bag", rate: "260.00", discount: null, tax_rate: "5.00", tax_amount: null, amount: "520.00", batch: null, expiry: null },
      { raw_name: "आशीर्वाद गेहूं आटा 5 किलो", quantity: "3", free_quantity: null, unit: "bag", rate: "260.00", discount: null, tax_rate: "5.00", tax_amount: null, amount: "780.00", batch: null, expiry: null },
    ],
    [
      { raw_name: "ताज़ा दूध 500 मिली", quantity: "8", free_quantity: null, unit: "pkt", rate: "27.00", discount: null, tax_rate: "0.00", tax_amount: null, amount: "216.00", batch: null, expiry: null },
      { raw_name: "अमूल ताज़ा दूध 500 मिली", quantity: "6", free_quantity: null, unit: "pkt", rate: "27.00", discount: null, tax_rate: "0.00", tax_amount: null, amount: "162.00", batch: null, expiry: null },
    ],
    [
      { raw_name: "बासमती चावल 5kg", quantity: "2", free_quantity: null, unit: "bag", rate: "480.00", discount: null, tax_rate: "5.00", tax_amount: null, amount: "960.00", batch: null, expiry: null },
      { raw_name: "बासमती राइस 5 किलो", quantity: "1", free_quantity: null, unit: "bag", rate: "480.00", discount: null, tax_rate: "5.00", tax_amount: null, amount: "480.00", batch: null, expiry: null },
    ],
    [
      { raw_name: "सरसों तेल 1 लीटर", quantity: "4", free_quantity: null, unit: "btl", rate: "160.00", discount: null, tax_rate: "5.00", tax_amount: null, amount: "640.00", batch: null, expiry: null },
      { raw_name: "कच्ची घानी सरसों तेल 1L", quantity: "3", free_quantity: null, unit: "btl", rate: "160.00", discount: null, tax_rate: "5.00", tax_amount: null, amount: "480.00", batch: null, expiry: null },
    ],
    [
      { raw_name: "टाटा नमक 1 किलो", quantity: "10", free_quantity: null, unit: "pkt", rate: "25.00", discount: null, tax_rate: "0.00", tax_amount: null, amount: "250.00", batch: null, expiry: null },
      { raw_name: "टाटा आयोडीन नमक 1kg", quantity: "8", free_quantity: null, unit: "pkt", rate: "25.00", discount: null, tax_rate: "0.00", tax_amount: null, amount: "200.00", batch: null, expiry: null },
    ],
    [
      { raw_name: "हल्दी पाउडर 200 ग्राम", quantity: "5", free_quantity: null, unit: "pkt", rate: "60.00", discount: null, tax_rate: "5.00", tax_amount: null, amount: "300.00", batch: null, expiry: null },
      { raw_name: "एवरेस्ट हल्दी पाउडर 200g", quantity: "4", free_quantity: null, unit: "pkt", rate: "60.00", discount: null, tax_rate: "5.00", tax_amount: null, amount: "240.00", batch: null, expiry: null },
    ],
  ];

  const specs: BillSpec[] = [];
  for (let idx = 11; idx <= 40; idx++) {
    const sup = suppliers[(idx - 11) % suppliers.length];
    const m = months[(idx - 11) % months.length];
    const day = String(((idx * 3) % 25) + 2).padStart(2, "0");
    const isHindiSup = sup.key.includes("hindi");
    const pool = isHindiSup ? hindiPool : englishPool;

    // 2 to 6 items per bill, rotating spelling variants across bills
    const itemCount = idx === 20 || idx === 30 || idx === 35 ? 2 : 2 + (idx % 5);
    const items: GroundTruthBill["items"] = [];
    if (idx === 20 || idx === 30 || idx === 35) {
      // Explicit mixed 5% + 18% items
      items.push({ ...englishPool[2][1] }); // Fortune Soya Oil 290.00 @ 5%
      items.push({ ...englishPool[3][0] }); // Parle-G 120.00 @ 18%
    } else if (idx === 36) {
      // Two 0% items -> 0.00 tax
      items.push({ ...englishPool[0][0] });
      items.push({ ...englishPool[1][0] });
    } else {
      const supRound = Math.floor((idx - 11) / suppliers.length);
      for (let k = 0; k < itemCount; k++) {
        const variants = pool[(supRound + k) % pool.length];
        const chosen = variants[supRound % variants.length];
        items.push({ ...chosen });
      }
    }

    // Calculate taxable, CGST/SGST, round_off, and total from EACH line's tax_rate
    const sumPaise = items.reduce(
      (acc, it) => acc + Math.round(Number(it.amount) * 100),
      0
    );
    const totalTaxPaise = items.reduce((acc, it) => {
      const rate = Number(it.tax_rate ?? "0");
      return acc + Math.round((Number(it.amount) * 100 * rate) / 100);
    }, 0);
    let cgstPaise = Math.floor(totalTaxPaise / 2);
    let sgstPaise = cgstPaise;
    const roundOffPaise = totalTaxPaise - cgstPaise - sgstPaise;
    let totalPaise = sumPaise + cgstPaise + sgstPaise + roundOffPaise;

    let billDate: string | null = `${m.ym}-${day}`;
    let displayDate = m.disp(day);
    let taxableStr: string | null = (sumPaise / 100).toFixed(2);
    let gstin = sup.gstin;

    // Deliberate bill errors (listed in PLANTED_BILL_ERRORS)
    if (idx === 15) {
      // Line 0 amount printed 340.00 instead of 280.00 (taxable/total remain based on 280.00)
      items[0].amount = "340.00";
    } else if (idx === 22) {
      // Total mismatch (+5.00 unexplained difference)
      totalPaise += 500;
    } else if (idx === 28) {
      // CGST != SGST
      sgstPaise += 100;
      totalPaise = sumPaise + cgstPaise + sgstPaise + roundOffPaise;
    } else if (idx === 33) {
      // Unusual GSTIN state code 99
      gstin = "99AABCM1234R1Z5";
    } else if (idx === 36) {
      // Missing date and missing taxable
      billDate = null;
      displayDate = "N/A";
      taxableStr = null;
    }

    // Never call Hindi handwriting-style unless its font really changes
    const isHandwritingStyle = !isHindiSup && idx % 5 === 0;
    const isBlurred = idx % 4 === 0;
    const isRotated = !isBlurred && idx % 3 === 0;

    specs.push({
      layout: sup.layout,
      displayDate,
      blurSigma: isBlurred ? 1.05 : undefined,
      rotateDeg: isRotated ? (idx % 2 === 0 ? 2.2 : -2.2) : undefined,
      fontFamily: isHandwritingStyle
        ? "'Segoe Script', 'Comic Sans MS', cursive"
        : undefined,
      bill: {
        meta: {
          bill_id: `syn-kirana-${String(idx).padStart(3, "0")}`,
          supplier_key: sup.key,
          split: sup.split,
          source: "synthetic",
          style: isHandwritingStyle ? "handwriting-style" : "printed",
          quality: isBlurred ? "blurred" : isRotated ? "rotated" : "clean",
          pages: 1,
        },
        supplier: { name: sup.name, gstin },
        bill: { number: `SYN-${idx}`, date: billDate },
        items,
        totals: {
          taxable: taxableStr,
          cgst: (cgstPaise / 100).toFixed(2),
          sgst: (sgstPaise / 100).toFixed(2),
          igst: null,
          other: null,
          round_off: (roundOffPaise / 100).toFixed(2),
          total: (totalPaise / 100).toFixed(2),
        },
      },
    });
  }
  return specs;
}

export const EXTENDED_SYNTHETIC_SPECS: BillSpec[] = buildExtendedSyntheticSpecs();
export const ALL_SYNTHETIC_SPECS: BillSpec[] = [
  ...SYNTHETIC_SPECS,
  ...EXTENDED_SYNTHETIC_SPECS,
];

export async function generateSyntheticBills(): Promise<void> {
  await fs.mkdir(SYNTHETIC_DIR, { recursive: true });

  // Keep original 001..010 untouched on disk; generate 011..040
  for (const spec of EXTENDED_SYNTHETIC_SPECS) {
    const errors = validateSvgLayout(spec);
    if (errors.length > 0) {
      throw new Error(`Synthetic layout error:\n${errors.join("\n")}`);
    }

    const parsed = GroundTruthBillSchema.parse(spec.bill);
    const id = parsed.meta.bill_id;

    const { svg } = renderBillSvg(spec);
    let pipeline = sharp(Buffer.from(svg));
    if (spec.rotateDeg) {
      pipeline = pipeline.rotate(spec.rotateDeg, {
        background: { r: 245, g: 245, b: 240, alpha: 1 },
      });
    }
    if (spec.blurSigma) {
      pipeline = pipeline.blur(spec.blurSigma);
    }

    await pipeline.png().toFile(path.join(SYNTHETIC_DIR, `${id}.png`));
    await fs.writeFile(
      path.join(SYNTHETIC_DIR, `${id}.json`),
      `${JSON.stringify(parsed, null, 2)}\n`,
      "utf8"
    );
  }

  // Build committed SHA-256 allowlist across all 40 committed synthetic PNGs
  const allowlist: Record<string, string> = {};
  for (const spec of ALL_SYNTHETIC_SPECS) {
    const id = spec.bill.meta.bill_id;
    const buf = await fs.readFile(path.join(SYNTHETIC_DIR, `${id}.png`));
    const sha256 = crypto.createHash("sha256").update(buf).digest("hex");
    allowlist[sha256] = id;
  }
  await fs.writeFile(
    ALLOWLIST_PATH,
    `${JSON.stringify(allowlist, null, 2)}\n`,
    "utf8"
  );
}

const isDirectRun =
  process.argv[1] &&
  path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);

if (isDirectRun) {
  generateSyntheticBills()
    .then(() => {
      console.log(`Generated ${SYNTHETIC_SPECS.length} synthetic bills in ${SYNTHETIC_DIR}`);
    })
    .catch((err) => {
      console.error(err);
      process.exit(1);
    });
}
