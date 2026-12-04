import { OPS } from "pdfjs-dist";
import type { PDFPageProxy, PageViewport } from "pdfjs-dist";
import type { TextItem } from "pdfjs-dist/types/src/display/api";

export type Point = [number, number];
type Box = { left: number; top: number; width: number; height: number };
type Glyph = { unicode: string; width: number; isSpace: boolean };
type FontMetrics = { characters: Map<string, number>; runs: Map<string, { advances: number[]; end: number }> };
type TextGeometry = { items: TextItem[]; fonts: Map<string, FontMetrics> };
type Stop = { index: number; row: number; x: number; baseline: number; height: number };
export type CaretLayout = { stops: Stop[]; angle: number };

const reader = new WeakMap<PDFPageProxy, Promise<TextGeometry>>();
const segmenter = new Intl.Segmenter(undefined, { granularity: "grapheme" });
const canonical = (text: string) => text.normalize("NFKC").replace(/\s/gu, " ");
const collapseSpaces = (text: string) => canonical(text).replace(/ +/g, " ");

export function withoutTrailingSpaces(text: string) {
  return text.replace(/[^\S\r\n]+$/u, "");
}

export function readTextGeometry(page: PDFPageProxy) {
  const cached = reader.get(page);
  if (cached) return cached;
  const load = Promise.all([page.getTextContent(), page.getOperatorList()]).then(([content, ops]) => {
    const fonts = new Map<string, FontMetrics>();
    let state = { id: "", size: 1, character: 0, word: 0 };
    const saved: typeof state[] = [];
    for (const [i, op] of ops.fnArray.entries()) {
      const args = ops.argsArray[i];
      switch (op) {
        case OPS.save:
        case OPS.paintFormXObjectBegin:
          saved.push({ ...state });
          break;
        case OPS.restore:
        case OPS.paintFormXObjectEnd:
          state = saved.pop() ?? state;
          break;
        case OPS.setFont:
          [state.id, state.size] = args;
          break;
        case OPS.setCharSpacing:
          state.character = args[0];
          break;
        case OPS.setWordSpacing:
          state.word = args[0];
          break;
        case OPS.showText: {
          if (!state.id || !state.size) break;
          let font = fonts.get(state.id);
          if (!font) {
            font = { characters: new Map(), runs: new Map() };
            fonts.set(state.id, font);
          }
          let text = "";
          const advances: number[] = [];
          let trailing = 0;
          for (const glyph of args[0] as (Glyph | number | null)[]) {
            if (typeof glyph === "number") {
              if (advances.length) {
                advances[advances.length - 1] -= glyph;
                trailing -= glyph;
              }
            } else if (glyph?.unicode) {
              const value = canonical(glyph.unicode);
              trailing = (state.character + (glyph.isSpace ? state.word : 0)) * 1000 / Math.abs(state.size);
              const advance = glyph.width + trailing;
              text += value;
              font.characters.set(value, glyph.width);
              for (let offset = 0; offset < value.length; offset++) advances.push(advance / value.length);
            }
          }
          // The text item's width ends at the last glyph, before trailing tracking or a TJ adjustment.
          if (text && !font.runs.has(text)) font.runs.set(text, { advances, end: trailing });
          break;
        }
      }
    }
    return { items: content.items.filter((item): item is TextItem => "str" in item), fonts };
  });
  reader.set(page, load);
  void load.catch(() => reader.delete(page));
  return load;
}

export function toTextAxes(point: Point, radians: number): Point {
  const cosine = Math.cos(radians), sine = Math.sin(radians);
  return [point[0] * cosine + point[1] * sine, point[1] * cosine - point[0] * sine];
}

export function fromTextAxes(point: Point, angle: number) {
  return toTextAxes(point, -angle);
}

