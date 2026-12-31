import crypto from "node:crypto";
import { getDocument } from "pdfjs-dist/legacy/build/pdf.mjs";
import sharp from "sharp";

export const MAX_BILL_BYTES = 10 * 1024 * 1024; // 10 MB total per bill
export const MAX_BILL_PAGES = 5;
export const MAX_IMAGE_PIXELS = 40_000_000; // 40 MP cap against decompression bombs
/**
 * Threshold for mean signed Laplacian variance across the top 25% sharpest 8x8 tiles.
 * Calibrated on dev synthetic bills (26 bills); untested on real camera photos.
 */
export const BLUR_LAPLACIAN_VARIANCE_THRESHOLD = 1500;

export type DetectedMimeType = "image/jpeg" | "image/png" | "application/pdf";

export interface ValidatedUploadPage {
  page: number;
  buffer: Buffer;
  mimeType: DetectedMimeType;
  sizeBytes: number;
  sha256: string;
  isBlurry: boolean;
}

export interface ValidatedBillUpload {
  files: ValidatedUploadPage[];
  totalBytes: number;
  totalPages: number;
  blurWarning: boolean;
}

export class FileValidationError extends Error {
  readonly statusCode: number;
  readonly code: string;

  constructor(code: string, message: string, statusCode = 400) {
    super(message);
    this.code = code;
    this.statusCode = statusCode;
  }
}

/**
 * Sniffs file type strictly from magic bytes, ignoring client-supplied MIME or filename.
 */
export function detectMimeFromMagicBytes(buf: Buffer): DetectedMimeType | null {
  if (buf.length >= 3 && buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff) {
    return "image/jpeg";
  }
  if (
    buf.length >= 8 &&
    buf[0] === 0x89 &&
    buf[1] === 0x50 &&
    buf[2] === 0x4e &&
    buf[3] === 0x47 &&
    buf[4] === 0x0d &&
    buf[5] === 0x0a &&
    buf[6] === 0x1a &&
    buf[7] === 0x0a
  ) {
    return "image/png";
  }
  if (
    buf.length >= 5 &&
    buf[0] === 0x25 && // %
    buf[1] === 0x50 && // P
    buf[2] === 0x44 && // D
    buf[3] === 0x46 && // F
    buf[4] === 0x2d // -
  ) {
    return "application/pdf";
  }
  return null;
}

/**
 * Computes the mean signed 3x3 Laplacian variance over the top 12.5% sharpest tiles (8 of 64)
 * on an alpha-flattened, <=1200px grayscale image.
 * Using signed math avoids uint8 clamping and Sharp's 4-channel premultiplied convolve zeroing;
 * taking the sharpest 12.5% of tiles prevents wide blank margins from diluting crisp text.
 */
export async function computeImageBlurScore(buf: Buffer): Promise<number> {
  const { data, info } = await sharp(buf, { limitInputPixels: MAX_IMAGE_PIXELS })
    .flatten({ background: "#ffffff" })
    .grayscale()
    .resize({ width: 1200, height: 1200, fit: "inside", withoutEnlargement: true })
    .raw()
    .toBuffer({ resolveWithObject: true });

  const w = info.width;
  const h = info.height;
  if (w < 3 || h < 3 || data.length === 0) return 0;

  const lap = new Float64Array(w * h);
  for (let y = 1; y < h - 1; y += 1) {
    const rowOff = y * w;
    for (let x = 1; x < w - 1; x += 1) {
      const idx = rowOff + x;
      lap[idx] =
        data[idx - w] +
        data[idx + w] +
        data[idx - 1] +
        data[idx + 1] -
        4 * data[idx];
    }
  }

  const cols = Math.min(8, Math.max(1, w - 2));
  const rows = Math.min(8, Math.max(1, h - 2));
  const tileW = Math.floor(w / cols);
  const tileH = Math.floor(h / rows);
  const tileVars: number[] = [];

  for (let ty = 0; ty < rows; ty += 1) {
    const y0 = Math.max(1, ty * tileH);
    const y1 = Math.min(h - 1, ty === rows - 1 ? h - 1 : (ty + 1) * tileH);
    for (let tx = 0; tx < cols; tx += 1) {
      const x0 = Math.max(1, tx * tileW);
      const x1 = Math.min(w - 1, tx === cols - 1 ? w - 1 : (tx + 1) * tileW);
      let sum = 0;
      let sumSq = 0;
      let count = 0;
      for (let y = y0; y < y1; y += 1) {
        const rowOff = y * w;
        for (let x = x0; x < x1; x += 1) {
          const v = lap[rowOff + x];
          sum += v;
          sumSq += v * v;
          count += 1;
        }
      }
      if (count > 0) {
        const mean = sum / count;
        tileVars.push(sumSq / count - mean * mean);
      }
    }
  }

  if (tileVars.length === 0) return 0;
  tileVars.sort((a, b) => b - a);
  const topCount = Math.max(1, Math.ceil(tileVars.length * 0.125));
  let topSum = 0;
  for (let i = 0; i < topCount; i += 1) {
    topSum += tileVars[i];
  }
  return topSum / topCount;
}

/**
 * Flags blurry photos (FR4) when the top-tile signed Laplacian score falls below threshold.
 */
async function checkImageBlur(buf: Buffer): Promise<boolean> {
  const score = await computeImageBlurScore(buf);
  return score < BLUR_LAPLACIAN_VARIANCE_THRESHOLD;
}

