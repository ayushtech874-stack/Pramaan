import { createCanvas, type Canvas, type SKRSContext2D } from "@napi-rs/canvas";
import { getDocument } from "pdfjs-dist/legacy/build/pdf.mjs";
import sharp from "sharp";

export const MAX_RENDERED_DIMENSION = 2048;
export const MAX_RENDERED_PAGES = 5;

export interface RenderedPage {
  page: number;
  buffer: Buffer;
  width: number;
  height: number;
  sizeBytes: number;
}

interface CanvasAndContext {
  canvas: Canvas;
  context: SKRSContext2D;
}

class NapiCanvasFactory {
  create(width: number, height: number): CanvasAndContext {
    const canvas = createCanvas(Math.max(1, Math.ceil(width)), Math.max(1, Math.ceil(height)));
    const context = canvas.getContext("2d");
    return { canvas, context };
  }

  reset(pair: CanvasAndContext, width: number, height: number): void {
    pair.canvas.width = Math.max(1, Math.ceil(width));
    pair.canvas.height = Math.max(1, Math.ceil(height));
  }

  destroy(pair: CanvasAndContext): void {
    pair.canvas.width = 0;
    pair.canvas.height = 0;
  }
}

async function normalizeToPng2048(input: Buffer): Promise<{
  buffer: Buffer;
  width: number;
  height: number;
}> {
  const { data, info } = await sharp(input)
    .rotate() // auto-rotate using EXIF orientation and strip EXIF metadata on PNG output
    .resize({
      width: MAX_RENDERED_DIMENSION,
      height: MAX_RENDERED_DIMENSION,
      fit: "inside",
      withoutEnlargement: true,
    })
    .png()
    .toBuffer({ resolveWithObject: true });

  return {
    buffer: data,
    width: info.width,
    height: info.height,
  };
}

async function renderPdfToPngs(pdfBytes: Buffer, maxPages: number): Promise<Buffer[]> {
  const canvasFactory = new NapiCanvasFactory();
  const task = getDocument({
    data: new Uint8Array(pdfBytes),
    verbosity: 0,
    useSystemFonts: false,
  });

  try {
    const doc = await task.promise;
    const count = Math.min(doc.numPages, maxPages);
    const pngs: Buffer[] = [];

    for (let p = 1; p <= count; p += 1) {
      const page = await doc.getPage(p);
      const baseViewport = page.getViewport({ scale: 1 });
      const longest = Math.max(baseViewport.width, baseViewport.height, 1);
      const scale = Math.min(2.0, MAX_RENDERED_DIMENSION / longest);
      const viewport = page.getViewport({ scale: Math.max(scale, 0.5) });

      const pair = canvasFactory.create(viewport.width, viewport.height);
      await page.render({
        canvasContext: pair.context as unknown as CanvasRenderingContext2D,
        viewport,
        canvas: pair.canvas as unknown as HTMLCanvasElement,
      }).promise;

      pngs.push(pair.canvas.toBuffer("image/png"));
      canvasFactory.destroy(pair);
    }

    return pngs;
  } finally {
    await task.destroy().catch(() => undefined);
  }
}

/**
 * Converts uploaded JPG/PNG/PDF bill files into normalized PNG pages
 * (auto-rotated, max 2048px on longest side, max 5 pages total).
 */
export async function renderBillFilesToPngPages(
  files: Array<{ mimeType: string; bytes: Buffer }>
): Promise<RenderedPage[]> {
  const rendered: RenderedPage[] = [];

  for (const file of files) {
    if (rendered.length >= MAX_RENDERED_PAGES) break;

    if (file.mimeType === "application/pdf") {
      const remaining = MAX_RENDERED_PAGES - rendered.length;
      const pdfPngs = await renderPdfToPngs(file.bytes, remaining);
      for (const rawPng of pdfPngs) {
        const normalized = await normalizeToPng2048(rawPng);
        rendered.push({
          page: rendered.length + 1,
          buffer: normalized.buffer,
          width: normalized.width,
          height: normalized.height,
          sizeBytes: normalized.buffer.length,
        });
      }
    } else {
      const normalized = await normalizeToPng2048(file.bytes);
      rendered.push({
        page: rendered.length + 1,
        buffer: normalized.buffer,
        width: normalized.width,
        height: normalized.height,
        sizeBytes: normalized.buffer.length,
      });
    }
  }

  return rendered;
}
