import { execFile } from 'child_process';
import path from 'path';
import { randomUUID } from 'node:crypto';
import fs from 'fs';
const { replaceFile } = require('../electron/atomic-save.cjs');

export function getAppPaths() {
  const isPackaged = process.resourcesPath !== undefined && !process.defaultApp;

  // Find pdfcraft-cli.exe candidates across dev and production setups
  const candidates = [
    process.resourcesPath ? path.join(process.resourcesPath, 'bin', 'pdfcraft-cli.exe') : '',
    path.join(__dirname, '..', 'dist-pdfcraft', 'pdfcraft-cli.exe'),
    path.join(process.cwd(), 'dist-pdfcraft', 'pdfcraft-cli.exe'),
  ].filter(Boolean);

  const cliPath = candidates.find(c => fs.existsSync(c)) || candidates[0];

  let tempDir: string;
  let uploadsDir: string;

  if (isPackaged) {
    const appData = process.env.APPDATA || path.join(process.env.USERPROFILE || '', 'AppData', 'Roaming');
    tempDir = path.join(appData, 'MagicPDF', 'temp');
    uploadsDir = path.join(appData, 'MagicPDF', 'uploads');
  } else {
    tempDir = path.resolve(__dirname, '..', 'storage', 'temp');
    uploadsDir = path.resolve(__dirname, '..', 'storage', 'uploads');
  }

  if (!fs.existsSync(tempDir)) {
    fs.mkdirSync(tempDir, { recursive: true });
  }
  if (!fs.existsSync(uploadsDir)) {
    fs.mkdirSync(uploadsDir, { recursive: true });
  }

  return { cliPath, tempDir, uploadsDir };
}

export interface ParagraphInfo {
  paragraph: number;
  lines?: number[];
  rows?: number[][];
  text: string;
  editor_text?: string;
  font?: string;
  size?: number;
  color?: string;
  rect: [number, number, number, number]; // [x1, y1, x2, y2]
}

export interface LineInfo {
  line: number;
  text: string;
  box: [number, number, number, number]; // [x1, y1, x2, y2]
  font?: string;
  size?: number;
}

export interface ImageInfo {
  image: number;
  box: [number, number, number, number]; // [x1, y1, x2, y2]
  pixels?: [number, number];
  name?: string;
}

export interface DocInfo {
  doc?: number;
  pages: number;
  name: string;
  path: string;
  size: number;
}

/**
 * Execute a multi-step JSON script in pdfcraft-cli
 */
export async function runScript(steps: Array<{ tool: string; args: Record<string, any>; out?: string }>): Promise<any[]> {
  const { cliPath, tempDir } = getAppPaths();
  const scriptId = `script_${Date.now()}_${Math.random().toString(36).substring(2, 8)}.json`;
  const scriptPath = path.join(tempDir, scriptId);
  fs.writeFileSync(scriptPath, JSON.stringify(steps, null, 2), 'utf-8');

  return new Promise((resolve, reject) => {
    execFile(cliPath, ['run', '--script', scriptPath], { maxBuffer: 1024 * 1024 * 50 }, (error, stdout, stderr) => {
      try { fs.unlinkSync(scriptPath); } catch {}

      if (error) {
        return reject(new Error(stderr || error.message));
      }

      const results: any[] = [];
      const jsonBlocks = stdout.trim().split(/(?<=\})\s*(?=\{)/g);
      for (const block of jsonBlocks) {
        try {
          const parsed = JSON.parse(block.trim());
          results.push(parsed);
        } catch {}
      }
      resolve(results);
    });
  });
}

/**
 * Get basic document metadata
 */
export async function getPdfInfo(pdfPath: string): Promise<DocInfo> {
  const stats = fs.statSync(pdfPath);
  const steps = [
    { tool: 'doc_open', args: { path: pdfPath } },
    { tool: 'doc_close', args: { doc: 1 } }
  ];
  const results = await runScript(steps);
  const docData = results[0];
  if (!Number.isInteger(docData?.pages) || docData.pages < 1) throw new Error('No se pudo leer el PDF');

  return {
    doc: docData.doc,
    pages: docData.pages,
    name: path.basename(pdfPath),
    path: pdfPath,
    size: stats.size
  };
}

/**
 * Render a page to PNG image
 */
