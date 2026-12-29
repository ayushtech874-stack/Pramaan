import crypto from "node:crypto";
import { getDocument } from "pdfjs-dist/legacy/build/pdf.mjs";
import sharp from "sharp";

export const MAX_BILL_BYTES = 10 * 1024 * 1024; // 10 MB total per bill
export const MAX_BILL_PAGES = 5;
export const MAX_IMAGE_PIXELS = 40_000_000; // 40 MP cap against decompression bombs
export const BLUR_LAPLACIAN_VARIANCE_THRESHOLD = 18;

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
 * Computes Laplacian variance on a grayscale downscaled image to flag blurry photos (FR4).
 */
async function checkImageBlur(buf: Buffer): Promise<boolean> {
  const { data } = await sharp(buf, { limitInputPixels: MAX_IMAGE_PIXELS })
    .grayscale()
    .resize({ width: 600, height: 600, fit: "inside", withoutEnlargement: true })
    .convolve({
      width: 3,
      height: 3,
      kernel: [0, 1, 0, 1, -4, 1, 0, 1, 0],
    })
    .raw()
    .toBuffer({ resolveWithObject: true });

  if (data.length === 0) return true;
  let sum = 0;
  let sumSq = 0;
  for (let i = 0; i < data.length; i += 1) {
    const v = data[i];
    sum += v;
    sumSq += v * v;
  }
  const mean = sum / data.length;
  const variance = sumSq / data.length - mean * mean;
  return variance < BLUR_LAPLACIAN_VARIANCE_THRESHOLD;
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
