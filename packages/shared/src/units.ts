export type BaseUnit = "g" | "ml" | "pcs" | "m";

export const BASE_UNITS: readonly BaseUnit[] = ["g", "ml", "pcs", "m"];

interface UnitMapping {
  baseUnit: BaseUnit;
  /** Multiplier scaled by 1000 (e.g. 1000 = 1x, 1000000 = 1000x, 10 = 0.01x, 1 = 0.001x) */
  multiplierMilli: bigint;
}

const UNIT_MAP: Record<string, UnitMapping> = {
  // Weight -> g
  kg: { baseUnit: "g", multiplierMilli: 1_000_000n },
  kgs: { baseUnit: "g", multiplierMilli: 1_000_000n },
  kilo: { baseUnit: "g", multiplierMilli: 1_000_000n },
  kilogram: { baseUnit: "g", multiplierMilli: 1_000_000n },
  kilograms: { baseUnit: "g", multiplierMilli: 1_000_000n },
  "किलो": { baseUnit: "g", multiplierMilli: 1_000_000n },
  "किग्रा": { baseUnit: "g", multiplierMilli: 1_000_000n },
  g: { baseUnit: "g", multiplierMilli: 1_000n },
  gm: { baseUnit: "g", multiplierMilli: 1_000n },
  gms: { baseUnit: "g", multiplierMilli: 1_000n },
  gram: { baseUnit: "g", multiplierMilli: 1_000n },
  grams: { baseUnit: "g", multiplierMilli: 1_000n },
  "ग्राम": { baseUnit: "g", multiplierMilli: 1_000n },

  // Volume -> ml
  l: { baseUnit: "ml", multiplierMilli: 1_000_000n },
  lt: { baseUnit: "ml", multiplierMilli: 1_000_000n },
  ltr: { baseUnit: "ml", multiplierMilli: 1_000_000n },
  ltrs: { baseUnit: "ml", multiplierMilli: 1_000_000n },
  litre: { baseUnit: "ml", multiplierMilli: 1_000_000n },
  litres: { baseUnit: "ml", multiplierMilli: 1_000_000n },
  liter: { baseUnit: "ml", multiplierMilli: 1_000_000n },
  liters: { baseUnit: "ml", multiplierMilli: 1_000_000n },
  "लीटर": { baseUnit: "ml", multiplierMilli: 1_000_000n },
  "लिटर": { baseUnit: "ml", multiplierMilli: 1_000_000n },
  ml: { baseUnit: "ml", multiplierMilli: 1_000n },
  mls: { baseUnit: "ml", multiplierMilli: 1_000n },
  millilitre: { baseUnit: "ml", multiplierMilli: 1_000n },
  milliliter: { baseUnit: "ml", multiplierMilli: 1_000n },
  "मिली": { baseUnit: "ml", multiplierMilli: 1_000n },

  // Length -> m
  m: { baseUnit: "m", multiplierMilli: 1_000n },
  mtr: { baseUnit: "m", multiplierMilli: 1_000n },
  mtrs: { baseUnit: "m", multiplierMilli: 1_000n },
  meter: { baseUnit: "m", multiplierMilli: 1_000n },
  meters: { baseUnit: "m", multiplierMilli: 1_000n },
  metre: { baseUnit: "m", multiplierMilli: 1_000n },
  metres: { baseUnit: "m", multiplierMilli: 1_000n },
  "मीटर": { baseUnit: "m", multiplierMilli: 1_000n },
  cm: { baseUnit: "m", multiplierMilli: 10n },
  cms: { baseUnit: "m", multiplierMilli: 10n },
  mm: { baseUnit: "m", multiplierMilli: 1n },

  // Count -> pcs
  pc: { baseUnit: "pcs", multiplierMilli: 1_000n },
  pcs: { baseUnit: "pcs", multiplierMilli: 1_000n },
  piece: { baseUnit: "pcs", multiplierMilli: 1_000n },
  pieces: { baseUnit: "pcs", multiplierMilli: 1_000n },
  pkt: { baseUnit: "pcs", multiplierMilli: 1_000n },
  pkts: { baseUnit: "pcs", multiplierMilli: 1_000n },
  pack: { baseUnit: "pcs", multiplierMilli: 1_000n },
  packs: { baseUnit: "pcs", multiplierMilli: 1_000n },
  bag: { baseUnit: "pcs", multiplierMilli: 1_000n },
  bags: { baseUnit: "pcs", multiplierMilli: 1_000n },
  dozen: { baseUnit: "pcs", multiplierMilli: 12_000n },
  doz: { baseUnit: "pcs", multiplierMilli: 12_000n },
  dz: { baseUnit: "pcs", multiplierMilli: 12_000n },
  "दर्जन": { baseUnit: "pcs", multiplierMilli: 12_000n },
  unit: { baseUnit: "pcs", multiplierMilli: 1_000n },
  units: { baseUnit: "pcs", multiplierMilli: 1_000n },
  no: { baseUnit: "pcs", multiplierMilli: 1_000n },
  nos: { baseUnit: "pcs", multiplierMilli: 1_000n },
  bottle: { baseUnit: "pcs", multiplierMilli: 1_000n },
  btl: { baseUnit: "pcs", multiplierMilli: 1_000n },
  strip: { baseUnit: "pcs", multiplierMilli: 1_000n },
  tab: { baseUnit: "pcs", multiplierMilli: 1_000n },
  tabs: { baseUnit: "pcs", multiplierMilli: 1_000n },
  cap: { baseUnit: "pcs", multiplierMilli: 1_000n },
  caps: { baseUnit: "pcs", multiplierMilli: 1_000n },
  pouch: { baseUnit: "pcs", multiplierMilli: 1_000n },
  jar: { baseUnit: "pcs", multiplierMilli: 1_000n },
  tin: { baseUnit: "pcs", multiplierMilli: 1_000n },
  can: { baseUnit: "pcs", multiplierMilli: 1_000n },
  "नग": { baseUnit: "pcs", multiplierMilli: 1_000n },
  "पीस": { baseUnit: "pcs", multiplierMilli: 1_000n },
};