const renderCache = new Map<string, Promise<string>>();
let rendering = 0;
const renderWaiters: Array<() => void> = [];
export function getRenderStatus() { return {active:rendering,queued:renderWaiters.length}; }
export async function renderPage(pdfPath: string, pageNumber: number, dpi = 120): Promise<string> {
  if (!Number.isInteger(pageNumber) || pageNumber < 1 || !Number.isInteger(dpi) || dpi < 36 || dpi > 300) throw new Error('Página o resolución inválida');
  const stamp = await fs.promises.stat(pdfPath);
  const key = `${pdfPath}:${stamp.mtimeMs}:${stamp.size}:${pageNumber}:${dpi}`;
  const cached = renderCache.get(key);
  if (cached) return cached;
  const pending = (async () => {
    if (rendering >= 2) await new Promise<void>(resolve => renderWaiters.push(resolve));
    else rendering++;
    try { return await renderPageUncached(pdfPath, pageNumber, dpi); }
    finally { const next = renderWaiters.shift(); if (next) next(); else rendering--; }
  })();
  renderCache.set(key, pending);
  pending.catch(() => renderCache.delete(key));
  if (renderCache.size > 96) {
    const oldest = renderCache.keys().next().value!;
    const previous = renderCache.get(oldest)!;
    renderCache.delete(oldest);
    // Only files created by this process; never sweep historical user storage.
    void previous.then(file => { setTimeout(() => { void fs.promises.unlink(file).catch(() => {}); }, 60000).unref(); }).catch(() => {});
  }
  return pending;
}
async function renderPageUncached(pdfPath: string, pageNumber: number, dpi = 120): Promise<string> {
  const { cliPath, tempDir } = getAppPaths();
  const outName = `render_${path.basename(pdfPath, '.pdf')}_p${pageNumber}_${Date.now()}.png`;
  const outPath = path.join(tempDir, outName);

  return new Promise((resolve, reject) => {
    execFile(cliPath, ['render', pdfPath, '--page', pageNumber.toString(), '--dpi', dpi.toString(), '--out', outPath], { timeout: 60000 }, (err, _stdout, stderr) => {
      if (err) {
        return reject(new Error(stderr || err.message));
      }
      resolve(outPath);
    });
  });
}

/**
 * Get all editable text paragraphs for a specific page
 */
export async function getPageParagraphs(pdfPath: string, pageNumber: number): Promise<ParagraphInfo[]> {
  const steps = [
    { tool: 'doc_open', args: { path: pdfPath } },
    { tool: 'text_paragraphs', args: { doc: 1, page: pageNumber } },
    { tool: 'doc_close', args: { doc: 1 } }
  ];
  const results = await runScript(steps);
  const paragraphResult = results.find(r => r.paragraphs !== undefined);
  return paragraphResult?.paragraphs || [];
}

/**
 * Get all individual text lines for a specific page (for precise text selection & highlighting)
 */
export async function getPageLines(pdfPath: string, pageNumber: number): Promise<LineInfo[]> {
  const steps = [
    { tool: 'doc_open', args: { path: pdfPath } },
    { tool: 'text_lines', args: { doc: 1, page: pageNumber } },
    { tool: 'doc_close', args: { doc: 1 } }
  ];
  const results = await runScript(steps);
  const lineResult = results.find(r => r.lines !== undefined);
  return lineResult?.lines || [];
}

/**
 * Get all recognized images drawn on a page
 */
export async function getPageImages(pdfPath: string, pageNumber: number): Promise<ImageInfo[]> {
  const steps = [
    { tool: 'doc_open', args: { path: pdfPath } },
    { tool: 'page_images', args: { doc: 1, page: pageNumber } },
    { tool: 'doc_close', args: { doc: 1 } }
  ];
  const results = await runScript(steps);
  const imgResult = results.find(r => r.images !== undefined);
  return (imgResult?.images || []).map((image: any) => ({...image, box: image.box || image.rect}));
}

/**
 * Edit an image on a page (delete, rotate, replace, flip)
 */