export function layoutPdfCaret(
  geometry: TextGeometry, viewport: PageViewport, box: Box, degrees: number,
  text: string, original: string, room?: number,
): CaretLayout | null {
  const angle = degrees * Math.PI / 180;
  const scale = Math.hypot(viewport.transform[0], viewport.transform[1]);
  const corners: Point[] = [[box.left, box.top], [box.left + box.width, box.top],
    [box.left, box.top + box.height], [box.left + box.width, box.top + box.height]];
  const frame = corners.map(point => toTextAxes(point, angle));
  const left = Math.min(...frame.map(point => point[0]));
  const top = Math.min(...frame.map(point => point[1]));
  const bottom = Math.max(...frame.map(point => point[1]));
  const originalRows = original.split("\n").length, newRows = text.split("\n").length;
  const lineHeight = Math.max(1, (bottom - top) / originalRows);
  const right = room === undefined ? Infinity : left + room * scale;

  const rows: { baseline: number; items: { item: TextItem; x: number; height: number }[] }[] = [];
  for (const item of geometry.items) {
    if (!item.str || !item.width) continue;
    const [, , , , px, py] = item.transform;
    const [x, baseline] = toTextAxes(viewport.convertToViewportPoint(px, py) as Point, angle);
    const height = Math.max(1, item.height * scale);
    if (x < left - lineHeight * .45 || x > right + 1 ||
        baseline < top + lineHeight * .25 || baseline > bottom + lineHeight * (.55 + Math.max(0, newRows - originalRows))) continue;
    let row = rows.find(value => Math.abs(value.baseline - baseline) < lineHeight * .25);
    if (!row) rows.push(row = { baseline, items: [] });
    row.items.push({ item, x, height });
  }
  rows.sort((a, b) => a.baseline - b.baseline);
  const stops: Stop[] = [];
  // PDF.js can drop trailing spaces from a text item even when the draft still contains them.
  const addTrailingStops = (last: Stop, space: number, rtl = false) => {
    for (const part of segmenter.segment(text.slice(last.index))) {
      const index = last.index + part.segment.length;
      if (part.segment.includes("\n")) {
        last = { ...last, index, row: last.row + 1, x: left, baseline: last.baseline + lineHeight };
      } else {
        const x = rtl ? last.x - Math.min(space, Math.max(0, last.x - left))
          : last.x + Math.min(space, Math.max(0, right - last.x));
        last = { ...last, index, x };
      }
      stops.push(last);
    }
  };
  let cursor = 0;
  for (const [row, data] of rows.entries()) {
    const isRtl = data.items[0]?.item.dir === "rtl";
    data.items.sort((a, b) => isRtl ? b.x - a.x : a.x - b.x);
    for (const { item, x, height } of data.items) {
      const raw = item.str.trim();
      if (!raw) continue;
      let begin = cursor;
      while (/\s/u.test(text[begin] ?? "")) begin++;
      const expected = collapseSpaces(raw);
      let end = begin + raw.length;
      if (!text.startsWith(raw, begin)) {
        end = begin;
        while (end < text.length && collapseSpaces(text.slice(begin, end)).length < expected.length) end++;
        if (collapseSpaces(text.slice(begin, end)) !== expected) continue;
      }
      // A space run in the editor can correspond to one measured gap in the PDF.
      const inputSpaces = [...canonical(text.slice(begin, end)).matchAll(/ +/g)];
      const pdfSpaces = [...canonical(raw).matchAll(/ +/g)];
      const font = geometry.fonts.get(item.fontName);
      const rtl = item.dir === "rtl";
      const exact = rtl ? undefined : font?.runs.get(canonical(item.str));
      const shape = exact?.advances ?? Array.from({ length: item.str.length }, (_, i) =>
        font?.characters.get(canonical(item.str[i])) ?? height / scale * 60);
      const cumulative = [0];
      for (const advance of shape) cumulative.push(cumulative[cumulative.length - 1] + advance);
      const total = cumulative[cumulative.length - 1] - (exact?.end ?? 0);
      const leading = canonical(item.str.slice(0, item.str.indexOf(raw))).length;
      const width = item.width * scale;
      const addStop = (index: number, n: number, atItemEnd = false) => {
        const column = Math.min(n, shape.length);
        const low = Math.floor(column), high = Math.ceil(column);
        const distance = cumulative[low] + (cumulative[high] - cumulative[low]) * (column - low);
        const advance = atItemEnd ? width : total > 0
          ? Math.min(total, distance) / total * width : 0;
        stops.push({ index, row, x: x + (rtl ? width - advance : advance), baseline: data.baseline, height });
      };
      const previous = stops.at(-1);
      const firstInRun = stops.length;
      let position = 0, shift = 0, gap = 0;
      for (const part of segmenter.segment(text.slice(begin, end))) {
        while (gap < inputSpaces.length && position >= inputSpaces[gap].index + inputSpaces[gap][0].length) {
          shift += pdfSpaces[gap][0].length - inputSpaces[gap][0].length;
          gap++;
        }
        const run = inputSpaces[gap];
        const column = run && position > run.index
          ? run.index + (position - run.index) * pdfSpaces[gap][0].length / run[0].length
          : position;
        addStop(begin + part.index, leading + column + shift);
        position += canonical(part.segment).length;
      }
      addStop(end, leading + canonical(raw).length, item.str.endsWith(raw));
      if (previous?.row === row && begin > cursor + 1) {
        const first = stops[firstInRun];
        const between: Stop[] = [];
        for (let index = cursor + 1; index < begin; index++) {
          between.push({ ...first, index, x: previous.x + (first.x - previous.x) * (index - cursor) / (begin - cursor) });
        }
        stops.splice(firstInRun, 0, ...between);
      }
      cursor = end;
      if (!text.slice(cursor).trim()) {
        const space = total > 0 ? (font?.characters.get(" ") ?? 250) * width / total : height * .25;
        addTrailingStops(stops[stops.length - 1], space, rtl);
        return { stops, angle };
      }
    }
  }
  if (!text.trim()) {
    const first = { index: 0, row: 0, x: left, baseline: bottom, height: lineHeight };
    stops.push(first);
    addTrailingStops(first, lineHeight * .25);
    return { angle, stops };
  }
  return null;
}

export function stopNearPoint(layout: CaretLayout, point: Point) {
  const [x, y] = toTextAxes(point, layout.angle);
  const row = layout.stops.reduce((best, stop) =>
    Math.abs(stop.baseline - stop.height * .35 - y) < Math.abs(best.baseline - best.height * .35 - y) ? stop : best);
  const line = layout.stops.filter(stop => stop.row === row.row);
  const first = line[0], last = line[line.length - 1];
  if (last.x >= first.x ? x >= last.x : x <= last.x) return last.index;
  return line.reduce((best, stop) =>
    Math.abs(stop.x - x) < Math.abs(best.x - x) ? stop : best).index;
}

export function translateTextOffset(offset: number, from: string, to: string) {
  let prefix = 0, suffix = 0;
  while (prefix < Math.min(from.length, to.length) && from[prefix] === to[prefix]) prefix++;
  if (offset <= prefix) return offset;
  while (suffix < Math.min(from.length, to.length) - prefix && from.at(-1 - suffix) === to.at(-1 - suffix)) suffix++;
  if (offset >= from.length - suffix) return to.length - (from.length - offset);
  return Math.min(to.length - suffix, offset);
}