const BOX_UNITS = new Set(["box", "boxes", "case", "cases", "carton", "cartons", "ctn"]);
const LOOSE_COUNT_UNITS = new Set([
  "pc",
  "pcs",
  "piece",
  "pieces",
  "unit",
  "units",
  "no",
  "nos",
  "dozen",
  "doz",
  "dz",
  "नग",
  "पीस",
  "दर्जन",
]);

/** Parse decimal string into scaled BigInt (scale = 10^4, 4 decimal places). */
function parseScaled4(raw: string | number): bigint | null {
  const s = String(raw).trim();
  const match = /^(-?)(\d+)(?:\.(\d+))?$/.exec(s);
  if (!match) return null;
  const neg = match[1] === "-";
  const intPart = BigInt(match[2]);
  const fracRaw = (match[3] ?? "").slice(0, 4).padEnd(4, "0");
  const fracPart = BigInt(fracRaw);
  const val = intPart * 10_000n + fracPart;
  return neg ? -val : val;
}

/** Format BigInt scaled by `10^scale` into a trimmed canonical decimal string. */
function formatScaled(val: bigint, scale: number): string {
  const neg = val < 0n;
  const abs = neg ? -val : val;
  const factor = 10n ** BigInt(scale);
  const intPart = abs / factor;
  const fracPart = (abs % factor).toString().padStart(scale, "0").replace(/0+$/, "");
  const out = fracPart.length > 0 ? `${intPart}.${fracPart}` : `${intPart}`;
  return neg && out !== "0" ? `-${out}` : out;
}

/**
 * Normalizes product/alias text in a Unicode-aware way, preserving Hindi vowel marks
 * (combining marks `\p{M}`), letters (`\p{L}`), and digits (`\p{N}`).
 */
export function normalizeItemText(raw: string): string {
  return raw
    .normalize("NFC")
    .toLowerCase()
    .replace(/[^\p{L}\p{M}\p{N}]+/gu, " ")
    .replace(/\s+/g, " ")
    .trim();
}

/**
 * Converts a numeric pack size + unit into the canonical base unit (`g`, `ml`, `pcs`, `m`).
 * Box units are NOT assumed to be pieces and return null.
 */
export function normalizeUnitAndSize(
  valueRaw: string | number,
  unitRaw: string
): { packSize: string; baseUnit: BaseUnit } | null {
  const unitKey = unitRaw.normalize("NFC").trim().toLowerCase().replace(/\.+$/, "");
  const mapping = UNIT_MAP[unitKey];
  if (!mapping) return null;
  const val4 = parseScaled4(valueRaw);
  if (val4 === null || val4 <= 0n) return null;
  // val4 (10^4) * multiplierMilli (10^3) = scaled by 10^7 -> divide/round to 10^4
  const prod7 = val4 * mapping.multiplierMilli;
  const scaled4 = (prod7 + 500n) / 1_000n;
  return {
    packSize: formatScaled(scaled4, 4),
    baseUnit: mapping.baseUnit,
  };
}

export interface ExtractedPack {
  normalizedName: string;
  packSize: string | null;
  baseUnit: BaseUnit | null;
}

const PACK_REGEX =
  /(?:^|\s)(\d+(?:\.\d+)?)\s*(kgs?|kilo|kilograms?|gms?|grams?|g|ltrs?|litres?|liters?|lt|l|mls?|millilitres?|milliliters?|mtrs?|metres?|meters?|cms?|mm|m|pcs?|pieces?|pkts?|packs?|bags?|dozen|doz|dz|units?|nos?|bottle|btl|strip|tabs?|caps?|pouch|jar|tin|can|किलो|किग्रा|ग्राम|लीटर|लिटर|मिली|मीटर|नग|पीस|दर्जन)(?=$|\s|[.,)/-])/iu;