export async function editImage(
  pdfPath: string,
  pageNumber: number,
  imageNumber: number,
  action: 'rotate' | 'delete' | 'replace' | 'flip_horizontal' | 'flip_vertical' | 'move',
  options: { path?: string; quarters?: number; rect?: [number, number, number, number] } = {}
): Promise<string> {
  const args: Record<string, any> = {
    doc: 1,
    page: pageNumber,
    image: imageNumber,
    action
  };
  if (options.path) args.path = options.path;
  if (options.quarters !== undefined) args.quarters = options.quarters;
  if (options.rect) args.rect = options.rect;

  const steps = [
    { tool: 'doc_open', args: { path: pdfPath } },
    { tool: 'image_edit', args },
    { tool: 'doc_save', args: { doc: 1, path: pdfPath } },
    { tool: 'doc_close', args: { doc: 1 } }
  ];
  await runScript(steps);
  return pdfPath;
}

/**
 * Edit/replace an existing paragraph
 */
type TextEditOptions = {
  font?: string; size?: number; color?: string; bold?: boolean; italic?: boolean; lineWidth?: number; sourceFont?: Buffer;
};
type EditedRun = { text: string; font?: string; rect: ParagraphInfo['rect'] };

function faceName(font?: string) {
  return font?.replace(/^[A-Z]{6}\+/, '').toLowerCase().replace(/[^\p{L}\p{N}]/gu, '').replace(/regular$/, '');
}

function editedRow(paragraph: ParagraphInfo, runs: EditedRun[], text: string, size: number) {
  const normalize = (value: string) => value.trim().normalize('NFC').replace(/\s+/gu, ' ');
  const expected = normalize(text);
  const [x1, y1, x2, y2] = paragraph.rect;
  const vertical = x2 - x1 < y2 - y1 && y2 - y1 > (paragraph.size || 0) * 1.2;
  const firstAxis = vertical ? 1 : 0;
  const crossAxis = 1 - firstAxis;
  const distance = (rect: EditedRun['rect']) => Math.min(
    Math.hypot(rect[0] - x1, rect[1] - y1), Math.hypot(rect[0] - x1, rect[3] - y2),
    Math.hypot(rect[2] - x2, rect[1] - y1), Math.hypot(rect[2] - x2, rect[3] - y2),
  );
  const candidates: { runs: EditedRun[]; extent: number; distance: number }[] = [];
  for (const [start, first] of runs.entries()) {
    if (distance(first.rect) > size * 1.5) continue;
    let combined = first.text;
    let low = first.rect[firstAxis], high = first.rect[firstAxis + 2];
    for (let end = start; end < runs.length; end++) {
      if (end > start) {
        const current = runs[end], previous = runs[end - 1];
        const crossDistance = Math.abs(current.rect[crossAxis + 2] - first.rect[crossAxis + 2]);
        const gap = Math.min(Math.abs(current.rect[firstAxis] - previous.rect[firstAxis + 2]),
          Math.abs(previous.rect[firstAxis] - current.rect[firstAxis + 2]));
        if (crossDistance > 1 || gap > size / 2) break;
        combined += current.text;
        low = Math.min(low, current.rect[firstAxis]);
        high = Math.max(high, current.rect[firstAxis + 2]);
      }
      const value = normalize(combined);
      if (value === expected) {
        candidates.push({ runs: runs.slice(start, end + 1), extent: high - low, distance: distance(first.rect) });
        break;
      }
      if (!expected.startsWith(value)) break;
    }
  }
  return candidates.sort((a, b) => a.distance - b.distance)[0];
}

