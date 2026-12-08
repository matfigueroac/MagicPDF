import { createHash } from 'node:crypto';
import fs from 'node:fs/promises';
import path from 'node:path';
import { inflateSync } from 'node:zlib';
import { PDFDict, PDFDocument, PDFName, PDFRawStream } from 'pdf-lib';
import catalog from './google-fonts.json';

const maxFontBytes = 9 * 1024 * 1024;
const maxPdfScanBytes = 48 * 1024 * 1024;
const maxAlternatives = 3;
const subsetPrefix = /^[A-Z]{6}\+/;

export function faceName(font?: string) {
  return font?.replace(subsetPrefix, '').toLowerCase().replace(/[^\p{L}\p{N}]/gu, '').replace(/regular$/, '');
}

const bundledFaces = new Map<string, string>();
for (const family of ['Sans', 'Serif', 'Mono']) {
  for (const style of ['Regular', 'Bold', 'Italic', 'BoldItalic']) {
    const name = `Liberation${family}-${style}`;
    bundledFaces.set(faceName(name)!, `${name}.ttf`);
  }
}

export function bundledFacePath(face: string) {
  const file = bundledFaces.get(face);
  if (!file) return;
  const root = process.resourcesPath && !process.defaultApp
    ? process.resourcesPath
    : path.resolve(__dirname, '..', 'assets');
  return path.join(root, 'fonts', 'liberation', file);
}

// Some exporters embed several variants of a face. Look only at the exact,
// unprefixed font programs in this document and leave licensing to PDFCraft.
const embeddedCache = new Map<string, Promise<Map<string, Buffer[]>>>();

export async function embeddedFaces(pdfPath: string, faces: Set<string>) {
  const info = await fs.stat(pdfPath);
  if (info.size > maxPdfScanBytes) return new Map<string, Buffer[]>();
  const cacheKey = JSON.stringify([pdfPath, info.mtimeMs, info.size, [...faces].sort()]);
  const previous = embeddedCache.get(cacheKey);
  if (previous) return previous;
  const pending = readEmbeddedFaces(pdfPath, faces).catch(() => new Map<string, Buffer[]>());
  if (embeddedCache.size >= 4) embeddedCache.delete(embeddedCache.keys().next().value!);
  embeddedCache.set(cacheKey, pending);
  return pending;
}

async function readEmbeddedFaces(pdfPath: string, faces: Set<string>) {
  const doc = await PDFDocument.load(await fs.readFile(pdfPath), { updateMetadata: false });
  const found = new Map<string, Buffer[]>();
  const seen = new Set<PDFRawStream>();
  let totalBytes = 0;
  for (const [, object] of doc.context.enumerateIndirectObjects()) {
    if (!(object instanceof PDFDict)) continue;
    const name = object.get(PDFName.of('FontName'));
    if (!(name instanceof PDFName) || subsetPrefix.test(name.decodeText())) continue;
    const face = faceName(name.decodeText());
    if (!face || !faces.has(face)) continue;
    const variants = found.get(face) ?? [];
    if (variants.length >= maxAlternatives) continue;
    try {
      const stream = object.lookup(PDFName.of('FontFile2')) ?? object.lookup(PDFName.of('FontFile3'));
      if (!(stream instanceof PDFRawStream) || seen.has(stream) || stream.getContentsSize() > maxFontBytes ||
        stream.dict.has(PDFName.of('DecodeParms'))) continue;
      seen.add(stream);
      const filter = stream.dict.lookupMaybe(PDFName.of('Filter'), PDFName)?.decodeText();
      if (filter && filter !== 'FlateDecode') continue;
      const bytes = filter
        ? inflateSync(stream.getContents(), { maxOutputLength: maxFontBytes })
        : Buffer.from(stream.getContents());
      if (bytes.length < 12 || (bytes.readUInt32BE(0) !== 0x00010000 && bytes.toString('ascii', 0, 4) !== 'OTTO')) continue;
      variants.push(bytes);
      found.set(face, variants);
      totalBytes += bytes.length;
      if (totalBytes >= maxPdfScanBytes) break;
    } catch {
      // A malformed or unsupported stream elsewhere in the PDF is optional.
    }
  }
  return found;
}

type OfficialFace = { file: string; blob: string; size: number };
const officialFaces = new Map<string, OfficialFace[]>();
for (const [file, blob, size] of catalog.fonts as [string, string, number][]) {
  const name = faceName(file.split('/').at(-1)?.replace(/\.(ttf|otf)$/i, ''));
  if (!name) continue;
  const faces = officialFaces.get(name) ?? [];
  if (faces.length < maxAlternatives) faces.push({ file, blob, size });
  officialFaces.set(name, faces);
}

const downloads = new Map<string, { bytes: Promise<Buffer | undefined>; retryAfter: number }>();

export async function* openSourceFaces(face: string) {
  // Only a recognized public catalog entry can cause a request. The URL never
  // contains text from the PDF or an arbitrary font name supplied by a document.
  for (const entry of officialFaces.get(face) ?? []) {
    const current = downloads.get(entry.blob);
    if (current && current.retryAfter > Date.now()) {
      const bytes = await current.bytes;
      if (bytes) yield bytes;
      continue;
    }
    const cached = {
      bytes: fetchOfficialFace(entry),
      retryAfter: Infinity,
    };
    if (downloads.size >= 12) downloads.delete(downloads.keys().next().value!);
    downloads.set(entry.blob, cached);
    const bytes = await cached.bytes;
    if (bytes) yield bytes;
    else cached.retryAfter = Date.now() + 60_000;
  }
}

async function fetchOfficialFace({ file, blob, size }: OfficialFace) {
  if (size > maxFontBytes) return;
  const encoded = file.split('/').map(part => encodeURIComponent(part)).join('/');
  const url = `https://raw.githubusercontent.com/google/fonts/${catalog.revision}/${encoded}`;
  try {
    const response = await fetch(url, { redirect: 'error', signal: AbortSignal.timeout(2800) });
    if (!response.ok || !response.body) return;
    const data = Buffer.alloc(size);
    let offset = 0;
    const reader = response.body.getReader();
    try {
      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        if (offset + value.byteLength > size) return;
        data.set(value, offset);
        offset += value.byteLength;
      }
    } finally {
      await reader.cancel().catch(() => {});
    }
    // Git's blob ID covers the expected byte count and the exact pinned file.
    const actual = createHash('sha1').update(`blob ${size}\0`).update(data).digest('hex');
    if (offset === size && actual === blob) return data;
  } catch {
    // Editing still works offline with fonts present on the computer or in the PDF.
  }
}