/**
 * Extracts normalized name + canonical pack size and base unit (`g`, `ml`, `pcs`, `m`)
 * from a printed item name (e.g. `"Amul Taaza 500ml"` -> `amul taaza`, `500`, `ml`).
 */
export function extractPackFromName(rawName: string): ExtractedPack {
  const nfc = rawName.normalize("NFC");
  const match = PACK_REGEX.exec(nfc);
  if (!match) {
    return {
      normalizedName: normalizeItemText(nfc),
      packSize: null,
      baseUnit: null,
    };
  }

  const parsed = normalizeUnitAndSize(match[1], match[2]);
  if (!parsed) {
    return {
      normalizedName: normalizeItemText(nfc),
      packSize: null,
      baseUnit: null,
    };
  }

  const withoutPack = `${nfc.slice(0, match.index)} ${nfc.slice(
    match.index + match[0].length
  )}`;
  const normalizedName = normalizeItemText(withoutPack) || normalizeItemText(nfc);

  return {
    normalizedName,
    packSize: parsed.packSize,
    baseUnit: parsed.baseUnit,
  };
}

export function isBoxUnit(unitRaw: string | null | undefined): boolean {
  if (!unitRaw) return false;
  return BOX_UNITS.has(unitRaw.normalize("NFC").trim().toLowerCase().replace(/\.+$/, ""));
}

/**
 * Computes `base_quantity` in the product's base unit (`g`, `ml`, `pcs`, `m`),
 * always including `freeQuantity` (`quantity + freeQuantity`).
 * - Count units (`bag`, `pkt`, `pcs`, `dozen` = 12 pcs) multiply by `packSize`.
 * - Weight/volume/length units (`kg`, `g`, `l`, `ml`, `m`, `cm`) mean the quantity
 *   is already the total, converted to the canonical base unit.
 * - Box units require a user-confirmed `boxToPiece` factor.
 * - Unrecognised, missing, or mismatched units return `null` (never guessed).
 */
export function computeBaseQuantity(params: {
  quantity: string | null | undefined;
  freeQuantity?: string | null | undefined;
  unit?: string | null | undefined;
  packSize?: string | null | undefined;
  baseUnit?: BaseUnit | null | undefined;
  boxToPiece?: string | null | undefined;
}): string | null {
  if (!params.quantity || !params.unit) return null;
  const qty4 = parseScaled4(params.quantity);
  const free4 = params.freeQuantity ? parseScaled4(params.freeQuantity) : 0n;
  if (qty4 === null || free4 === null) return null;
  if (qty4 < 0n || free4 < 0n) return null;

  const totalQty4 = qty4 + free4;
  if (totalQty4 <= 0n) return "0";

  if (isBoxUnit(params.unit)) {
    if (!params.boxToPiece || !params.packSize || !params.baseUnit) return null;
    const factor4 = parseScaled4(params.boxToPiece);
    const pack4 = parseScaled4(params.packSize);
    if (factor4 === null || pack4 === null || factor4 <= 0n || pack4 <= 0n) return null;
    const prod12 = totalQty4 * factor4 * pack4;
    const scaled4 = (prod12 + 50_000_000n) / 100_000_000n;
    return formatScaled(scaled4, 4);
  }

  const unitParsed = normalizeUnitAndSize(1, params.unit);
  if (!unitParsed) return null; // Unrecognised unit -> never guessed

  if (unitParsed.baseUnit === "pcs") {
    const unitKey = params.unit.normalize("NFC").trim().toLowerCase().replace(/\.+$/, "");
    const countFactor4 = parseScaled4(unitParsed.packSize);
    if (countFactor4 === null || countFactor4 <= 0n) return null;

    if (!params.packSize) {
      // Loose counted items (dozen or plain pcs) with no packSize for a pcs product
      if (params.baseUnit === "pcs" && LOOSE_COUNT_UNITS.has(unitKey)) {
        const prod8 = totalQty4 * countFactor4;
        const scaled4 = (prod8 + 5_000n) / 10_000n;
        return formatScaled(scaled4, 4);
      }
      // Bags and packets with no packSize stay empty
      return null;
    }

    if (!params.baseUnit) return null;
    const pack4 = parseScaled4(params.packSize);
    if (pack4 === null || pack4 <= 0n) return null;
    const prod12 = totalQty4 * countFactor4 * pack4;
    const scaled4 = (prod12 + 50_000_000n) / 100_000_000n;
    return formatScaled(scaled4, 4);
  }

  // Weight, volume, or length unit: quantity is already the total in that unit
  if (params.baseUnit && params.baseUnit !== unitParsed.baseUnit) {
    return null; // Incompatible unit type -> unclear
  }
  const unitFactor4 = parseScaled4(unitParsed.packSize);
  if (unitFactor4 === null || unitFactor4 <= 0n) return null;
  const prod8 = totalQty4 * unitFactor4;
  const scaled4 = (prod8 + 5_000n) / 10_000n;
  return formatScaled(scaled4, 4);
}