export async function editParagraph<T>(
  pdfPath: string,
  pageNumber: number,
  paragraph: ParagraphInfo,
  newText: string,
  options: TextEditOptions,
  preview: ((file: string) => Promise<T>) | undefined = undefined,
): Promise<T | undefined> {
  const { lineWidth, sourceFont, ...format } = options;
  const editArgs: Record<string, any> = {
    doc: 1,
    page: pageNumber,
    paragraph: paragraph.paragraph,
    text: newText,
    width: lineWidth,
    ...format
  };

  const directory = preview ? getAppPaths().tempDir : path.dirname(pdfPath);
  const output = path.join(directory, `.magicpdf-edit-${randomUUID()}.pdf`);
  const fontPath = sourceFont ? path.join(getAppPaths().tempDir, `source-font-${randomUUID()}.ttf`) : undefined;
  const size = Math.max(paragraph.size || 1, format.size || 1);
  const source = faceName(paragraph.font);
  const keepFace = Boolean(source && newText.trim() && !format.font &&
    format.bold === undefined && format.italic === undefined);
  const fontError = () => new TextEditError(
    `La fuente ${paragraph.font?.replace(/^[A-Z]{6}\+/, '')} no incluye todas las letras. En Formato, carga la fuente original completa o elige otra fuente.`,
  );
  const stage = async (importPath?: string) => {
    const steps = [
      { tool: 'doc_open', args: { path: pdfPath } },
      ...(keepFace ? [{ tool: 'text_lines', args: { doc: 1, page: pageNumber } }] : []),
      ...(importPath ? [{ tool: 'text_font_import', args: { doc: 1, page: pageNumber, path: importPath } }] : []),
      { tool: 'text_edit', args: editArgs },
      { tool: 'text_lines', args: { doc: 1, page: pageNumber } },
      preview
        ? { tool: 'page_extract', args: { doc: 1, pages: [pageNumber], out: output } }
        : { tool: 'doc_save', args: { doc: 1, path: output } },
      { tool: 'doc_close', args: { doc: 1, discard_changes: preview ? true : undefined } },
    ];
    const results = await runScript(steps);
    const [edit, inspected, saved] = results.slice(-4);
    if (!Number.isFinite(saved?.bytes)) throw new Error('El motor no guardó el cambio de texto.');
    const row = newText.trim() && !/[\r\n]/.test(newText)
      ? editedRow(paragraph, (inspected?.lines ?? []).filter((line: EditedRun) => line.rect), newText, size)
      : undefined;
    if (importPath && faceName(results[keepFace ? 2 : 1]?.font) !== source) {
      throw new TextEditError('El archivo cargado debe ser exactamente la fuente y el estilo originales.');
    }
    const originalFonts = new Set([source]);
    if (keepFace) {
      const lineIds = new Set(paragraph.lines);
      for (const line of results[1]?.lines ?? []) {
        if (lineIds.has(line.line)) originalFonts.add(faceName(line.font));
      }
    }
    const fonts = row?.runs.map(run => run.font) ?? [edit?.paragraph?.font];
    return { row, matches: fonts.every(font => originalFonts.has(faceName(font))) };
  };
  try {
    if (keepFace && fontPath) await fs.promises.writeFile(fontPath, sourceFont!, { flag: 'wx' });
    const attempt = async (file?: string) => {
      try { return await stage(file); }
      catch (error) {
        if (error instanceof TextEditError) throw error;
        if (file && /text_font_import/.test(String(error))) {
          throw new TextEditError('No se pudo cargar esa fuente. Usa un archivo TTF u OTF que permita incrustación.');
        }
        if (keepFace && /text_edit.*(?:glyph|requires? .*font|source .*face)/i.test(String(error))) return undefined;
        throw error;
      }
    };
    let result = await attempt(keepFace ? fontPath : undefined);
    if (keepFace && !fontPath && !result?.matches) {
      const [catalog] = await runScript([{ tool: 'text_font_files', args: {} }]);
      const installed = catalog?.fonts?.find((font: { font: string; path: string }) => faceName(font.font) === source);
      if (installed) result = await attempt(installed.path);
    }
    if (keepFace && !result?.matches) throw fontError();
    if (lineWidth !== undefined && newText.trim() && (!result?.row || result.row.extent > lineWidth + 0.25)) {
      throw new TextEditError('El texto no cabe en una sola línea. Acórtalo o reduce el tamaño en Formato.');
    }
    if (preview) return await preview(output);
    await replaceFile(output, pdfPath);
  } finally {
    await Promise.all((fontPath ? [output, fontPath] : [output]).map(file => fs.promises.rm(file, { force: true })));
  }
}

export class TextEditError extends Error {}

/**
 * Add a new text element to a page
 */
export async function addTextToPage(
  pdfPath: string,
  pageNumber: number,
  text: string,
  at: [number, number],
  options: { font?: string; size?: number; color?: string; bold?: boolean; italic?: boolean; width?: number } = {}
): Promise<string> {
  const addArgs: Record<string, any> = {
    doc: 1,
    page: pageNumber,
    text,
    at,
    size: options.size || 14,
    font: options.font || 'helvetica',
    color: options.color || '#222226',
    bold: options.bold || false,
    italic: options.italic || false,
    width: options.width || 300
  };

  const steps = [
    { tool: 'doc_open', args: { path: pdfPath } },
    { tool: 'page_add_text', args: addArgs },
    { tool: 'doc_save', args: { doc: 1, path: pdfPath } },
    { tool: 'doc_close', args: { doc: 1 } }
  ];
  await runScript(steps);
  return pdfPath;
}