/**
 * Validates an uploaded image buffer with sharp (pixel cap + header integrity) and checks blur.
 */
async function validateImageBuffer(
  buf: Buffer,
  expectedMime: "image/jpeg" | "image/png"
): Promise<{ isBlurry: boolean }> {
  try {
    const meta = await sharp(buf, { limitInputPixels: MAX_IMAGE_PIXELS }).metadata();
    const expectedFormat = expectedMime === "image/jpeg" ? "jpeg" : "png";
    if (
      meta.format !== expectedFormat ||
      !meta.width ||
      !meta.height ||
      meta.width * meta.height > MAX_IMAGE_PIXELS
    ) {
      throw new FileValidationError(
        "INVALID_IMAGE",
        "Image is invalid or exceeds maximum resolution"
      );
    }
    const isBlurry = await checkImageBlur(buf);
    return { isBlurry };
  } catch (err) {
    if (err instanceof FileValidationError) throw err;
    throw new FileValidationError(
      "INVALID_IMAGE",
      "Image is corrupted or exceeds maximum pixel dimensions"
    );
  }
}

/**
 * Validates a PDF buffer with pdfjs-dist: rejects encrypted, corrupted, empty, or >5 page PDFs.
 */
async function validatePdfBuffer(buf: Buffer): Promise<number> {
  let task: ReturnType<typeof getDocument> | undefined;
  try {
    task = getDocument({
      data: new Uint8Array(buf),
      verbosity: 0,
      useSystemFonts: false,
    });
    const doc = await task.promise;
    const permissions = await doc.getPermissions();
    if (permissions !== null) {
      throw new FileValidationError(
        "ENCRYPTED_PDF",
        "Encrypted or password-protected PDFs are not supported"
      );
    }
    const numPages = doc.numPages;
    if (!Number.isInteger(numPages) || numPages < 1) {
      throw new FileValidationError("INVALID_PDF", "PDF has no pages");
    }
    if (numPages > MAX_BILL_PAGES) {
      throw new FileValidationError(
        "TOO_MANY_PAGES",
        `PDF has ${numPages} pages; maximum is ${MAX_BILL_PAGES} pages`
      );
    }
    return numPages;
  } catch (err) {
    if (err instanceof FileValidationError) throw err;
    const name = (err as { name?: string })?.name ?? "";
    if (name === "PasswordException") {
      throw new FileValidationError(
        "ENCRYPTED_PDF",
        "Encrypted or password-protected PDFs are not supported"
      );
    }
    throw new FileValidationError(
      "INVALID_PDF",
      "PDF file is broken or unreadable"
    );
  } finally {
    if (task) {
      await task.destroy().catch(() => undefined);
    }
  }
}

/**
 * Validates all uploaded files for a single bill:
 * - 1..5 files, total <= 10 MB, total pages <= 5
 * - Magic-byte content sniffing (JPG/PNG/PDF only)
 * - Image pixel cap + blur detection
 * - Broken/encrypted PDF rejection
 */
export async function validateBillUpload(
  rawFiles: Array<{ buffer: Buffer }>
): Promise<ValidatedBillUpload> {
  if (!rawFiles || rawFiles.length === 0) {
    throw new FileValidationError("NO_FILES", "At least one bill file is required");
  }
  if (rawFiles.length > MAX_BILL_PAGES) {
    throw new FileValidationError(
      "TOO_MANY_PAGES",
      `Maximum ${MAX_BILL_PAGES} files/pages allowed per bill`
    );
  }

  let totalBytes = 0;
  let totalPages = 0;
  let blurWarning = false;
  const validated: ValidatedUploadPage[] = [];

  for (let i = 0; i < rawFiles.length; i += 1) {
    const buf = rawFiles[i].buffer;
    if (!buf || buf.length === 0) {
      throw new FileValidationError("EMPTY_FILE", "Uploaded file cannot be empty");
    }

    totalBytes += buf.length;
    if (totalBytes > MAX_BILL_BYTES) {
      throw new FileValidationError(
        "FILE_TOO_LARGE",
        `Total upload size exceeds ${MAX_BILL_BYTES / (1024 * 1024)} MB limit`,
        413
      );
    }

    const mimeType = detectMimeFromMagicBytes(buf);
    if (!mimeType) {
      throw new FileValidationError(
        "INVALID_FILE_TYPE",
        "Only JPG, PNG, and PDF files are supported"
      );
    }

    let isBlurry = false;
    if (mimeType === "application/pdf") {
      const pdfPages = await validatePdfBuffer(buf);
      totalPages += pdfPages;
    } else {
      const img = await validateImageBuffer(buf, mimeType);
      isBlurry = img.isBlurry;
      if (isBlurry) blurWarning = true;
      totalPages += 1;
    }

    if (totalPages > MAX_BILL_PAGES) {
      throw new FileValidationError(
        "TOO_MANY_PAGES",
        `Total pages (${totalPages}) exceeds maximum of ${MAX_BILL_PAGES} pages`
      );
    }

    const sha256 = crypto.createHash("sha256").update(buf).digest("hex");
    validated.push({
      page: i + 1,
      buffer: buf,
      mimeType,
      sizeBytes: buf.length,
      sha256,
      isBlurry,
    });
  }

  return {
    files: validated,
    totalBytes,
    totalPages,
    blurWarning,
  };
}
