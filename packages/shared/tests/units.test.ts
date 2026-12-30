import { describe, expect, it } from "vitest";
import {
  computeBaseQuantity,
  extractPackFromName,
  normalizeItemText,
  normalizeUnitAndSize,
} from "../src/units.js";

describe("Phase 5(b): Unicode-Aware Text & Unit Normalisation", () => {
  it("normalizes weights, volumes, lengths, and counts to g, ml, m, pcs", () => {
    expect(normalizeUnitAndSize("0.5", "kg")).toEqual({
      packSize: "500",
      baseUnit: "g",
    });
    expect(normalizeUnitAndSize("500", "g")).toEqual({
      packSize: "500",
      baseUnit: "g",
    });
    expect(normalizeUnitAndSize("0.5", "L")).toEqual({
      packSize: "500",
      baseUnit: "ml",
    });
    expect(normalizeUnitAndSize("100", "cm")).toEqual({
      packSize: "1",
      baseUnit: "m",
    });
    expect(normalizeUnitAndSize("10", "strip")).toEqual({
      packSize: "10",
      baseUnit: "pcs",
    });
    // Box is never assumed to be pieces
    expect(normalizeUnitAndSize("1", "box")).toBeNull();
  });

  it("keeps Hindi vowel marks (matras) intact during Unicode-aware normalisation", () => {
    const hindiNorm = normalizeItemText("  ताज़ा दूध — 100% शुद्ध! ");
    expect(hindiNorm).toBe("ताज़ा दूध 100 शुद्ध");

    const extracted = extractPackFromName("आशीर्वाद आटा 5 किलो");
    expect(extracted).toEqual({
      normalizedName: "आशीर्वाद आटा",
      packSize: "5000",
      baseUnit: "g",
    });

    const hindiMl = extractPackFromName("ताज़ा दूध 500 मिली");
    expect(hindiMl).toEqual({
      normalizedName: "ताज़ा दूध",
      packSize: "500",
      baseUnit: "ml",
    });
  });

  it("computes base_quantity including free_quantity and requires confirmed boxToPiece for boxes", () => {
    // 10 + 2 free = 12 packs * 500g = 6000g
    expect(
      computeBaseQuantity({
        quantity: "10",
        freeQuantity: "2",
        unit: "pkt",
        packSize: "500",
        baseUnit: "g",
      })
    ).toBe("6000");

    // Box without boxToPiece returns null (never assumed)
    expect(
      computeBaseQuantity({
        quantity: "2",
        freeQuantity: "1",
        unit: "box",
        packSize: "500",
        baseUnit: "ml",
      })
    ).toBeNull();

    // Box with user-confirmed boxToPiece = 12 -> (2 + 1) * 12 * 500 = 18000ml
    expect(
      computeBaseQuantity({
        quantity: "2",
        freeQuantity: "1",
        unit: "box",
        packSize: "500",
        baseUnit: "ml",
        boxToPiece: "12",
      })
    ).toBe("18000");
  });

  it("supports bag and dozen (12 pcs), treats weight/volume qty as total, and returns null for unrecognised or unclear units", () => {
    expect(normalizeUnitAndSize("1", "bag")).toEqual({ packSize: "1", baseUnit: "pcs" });
    expect(normalizeUnitAndSize("1", "dozen")).toEqual({ packSize: "12", baseUnit: "pcs" });

    // Atta 5KG, 4 bag (+1 free) -> 5 * 5000g = 25000g
    expect(
      computeBaseQuantity({
        quantity: "4",
        freeQuantity: "1",
        unit: "bag",
        packSize: "5000",
        baseUnit: "g",
      })
    ).toBe("25000");

    // Atta 5KG, 10 kg (+2 kg free) -> weight unit means quantity is ALREADY the total = 12000g
    expect(
      computeBaseQuantity({
        quantity: "10",
        freeQuantity: "2",
        unit: "kg",
        packSize: "5000",
        baseUnit: "g",
      })
    ).toBe("12000");

    // Eggs, 2 dozen (+0.5 dozen free), packSize 1 pcs -> 2.5 * 12 * 1 = 30 pcs
    expect(
      computeBaseQuantity({
        quantity: "2",
        freeQuantity: "0.5",
        unit: "dozen",
        packSize: "1",
        baseUnit: "pcs",
      })
    ).toBe("30");

    // Unrecognised unit or missing unit -> null (never guessed)
    expect(
      computeBaseQuantity({
        quantity: "4",
        unit: "bundle",
        packSize: "500",
        baseUnit: "g",
      })
    ).toBeNull();

    expect(
      computeBaseQuantity({
        quantity: "4",
        unit: null,
        packSize: "500",
        baseUnit: "g",
      })
    ).toBeNull();

    // Loose counted items with no packSize: dozen -> x12, plain pcs -> x1, bag/pkt -> null
    expect(
      computeBaseQuantity({
        quantity: "2",
        unit: "dozen",
        packSize: null,
        baseUnit: "pcs",
      })
    ).toBe("24");
    expect(
      computeBaseQuantity({
        quantity: "5",
        freeQuantity: "1",
        unit: "pcs",
        packSize: null,
        baseUnit: "pcs",
      })
    ).toBe("6");
    expect(
      computeBaseQuantity({
        quantity: "2",
        unit: "bag",
        packSize: null,
        baseUnit: "pcs",
      })
    ).toBeNull();
    expect(
      computeBaseQuantity({
        quantity: "2",
        unit: "pkt",
        packSize: null,
        baseUnit: "pcs",
      })
    ).toBeNull();
  });
});