/**
 * Add an image (or stamp/signature PNG) to a page
 */
export async function addImageToPage(
  pdfPath: string,
  pageNumber: number,
  imagePath: string,
  at: [number, number],
  width?: number,
  height?: number
): Promise<string> {
  const { cliPath } = getAppPaths();
  const imgArgs: Record<string, any> = {
    doc: 1,
    page: pageNumber,
    path: imagePath,
    at
  };
  if (width) imgArgs.width = width;
  if (height) imgArgs.height = height;

  const steps = [
    { tool: 'doc_open', args: { path: pdfPath } },
    { tool: 'page_add_image', args: imgArgs },
    { tool: 'doc_save', args: { doc: 1, path: pdfPath } },
    { tool: 'doc_close', args: { doc: 1 } }
  ];
  await runScript(steps);
  return pdfPath;
}

/**
 * Combine (merge) multiple PDF files
 */
export async function combinePdfs(filePaths: string[], outputPath: string): Promise<string> {
  const { cliPath } = getAppPaths();
  return new Promise((resolve, reject) => {
    execFile(cliPath, ['combine', ...filePaths, '--out', outputPath], (err, _stdout, stderr) => {
      if (err) return reject(new Error(stderr || err.message));
      resolve(outputPath);
    });
  });
}

/**
 * Split a PDF into parts
 */
export async function splitPdf(pdfPath: string, every: number, outputDir: string): Promise<string[]> {
  const { cliPath } = getAppPaths();
  if (!fs.existsSync(outputDir)) {
    fs.mkdirSync(outputDir, { recursive: true });
  }
  return new Promise((resolve, reject) => {
    execFile(cliPath, ['split', pdfPath, '--every', every.toString(), '--out-dir', outputDir], (err, _stdout, stderr) => {
      if (err) return reject(new Error(stderr || err.message));
      const files = fs.readdirSync(outputDir).filter(f => f.endsWith('.pdf')).map(f => path.join(outputDir, f));
      resolve(files);
    });
  });
}

/**
 * Reorganize pages: rotate, delete, or reorder
 */
export async function reorganizePages(
  pdfPath: string,
  operations: {
    rotations?: Array<{ page: number; by: number }>;
    deletions?: number[];
    order?: number[];
  }
): Promise<string> {
  const { pages } = await getPdfInfo(pdfPath);
  const { rotations = [], deletions = [], order } = operations;
  const validPage = (page: number) => Number.isInteger(page) && page >= 1 && page <= pages;
  const deleted = new Set(deletions);
  if (deleted.size >= pages || deleted.size !== deletions.length || !deletions.every(validPage)) {
    throw new Error('Selección de páginas inválida');
  }
  const steps: Array<{ tool: string; args: Record<string, unknown> }> = [
    { tool: 'doc_open', args: { path: pdfPath } },
  ];
  for (const { page, by } of rotations) {
    if (!validPage(page) || ![90, 180, 270, -90].includes(by)) throw new Error('Rotación inválida');
    steps.push({ tool: 'page_rotate', args: { doc: 1, pages: [page], degrees: by } });
  }
  if (deletions.length) steps.push({ tool: 'page_delete', args: { doc: 1, pages: deletions } });
  if (order !== undefined) {
    const current = Array.from({ length: pages }, (_, i) => i + 1).filter(page => !deleted.has(page));
    if (!Array.isArray(order) || order.length !== current.length || new Set(order).size !== order.length ||
        !order.every(page => validPage(page) && !deleted.has(page))) throw new Error('Orden de páginas inválido');
    // Fija el prefijo de izquierda a derecha. Cada movimiento usa las posiciones vigentes.
    for (const [index, original] of order.entries()) {
      if (current[index] === original) continue;
      const from = current.indexOf(original, index + 1);
      steps.push({ tool: 'page_move', args: { doc: 1, pages: [from + 1], to: index + 1 } });
      current.splice(from, 1);
      current.splice(index, 0, original);
    }
  }
  const output = path.join(path.dirname(pdfPath), `${randomUUID()}.pdf`);
  try {
    steps.push({ tool: 'doc_save', args: { doc: 1, path: output } }, { tool: 'doc_close', args: { doc: 1 } });
    const results = await runScript(steps);
    if (results.some(result => result.error)) throw new Error('No se pudieron aplicar los cambios');
    if ((await getPdfInfo(output)).pages !== pages - deleted.size) throw new Error('Resultado de organización inválido');
    await fs.promises.rename(output, pdfPath);
  } finally {
    await fs.promises.rm(output, { force: true });
  }
  return pdfPath;
}

