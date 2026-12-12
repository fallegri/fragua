import { promises as fsp } from "node:fs";
import path from "node:path";

/** Páginas máximas que se renderizan como imagen (visión). */
export const MAX_RENDER_PAGES = 5;
/** Ancho de las páginas renderizadas: suficiente para leer texto impreso. */
const RENDER_WIDTH = 1280;
/** Tope de texto extraído de un PDF (protege la BD y el contexto). */
const MAX_TEXT_BYTES = 2 * 1024 * 1024;

export interface PdfTextResult {
  pages: number;
  text: string;
  truncated: boolean;
  error?: string;
}

/** Extrae la capa de texto de un PDF. Los escaneos devuelven `text` vacío. */
export async function extractPdfText(data: Uint8Array): Promise<PdfTextResult> {
  let pdf: any;
  try {
    const { getDocumentProxy, extractText } = await import("unpdf");
    // pdf.js toma propiedad del buffer (lo desacopla): trabajar con una copia.
    pdf = await getDocumentProxy(new Uint8Array(data));
    const info = (await extractText(pdf, { mergePages: true })) as {
      totalPages?: number;
      text?: string | string[];
    };
    const raw = Array.isArray(info.text) ? info.text.join("\n") : (info.text ?? "");
    const pages =
      Number(info.totalPages) || (Array.isArray(info.text) ? info.text.length : 0);
    const truncated = raw.length > MAX_TEXT_BYTES;
    return {
      pages,
      text: truncated ? raw.slice(0, MAX_TEXT_BYTES) : raw,
      truncated,
    };
  } catch (err) {
    return {
      pages: 0,
      text: "",
      truncated: false,
      error: (err as Error).message,
    };
  } finally {
    await destroyPdf(pdf);
  }
}

/**
 * Renderiza hasta 5 páginas a PNG y devuelve sus rutas relativas a `root`.
 * `outDir` es la carpeta donde se guardan (junto al PDF).
 */
export async function renderPdfPages(
  data: Uint8Array,
  baseName: string,
  outDir: string,
  root: string,
  maxPages = MAX_RENDER_PAGES,
): Promise<{ pages: number; images: string[] }> {
  let pdf: any;
  try {
    const { getDocumentProxy, renderPageAsImage } = await import("unpdf");
    // Copia: pdf.js consume el buffer y otras llamadas necesitan el original.
    pdf = await getDocumentProxy(new Uint8Array(data));
    const total = Math.min(Number(pdf.numPages) || 0, maxPages);
    const images: string[] = [];
    for (let page = 1; page <= total; page++) {
      try {
        const png = await renderPageAsImage(pdf, page, {
          canvasImport: () => import("@napi-rs/canvas"),
          width: RENDER_WIDTH,
          format: "png",
        });
        const filename = `${baseName}.p${page}.png`;
        await fsp.writeFile(path.join(outDir, filename), png);
        images.push(
          path.relative(root, path.join(outDir, filename)).split(path.sep).join("/"),
        );
      } catch {
        // Una página problemática no debe tumbar el resto.
      }
    }
    return { pages: Number(pdf.numPages) || total, images };
  } catch {
    return { pages: 0, images: [] };
  } finally {
    await destroyPdf(pdf);
  }
}

async function destroyPdf(pdf: any): Promise<void> {
  try {
    await pdf?.loadingTask?.destroy();
  } catch {
    // ignore
  }
}