/**
 * Protect PDF with user/owner password
 */
export async function protectPdf(pdfPath: string, userPassword: string, ownerPassword?: string): Promise<string> {
  const args: Record<string, any> = {
    doc: 1,
    user: userPassword
  };
  if (ownerPassword) args.owner = ownerPassword;

  const steps = [
    { tool: 'doc_open', args: { path: pdfPath } },
    { tool: 'doc_protect', args },
    { tool: 'doc_save', args: { doc: 1, path: pdfPath } },
    { tool: 'doc_close', args: { doc: 1 } }
  ];
  await runScript(steps);
  return pdfPath;
}

/**
 * Redact sensitive area
 */
export async function redactArea(pdfPath: string, pageNumber: number, rect: [number, number, number, number]): Promise<string> {
  const steps = [
    { tool: 'doc_open', args: { path: pdfPath } },
    { tool: 'redact_mark', args: { doc: 1, page: pageNumber, rect } },
    { tool: 'redact_apply', args: { doc: 1 } },
    { tool: 'doc_save', args: { doc: 1, path: pdfPath } },
    { tool: 'doc_close', args: { doc: 1 } }
  ];
  await runScript(steps);
  return pdfPath;
}

/**
 * Compress PDF (Reduce File Size using doc_reduce)
 */
export async function compressPdf(pdfPath: string): Promise<string> {
  const { tempDir } = getAppPaths();
  const outPath = path.join(tempDir, `reduced_${Date.now()}_${path.basename(pdfPath)}`);

  const steps = [
    { tool: 'doc_open', args: { path: pdfPath } },
    { tool: 'doc_reduce', args: { doc: 1, path: outPath } },
    { tool: 'doc_close', args: { doc: 1 } }
  ];

  await runScript(steps);

  if (fs.existsSync(outPath) && fs.statSync(outPath).size > 0) {
    fs.copyFileSync(outPath, pdfPath);
    try { fs.unlinkSync(outPath); } catch {}
  }
  return pdfPath;
}

/**
 * Add Watermark to PDF
 */
export async function watermarkPdf(
  pdfPath: string,
  text: string,
  options: { opacity?: number; color?: string; font_size?: number; rotation?: number } = {}
): Promise<string> {
  const steps = [
    { tool: 'doc_open', args: { path: pdfPath } },
    {
      tool: 'doc_watermark',
      args: {
        doc: 1,
        text,
        opacity: options.opacity ?? 0.35,
        color: options.color ?? '#D90429',
        rotation: options.rotation ?? 45,
        font_size: options.font_size ?? 48
      }
    },
    { tool: 'doc_save', args: { doc: 1, path: pdfPath } },
    { tool: 'doc_close', args: { doc: 1 } }
  ];

  await runScript(steps);
  return pdfPath;
}

/**
 * Export document text to plain text string
 */
export async function exportText(pdfPath: string): Promise<string> {
  const { tempDir } = getAppPaths();
  const outTxtPath = path.join(tempDir, `text_${Date.now()}.txt`);

  const steps = [
    { tool: 'doc_open', args: { path: pdfPath } },
    { tool: 'doc_export_text', args: { doc: 1, path: outTxtPath } },
    { tool: 'doc_close', args: { doc: 1 } }
  ];

  await runScript(steps);

  if (fs.existsSync(outTxtPath)) {
    const textContent = fs.readFileSync(outTxtPath, 'utf-8');
    try { fs.unlinkSync(outTxtPath); } catch {}
    return textContent;
  }
  return '';
}
