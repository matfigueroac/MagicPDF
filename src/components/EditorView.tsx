import { useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import type { ChangeEvent, CSSProperties, PointerEvent, ReactNode } from "react";
import { createPortal } from "react-dom";
import { getDocument } from "pdfjs-dist";
import type { RenderTask } from "pdfjs-dist";
import type { EventBus, PDFPageView, PDFViewer } from "pdfjs-dist/web/pdf_viewer.mjs";
import { Image, MousePointer, PlusCircle } from "lucide-react";
import { addText, editImage, editText, getPageImages, getParagraphs, previewTextEdit } from "../api/client";
import type { ImageInfo, ParagraphInfo, PdfDocument } from "../types";
import { InlineTextActions } from "./InlineTextActions";
import { ToolbarPortal } from "./ToolbarPortal";
import { fromTextAxes, layoutPdfCaret, readTextGeometry, stopNearPoint, toTextAxes, translateTextOffset, withoutTrailingSpaces } from "./pdfTextCaret";
import type { CaretLayout, Point } from "./pdfTextCaret";

type Rect = ParagraphInfo["rect"];
type Tool = "text" | "image" | "add";
type TextStyle = NonNullable<Parameters<typeof editText>[4]>;
type TextAppearance = { angle: number; extraWidth: number };
type TextDraft = {
  page: number;
  text: string;
  style: TextStyle;
  fontFiles?: { name: string; base64: string }[];
} & (
  | { paragraph: ParagraphInfo; appearance: TextAppearance; click?: [number, number]; lineWidth?: number }
  | { at: [number, number]; width: number }
);
type ParagraphDraft = Extract<TextDraft, { paragraph: ParagraphInfo }>;
type TextGeometry = Awaited<ReturnType<typeof readTextGeometry>>;
type DisplayedText = {
  text: string;
  geometry: TextGeometry | null;
  canvas: HTMLCanvasElement;
  viewport: PDFPageView["viewport"];
};
type PreviewIssue = { draft: ParagraphDraft; message: string };
type ImageDraft = { page: number; image: ImageInfo; rect: Rect };
type FlushDetails = { filenames: string[]; waitUntil: (p: Promise<void>) => void };

function sourceFace(font: string) {
  return font.replace(/^[A-Z]{6}\+/, "").replace(/[-,](?:bold(?:italic|oblique)?|italic|oblique|regular|roman)$/i, "");
}

function initialText(paragraph: ParagraphInfo) {
  return paragraph.editor_text ?? paragraph.text;
}

function pagePoint(view: PDFPageView, x: number, y: number, inverse = false) {
  // PDFCraft reports points relative to the cropped page's intrinsic rotation.
  // PDF.js also applies reader rotation, zoom and the PDF's UserUnit.
  const source = view.pdfPage.getViewport({ scale: 1 / view.pdfPage.userUnit });
  const from = inverse ? view.viewport : source;
  const to = inverse ? source : view.viewport;
  const [pdfX, pdfY] = from.convertToPdfPoint(x, y);
  return to.convertToViewportPoint(pdfX, pdfY) as [number, number];
}

function boxOnPage(view: PDFPageView, rect: Rect) {
  const a = pagePoint(view, rect[0], rect[1]);
  const b = pagePoint(view, rect[2], rect[3]);
  return {
    left: Math.min(a[0], b[0]),
    top: Math.min(a[1], b[1]),
    width: Math.abs(b[0] - a[0]),
    height: Math.abs(b[1] - a[1]),
  };
}

function lineRoom(view: PDFPageView, paragraph: ParagraphInfo, neighbors: ParagraphInfo[], rotation: number) {
  const angle = (rotation % 360 + 360) % 360;
  const vertical = angle % 180 !== 0;
  const reverse = angle >= 180;
  const bounds = (rect: Rect) => {
    const box = boxOnPage(view, rect);
    const [start, length, crossStart, crossLength] = vertical
      ? [box.top, box.height, box.left, box.width]
      : [box.left, box.width, box.top, box.height];
    return { start: reverse ? -start - length : start, length, crossStart, crossLength };
  };
  const source = bounds(paragraph.rect);
  const unit = view.viewport.scale * view.pdfPage.userUnit;
  let end = reverse ? 0 : vertical ? view.viewport.height : view.viewport.width;
  for (const neighbor of neighbors) {
    if (neighbor === paragraph) continue;
    const next = bounds(neighbor.rect);
    if (next.start < source.start + source.length) continue;
    const overlap = Math.min(source.crossStart + source.crossLength, next.crossStart + next.crossLength) -
      Math.max(source.crossStart, next.crossStart);
    if (overlap >= Math.min(source.crossLength, next.crossLength) / 2) end = Math.min(end, next.start);
  }
  return Math.max(source.length / unit, (end - source.start) / unit - 2);
}

function textAppearance(view: PDFPageView, paragraph: ParagraphInfo): TextAppearance {
  const box = boxOnPage(view, paragraph.rect);
  const page = view.div.getBoundingClientRect();
  const firstLine = initialText(paragraph).trim().split("\n")[0];
  let angle = view.viewport.rotation;
  let extraWidth = 0;
  for (const span of view.div.querySelectorAll(".textLayer span[role=presentation]")) {
    const text = span.textContent?.trim();
    if (!text || !firstLine.startsWith(text)) continue;
    const r = span.getBoundingClientRect();
    if (r.right < page.left + box.left || r.left > page.left + box.left + box.width ||
        r.bottom < page.top + box.top || r.top > page.top + box.top + box.height) continue;
    const matrix = new DOMMatrixReadOnly(getComputedStyle(span).transform);
    const parentRotation = Number(span.closest<HTMLElement>(".textLayer")?.dataset.mainRotation ?? view.viewport.rotation);
    angle = parentRotation + Math.round(Math.atan2(matrix.b, matrix.a) / (Math.PI / 2)) * 90;
    const vertical = angle % 180 !== 0;
    extraWidth = Math.max(0, vertical ? r.height - box.height : r.width - box.width);
    break;
  }
  const unit = view.viewport.scale * view.pdfPage.userUnit;
  return { angle: angle - view.viewport.rotation, extraWidth: extraWidth / unit };
}

function draftStyle(view: PDFPageView, draft: TextDraft): CSSProperties {
  const unit = view.viewport.scale * view.pdfPage.userUnit;
  const paragraph = "paragraph" in draft ? draft.paragraph : undefined;
  const size = (draft.style.size ?? paragraph?.size ?? 14) * unit;
  const font = draft.style.font || paragraph?.font || "helvetica";
  const family = /times|serif/i.test(font) && !/sans/i.test(font)
    ? '"Times New Roman", serif'
    : /courier|mono/i.test(font) ? '"Courier New", monospace' : "Arial, sans-serif";
  const face = paragraph?.font && !draft.style.font ? sourceFace(paragraph.font) : "";
  const style: CSSProperties = {
    fontFamily: face ? `${JSON.stringify(face)}, ${family}` : family,
    fontSize: size,
    fontWeight: (draft.style.bold ?? /bold|black|heavy/i.test(font)) ? 700 : 400,
    fontStyle: (draft.style.italic ?? /italic|oblique/i.test(font)) ? "italic" : "normal",
    color: draft.style.color || paragraph?.color || "#222226",
    lineHeight: `${size * 1.15}px`,
  };
  if ("at" in draft) {
    const [left, top] = pagePoint(view, ...draft.at);
    return {
      ...style, left, top, minWidth: size, maxWidth: draft.width * unit,
      height: draft.text.split("\n").length * size * 1.15,
      transform: `rotate(${view.viewport.rotation - view.pdfPage.rotate}deg)`,
    };
  }
  const box = boxOnPage(view, draft.paragraph.rect);
  const angle = ((draft.appearance.angle + view.viewport.rotation) % 360 + 360) % 360;
  const vertical = angle % 180 !== 0;
  const width = vertical ? box.height : box.width;
  const height = vertical ? box.width : box.height;
  const lines = initialText(draft.paragraph).split("\n").length;
  const lineHeight = Math.max(size * 1.15, height / lines);
  const left = box.left + (angle === 90 || angle === 180 ? box.width : 0);
  const top = box.top + (angle === 180 || angle === 270 ? box.height : 0);
  const available = angle === 90 ? view.viewport.height - top : angle === 180 ? left :
    angle === 270 ? top : view.viewport.width - left;
  const minWidth = Math.max(width + draft.appearance.extraWidth * unit + 2, size);
  return {
    ...style,
    color: "transparent",
    caretColor: style.color,
    left,
    top,
    minWidth,
    maxWidth: Math.max(minWidth, draft.lineWidth === undefined ? available : draft.lineWidth * unit),
    height: lineHeight * (draft.lineWidth === undefined ? Math.max(lines, draft.text.split("\n").length) : 1),
    lineHeight: `${lineHeight}px`,
    transform: `rotate(${angle}deg)`,
  };
}

function focusDraft(input: HTMLTextAreaElement, view: PDFPageView, draft: TextDraft) {
  input.focus({ preventScroll: true });
  if (!("paragraph" in draft) || !draft.click) {
    input.select();
    return;
  }
  const [x, y] = draft.click;
  const angle = ((draft.appearance.angle + view.viewport.rotation) % 360 + 360) % 360;
  const [along, down] = angle === 90 ? [y, 1 - x] : angle === 180 ? [1 - x, 1 - y] :
    angle === 270 ? [1 - y, x] : [x, y];
  const lines = draft.text.split("\n");
  const row = Math.max(0, Math.min(Math.floor(down * lines.length), lines.length - 1));
  const line = lines[row];
  const offset = lines.slice(0, row).reduce((sum, value) => sum + value.length + 1, 0);
  const ctx = document.createElement("canvas").getContext("2d");
  let column = Math.round(along * line.length);
  if (ctx) {
    const css = getComputedStyle(input);
    ctx.font = `${css.fontStyle} ${css.fontWeight} ${css.fontSize} ${css.fontFamily}`;
    const box = boxOnPage(view, draft.paragraph.rect);
    const originalWidth = angle % 180 === 0 ? box.width : box.height;
    const position = along * originalWidth;
    column = 0;
    let previous = 0;
    for (const char of line) {
      const next = ctx.measureText(line.slice(0, column + char.length)).width;
      if (position < (previous + next) / 2) break;
      column += char.length;
      previous = next;
    }
  }
  input.setSelectionRange(offset + column, offset + column);
}

function useTextPreview(view: PDFPageView, filename: string, draft: ParagraphDraft | null,
  onIssue: (issue: PreviewIssue) => void,
) {
  const [prepared, setPrepared] = useState<{ bytes: Blob; draft: ParagraphDraft } | null>(null);
  const [shown, setShown] = useState<DisplayedText | null>(null);
  const viewport = view.viewport;
  const changed = draft && (withoutTrailingSpaces(draft.text) !== withoutTrailingSpaces(initialText(draft.paragraph)) ||
    Object.keys(draft.style).length > 0);
  const wrapper = view.div.querySelector<HTMLDivElement>(".canvasWrapper");
  const base = wrapper?.querySelector<HTMLCanvasElement>("canvas:not(.pdf-inline-preview)");
  const visible = changed && shown?.viewport === viewport ? shown : null;

  useEffect(() => {
    if (!changed || !draft) {
      setPrepared(null);
      return;
    }
    const request = new AbortController();
    const update = async () => {
      const result = await previewTextEdit(filename, draft.page, draft.paragraph.paragraph, draft.text,
        { ...draft.style, lineWidth: draft.lineWidth, sourceFont: draft.style.font ? undefined : draft.fontFiles?.map(file => file.base64) },
        draft.paragraph.text, request.signal);
      if (request.signal.aborted) return;
      if (result) setPrepared({ bytes: result, draft });
      else timer = window.setTimeout(refresh, 180);
    };
    const refresh = () => { void update().catch(error => {
      if (!request.signal.aborted) onIssue({ draft, message: error.message || "No se pudo mostrar la vista previa." });
    }); };
    let timer = window.setTimeout(refresh, 65);
    return () => {
      window.clearTimeout(timer);
      request.abort();
    };
  }, [filename, draft, changed, onIssue]);

  useLayoutEffect(() => {
    if (!visible || !wrapper) return;
    wrapper.append(visible.canvas);
    return () => visible.canvas.remove();
  }, [visible, wrapper]);

  useLayoutEffect(() => {
    if (!changed) setShown(null);
  }, [changed]);

  useEffect(() => {
    if (!changed || !prepared || !wrapper || !base?.width || !base.height) return;
    let active = true;
    let loading: ReturnType<typeof getDocument> | undefined;
    let rendering: RenderTask | undefined;
    const disposeDocument = () => {
      const task = loading;
      loading = undefined;
      return task?.destroy().catch(() => {});
    };
    const draw = async () => {
      const data = await prepared.bytes.arrayBuffer();
      if (!active) return;
      loading = getDocument({ data, isEvalSupported: false });
      const pdf = await loading.promise;
      const page = await pdf.getPage(1);
      if (!active) return;
      const canvas = document.createElement("canvas");
      canvas.className = "pdf-inline-preview";
      canvas.setAttribute("aria-hidden", "true");
      canvas.width = base.width;
      canvas.height = base.height;
      const canvasContext = canvas.getContext("2d", { alpha: false });
      if (!canvasContext) return;
      const draftViewport = page.getViewport({ scale: viewport.scale, rotation: viewport.rotation });
      const sx = view.outputScale?.sx ?? 1, sy = view.outputScale?.sy ?? 1;
      rendering = page.render({ canvasContext, viewport: draftViewport, annotationMode: 1,
        transform: [sx, 0, 0, sy, 0, 0] });
      const [, geometry] = await Promise.all([rendering.promise, readTextGeometry(page).catch(() => null)]);
      if (!active) return;
      setShown({ canvas, geometry, text: prepared.draft.text, viewport });
    };
    void draw().catch(() => {
      if (active) onIssue({ draft: prepared.draft, message: "No se pudo mostrar la vista previa." });
    }).finally(disposeDocument);
    return () => {
      active = false;
      rendering?.cancel();
      void disposeDocument();
    };
  }, [changed, prepared, wrapper, base, viewport, view, onIssue]);

  return visible;
}

function nearestStop(layout: CaretLayout, index: number) {
  return layout.stops.reduce((best, stop) =>
    Math.abs(stop.index - index) <= Math.abs(best.index - index) ? stop : best);
}

function CaretMarks({ layout, selection, frame }: {
  layout: CaretLayout; selection: [number, number]; frame: { top: number; bottom: number };
}) {
  const start = nearestStop(layout, selection[0]), end = nearestStop(layout, selection[1]);
  const visual = (x: number, baseline: number, height: number) => {
    const start = Math.max(frame.top + 2, baseline - height * .86);
    const end = Math.min(frame.bottom - 2, baseline + height * .2);
    const [left, top] = fromTextAxes([x, start], layout.angle);
    return { left, top, height: Math.max(1, end - start), transform: `rotate(${layout.angle}rad)` };
  };
  if (selection[0] === selection[1]) {
    return <span aria-hidden="true" className="pdf-edit-caret" style={visual(start.x, start.baseline, start.height)} />;
  }
  const highlights = new Map<number, { x1: number; x2: number; stop: typeof start }>();
  for (const stop of layout.stops) {
    if (stop.index < start.index || stop.index > end.index) continue;
    const range = highlights.get(stop.row);
    if (range) {
      range.x1 = Math.min(range.x1, stop.x);
      range.x2 = Math.max(range.x2, stop.x);
    } else highlights.set(stop.row, { x1: stop.x, x2: stop.x, stop });
  }
  return [...highlights].map(([row, { x1, x2, stop }]) => <span key={row} aria-hidden="true"
    className="pdf-edit-selection" style={{ ...visual(x1, stop.baseline, stop.height), width: x2 - x1 }} />);
}

type PageProps = {
  view: PDFPageView;
  bus: EventBus;
  scroller: HTMLElement;
  filename: string;
  tool: Tool;
  panning: boolean;
  blocked: boolean;
  saving: boolean;
  draft: TextDraft | null;
  textFormat: ReactNode;
  textError: string;
  selectedImage: ImageDraft | null;
  onText: (draft: TextDraft) => void;
  onPreviewIssue: (issue: PreviewIssue) => void;
  onImage: (draft: ImageDraft) => void;
  onCommit: () => void;
  onCancel: () => void;
  onNotice: (message: string) => void;
};

function EditablePage(p: PageProps) {
  const [host] = useState(() => document.createElement("div"));
  const [paragraphs, setParagraphs] = useState<ParagraphInfo[]>([]);
  const [images, setImages] = useState<ImageInfo[]>([]);
  const [sourceGeometry, setSourceGeometry] = useState<TextGeometry | null>(null);
  const [manualWidth, setManualWidth] = useState(0);
  const [focused, setFocused] = useState(false);
  const [selection, setSelection] = useState<[number, number]>([0, 0]);
  const [, refresh] = useState(0);
  const input = useRef<HTMLTextAreaElement>(null);
  const initialClick = useRef(true);
  const drag = useRef<{ pointer: number; anchor: number } | null>(null);
  const resize = useRef<{ pointer: number; start: number; width: number } | null>(null);
  const { view, bus } = p;

  useLayoutEffect(() => {
    const attach = () => {
      if (host.parentNode !== view.div) view.div.append(host);
      refresh(n => n + 1);
    };
    const events = ["pagerendered", "scalechanging", "rotationchanging"];
    events.forEach(event => bus.on(event, attach));
    attach();
    return () => {
      events.forEach(event => bus.off(event, attach));
      host.remove();
    };
  }, [view, bus, host]);

  useEffect(() => {
    if (p.tool === "add") return;
    let active = true;
    if (p.tool === "text") {
      void getParagraphs(p.filename, view.id)
        .then(rows => { if (active) setParagraphs(rows); })
        .catch(e => { if (active) p.onNotice(e.message); });
    } else {
      void getPageImages(p.filename, view.id)
        .then(rows => { if (active) setImages(rows); })
        .catch(e => { if (active) p.onNotice(e.message); });
    }
    return () => { active = false; };
  }, [p.filename, p.tool, p.onNotice, view.id]);

  useEffect(() => {
    if (p.tool !== "text") return;
    let active = true;
    void readTextGeometry(view.pdfPage).then(data => { if (active) setSourceGeometry(data); }).catch(() => {});
    return () => { active = false; };
  }, [view.pdfPage, p.tool]);

  const editing = p.draft !== null;
  const original = p.draft && "paragraph" in p.draft ? p.draft : null;
  const preview = useTextPreview(view, p.filename, original, p.onPreviewIssue);
  const geometry = preview ? preview.geometry : sourceGeometry;
  const paragraph = original?.paragraph, viewport = view.viewport;
  const source = paragraph ? initialText(paragraph) : "";
  const displayedText = preview?.text ?? source;
  const currentSpacing = !!original && withoutTrailingSpaces(displayedText) === withoutTrailingSpaces(original.text);
  const caretText = currentSpacing ? original.text : displayedText;
  const originalBox = useMemo(() => paragraph && boxOnPage(view, paragraph.rect), [paragraph, view, viewport]);
  const angle = (original?.appearance.angle ?? 0) + viewport.rotation, room = original?.lineWidth;
  const layout = useMemo(() => geometry && originalBox
    ? layoutPdfCaret(geometry, viewport, originalBox, angle, caretText, source, room) : null,
  [geometry, originalBox, viewport, angle, caretText, source, room]);
  const readSelection = (field: HTMLTextAreaElement) => {
    const next: [number, number] = [field.selectionStart, field.selectionEnd];
    setSelection(previous => previous[0] === next[0] && previous[1] === next[1] ? previous : next);
  };
  const selectRange = (field: HTMLTextAreaElement, anchor: number, offset: number) => {
    field.setSelectionRange(Math.min(anchor, offset), Math.max(anchor, offset), anchor > offset ? "backward" : "forward");
    readSelection(field);
  };
  const positionAt = (point: Point) => {
    if (!original || !layout) return 0;
    const index = stopNearPoint(layout, point);
    return index === caretText.length ? original.text.length
      : translateTextOffset(index, caretText, original.text);
  };
  const pointOnPage = (event: { clientX: number; clientY: number }): Point => {
    const bounds = view.div.getBoundingClientRect();
    return [event.clientX - bounds.left - view.div.clientLeft, event.clientY - bounds.top - view.div.clientTop];
  };
  useLayoutEffect(() => {
    initialClick.current = true;
    drag.current = null;
    resize.current = null;
    setManualWidth(0);
    if (p.draft && input.current) {
      focusDraft(input.current, view, p.draft);
      readSelection(input.current);
    }
  }, [editing]);
  useLayoutEffect(() => {
    if (!initialClick.current || !original?.click || !originalBox || !layout || !input.current) return;
    initialClick.current = false;
    const [x, y] = original.click;
    const offset = positionAt([originalBox.left + x * originalBox.width, originalBox.top + y * originalBox.height]);
    selectRange(input.current, offset, offset);
  });
  const inlineStyle = p.draft ? draftStyle(view, p.draft) : undefined;
  const radians = angle * Math.PI / 180;
  const unit = viewport.scale * view.pdfPage.userUnit;
  const pendingPreview = !!original && !currentSpacing;
  let guideTop: number | undefined;
  let caretFrame: { top: number; bottom: number } | undefined;
  if (inlineStyle && original) {
    const [x, y] = toTextAxes([Number(inlineStyle.left), Number(inlineStyle.top)], radians);
    const size = Number(inlineStyle.fontSize);
    const tail = Math.max(16, Math.min(28, size * .65));
    const height = Number(inlineStyle.height);
    let right = Number(inlineStyle.minWidth);
    let baseline = y + parseFloat(String(inlineStyle.lineHeight)) / 2 + size * .31;
    if (layout) {
      const index = translateTextOffset(selection[1], original.text, caretText);
      const active = nearestStop(layout, index);
      right = layout.stops.reduce((edge, stop) => Math.max(edge, stop.x - x), right);
      baseline = active.baseline;
    }
    inlineStyle.minWidth = Math.min(Number(inlineStyle.maxWidth), Math.max(right + tail, manualWidth * unit));
    if (layout || pendingPreview) inlineStyle.caretColor = "transparent";
    guideTop = Math.max(2, Math.min(height - 2, baseline - y + 1));
    caretFrame = { top: y, bottom: y + height };
  }
  const resizeWidth = (width: number) => {
    if (!inlineStyle) return;
    setManualWidth(Math.max(0, Math.min(Number(inlineStyle.maxWidth), width)) / unit);
  };
  const singleLine = original?.lineWidth !== undefined;
  const pointerDown = (event: PointerEvent<HTMLTextAreaElement>) => {
    if (!layout || event.button !== 0) return;
    event.preventDefault();
    initialClick.current = false;
    const field = event.currentTarget;
    field.focus({ preventScroll: true });
    const offset = positionAt(pointOnPage(event));
    const anchor = !event.shiftKey ? offset : field.selectionDirection === "backward" ? field.selectionEnd : field.selectionStart;
    drag.current = { pointer: event.pointerId, anchor };
    field.setPointerCapture(event.pointerId);
    selectRange(field, anchor, offset);
  };

  return createPortal(
    <div className="pdf-content-edit-layer">
      {!p.panning && !p.blocked && p.tool === "text" && paragraphs.map(paragraph => (
        <button
          key={paragraph.paragraph}
          className="pdf-content-target"
          style={boxOnPage(view, paragraph.rect)}
          aria-label={`Editar texto: ${paragraph.text}`}
          onClick={event => {
            const rect = event.currentTarget.getBoundingClientRect();
            const click: [number, number] | undefined = event.detail ? [
              (event.clientX - rect.left) / rect.width, (event.clientY - rect.top) / rect.height,
            ] : undefined;
            const appearance = textAppearance(view, paragraph);
            const value = initialText(paragraph);
            const lineWidth = (paragraph.rows?.length ?? 1) === 1 && !value.includes("\n")
              ? lineRoom(view, paragraph, paragraphs, appearance.angle + view.viewport.rotation) : undefined;
            p.onText({ page: view.id, paragraph, appearance, text: value, style: {}, click, lineWidth });
          }}
        />
      ))}
      {!p.panning && !p.blocked && p.tool === "image" && images.map(image => (
        <button
          key={image.image}
          className="pdf-content-target pdf-image-target"
          style={boxOnPage(view, image.box)}
          aria-label={`Editar imagen ${image.image}`}
          onClick={() => p.onImage({ page: view.id, image, rect: image.box })}
        />
      ))}
      {!p.panning && !p.blocked && p.tool === "add" && (
        <button
          className="pdf-text-placement"
          aria-label={`Colocar texto en la página ${view.id}`}
          onClick={e => {
            const r = e.currentTarget.getBoundingClientRect();
            const x = e.detail ? (e.clientX - r.left) * view.viewport.width / r.width : view.viewport.width / 2;
            const y = e.detail ? (e.clientY - r.top) * view.viewport.height / r.height : view.viewport.height / 2;
            const at = pagePoint(view, x, y, true);
            const source = view.pdfPage.getViewport({ scale: 1 / view.pdfPage.userUnit });
            p.onText({ page: view.id, at, width: Math.max(20, Math.min(300, source.width - at[0])), text: "", style: {} });
          }}
        />
      )}
      {p.selectedImage && (
        <div className="pdf-content-target pdf-image-target" data-selected
          style={boxOnPage(view, p.selectedImage.rect)} />
      )}
      {p.draft && inlineStyle && (
        <div className="pdf-edit-field" style={{ left: inlineStyle.left, top: inlineStyle.top, transform: inlineStyle.transform }}>
          <textarea
            ref={input}
            aria-label="Editar texto del PDF"
            className="pdf-content-input"
            spellCheck={false}
            wrap="off"
            readOnly={p.saving}
            style={{ ...inlineStyle, left: undefined, top: undefined, transform: undefined }}
            data-pdf-caret={layout ? "" : undefined}
            value={p.draft.text}
            onFocus={e => { setFocused(true); readSelection(e.currentTarget); }}
            onBlur={() => setFocused(false)}
            onSelect={e => readSelection(e.currentTarget)}
            onKeyUp={e => readSelection(e.currentTarget)}
            onPointerDown={pointerDown}
            onPointerMove={e => {
              if (drag.current?.pointer !== e.pointerId || !layout) return;
              selectRange(e.currentTarget, drag.current.anchor, positionAt(pointOnPage(e)));
            }}
            onLostPointerCapture={() => { drag.current = null; }}
            onDoubleClick={e => {
              if (!original || !layout) return;
              const index = positionAt(pointOnPage(e));
              const segments = new Intl.Segmenter(undefined, { granularity: "word" }).segment(original.text);
              const word = segments.containing(Math.min(index, original.text.length - 1));
              if (word) selectRange(e.currentTarget, word.index, word.index + word.segment.length);
            }}
            onChange={e => {
              initialClick.current = false;
              readSelection(e.currentTarget);
              p.onText({ ...p.draft!, text: singleLine ? e.target.value.replace(/\r?\n/g, " ") : e.target.value });
            }}
            onKeyDown={e => {
              initialClick.current = false;
              if (e.key === "Escape") {
                e.stopPropagation();
                p.onCancel();
              } else if (!e.nativeEvent.isComposing && singleLine && !e.ctrlKey && !e.metaKey && !e.altKey &&
                         (e.key === "Home" || e.key === "End")) {
                e.preventDefault();
                const field = e.currentTarget;
                const offset = e.key === "End" ? field.value.length : 0;
                const anchor = field.selectionDirection === "backward" ? field.selectionEnd : field.selectionStart;
                selectRange(field, e.shiftKey ? anchor : offset, offset);
              } else if (!e.nativeEvent.isComposing && e.key === "Enter" && (singleLine || e.ctrlKey || e.metaKey)) {
                e.preventDefault();
                p.onCommit();
              }
            }}
          />
          {guideTop !== undefined && <span aria-hidden="true" className="pdf-edit-baseline" style={{ top: guideTop }} />}
          {original && <button
            className="pdf-edit-resize"
            type="button"
            aria-label="Ajustar ancho del recuadro"
            title="Arrastra para ajustar el ancho"
            disabled={p.saving}
            style={{ cursor: angle % 180 === 0 ? "ew-resize" : "ns-resize" }}
            onPointerDown={event => {
              if (event.button !== 0 || !input.current) return;
              event.preventDefault();
              const [start] = toTextAxes(pointOnPage(event), radians);
              resize.current = { pointer: event.pointerId, start, width: input.current.offsetWidth };
              event.currentTarget.setPointerCapture(event.pointerId);
            }}
            onPointerMove={event => {
              if (resize.current?.pointer !== event.pointerId) return;
              const [end] = toTextAxes(pointOnPage(event), radians);
              resizeWidth(resize.current.width + end - resize.current.start);
            }}
            onLostPointerCapture={() => { resize.current = null; }}
            onKeyDown={event => {
              if (!input.current || !["ArrowLeft", "ArrowRight"].includes(event.key)) return;
              event.preventDefault();
              resizeWidth(input.current.offsetWidth + (event.key === "ArrowRight" ? 16 : -16));
            }}
          />}
        </div>
      )}
      {caretFrame && layout && focused && !pendingPreview && <CaretMarks layout={layout} selection={selection} frame={caretFrame} />}
      {p.draft && inlineStyle && <InlineTextActions anchor={input} scroller={p.scroller} bus={bus}
        error={p.textError} saving={p.saving} onApply={p.onCommit} onCancel={p.onCancel}>
        {p.textFormat}
      </InlineTextActions>}
    </div>,
    host,
  );
}

type Props = {
  document: PdfDocument;
  viewer: PDFViewer;
  bus: EventBus;
  currentPage: number;
  panning: boolean;
  onSelectTool: () => void;
  onDocumentUpdated: () => void;
  onNotice: (message: string) => void;
};

export function EditorView({ document: doc, viewer, bus, currentPage, panning, onSelectTool, onDocumentUpdated, onNotice }: Props) {
  const [tool, setTool] = useState<Tool>("text");
  const [visiblePages, setVisiblePages] = useState<number[]>([]);
  const [draft, setDraft] = useState<TextDraft | null>(null);
  const [image, setImage] = useState<ImageDraft | null>(null);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState("");
  const [previewIssue, setPreviewIssue] = useState<PreviewIssue | null>(null);
  const textError = error || (previewIssue && previewIssue.draft === draft ? previewIssue.message : "");
  const pending = useRef<Promise<void> | null>(null);

  useEffect(() => {
    const update = () => {
      const { ids } = viewer._getVisiblePages() as { ids: Set<number> };
      const next = [...ids].filter(page => viewer.getPageView(page - 1)?.pdfPage);
      setVisiblePages(previous => next.length === previous.length &&
        next.every((page, index) => page === previous[index]) ? previous : next);
    };
    bus.on("updateviewarea", update);
    bus.on("pagerendered", update);
    update();
    return () => {
      bus.off("updateviewarea", update);
      bus.off("pagerendered", update);
    };
  }, [viewer, bus]);

  const run = (action: () => Promise<void>) => {
    if (pending.current) return pending.current;
    setSaving(true);
    setError("");
    const operation = action().then(() => {
      setDraft(null);
      setImage(null);
      onDocumentUpdated();
      onNotice("Cambio aplicado al PDF. Ctrl+S para guardar el archivo.");
    }).catch(e => {
      setError(e.message);
      throw e;
    }).finally(() => {
      pending.current = null;
      setSaving(false);
    });
    pending.current = operation;
    return operation;
  };

  const commit = () => {
    if (pending.current) return pending.current;
    if (!draft) return;
    const original = "paragraph" in draft ? initialText(draft.paragraph) : "";
    if ((draft.text === original && !Object.keys(draft.style).length) ||
        (!draft.text.trim() && "at" in draft)) {
      setDraft(null);
      setError("");
      return;
    }
    return run(() => "paragraph" in draft
      ? editText(doc.filename, draft.page, draft.paragraph.paragraph, draft.text,
        { ...draft.style, lineWidth: draft.lineWidth, sourceFont: draft.style.font ? undefined : draft.fontFiles?.map(file => file.base64) },
        draft.paragraph.text)
      : addText(doc.filename, draft.page, draft.text, draft.at, { ...draft.style, width: draft.width }));
  };

  useEffect(() => {
    const flush = (event: Event) => {
      const { filenames, waitUntil } = (event as CustomEvent<FlushDetails>).detail;
      if (!filenames.includes(doc.filename)) return;
      const operation = commit();
      if (operation) waitUntil(operation);
    };
    window.addEventListener("magicpdf-flush-content", flush);
    return () => window.removeEventListener("magicpdf-flush-content", flush);
  });

  const apply = () => { void commit()?.catch(() => {}); };
  const cancel = () => {
    if (pending.current) return;
    setDraft(null);
    setImage(null);
    setError("");
  };
  const selectTool = (next: Tool) => {
    setTool(next);
    onSelectTool();
  };
  const updateStyle = (style: TextStyle) => {
    if (draft) {
      setError("");
      setDraft({ ...draft, style: { ...draft.style, ...style } });
    }
  };
  const loadSourceFonts = async (event: ChangeEvent<HTMLInputElement>) => {
    const files = Array.from(event.currentTarget.files ?? []);
    event.currentTarget.value = "";
    if (!files.length || !draft || !("paragraph" in draft)) return;
    if (files.some(file => file.size > 9 * 1024 * 1024) ||
        files.reduce((size, file) => size + file.size, 0) > 36 * 1024 * 1024) {
      setError("Elige fuentes de hasta 9 MB cada una y 36 MB en total.");
      return;
    }
    const paragraph = draft.paragraph;
    try {
      const fontFiles = await Promise.all(files.map(file => new Promise<{ name: string; base64: string }>((resolve, reject) => {
        const reader = new FileReader();
        reader.onerror = () => reject(reader.error);
        reader.onload = () => resolve({ name: file.name, base64: String(reader.result).split(",", 2)[1] });
        reader.readAsDataURL(file);
      })));
      setError("");
      setDraft(current => current && "paragraph" in current && current.paragraph === paragraph
        ? { ...current, fontFiles } : current);
    } catch {
      setError("No se pudieron leer las fuentes seleccionadas.");
    }
  };
  const applyImage = (action: Parameters<typeof editImage>[3]) => {
    if (!image) return;
    if (action === "delete" && !window.confirm("¿Eliminar esta imagen del PDF?")) return;
    if (action === "move" && (image.rect[2] <= image.rect[0] || image.rect[3] <= image.rect[1])) {
      setError("El ancho y el alto deben ser positivos.");
      return;
    }
    void run(() => editImage(doc.filename, image.page, image.image.image, action, {
      quarters: action === "rotate" ? 1 : undefined,
      rect: action === "move" ? image.rect : undefined,
    })).catch(() => {});
  };

  const textFormat = draft && <>
    <label>Fuente
      <select value={draft.style.font || ""} disabled={saving} onChange={e => {
        if (e.target.value) updateStyle({ font: e.target.value });
        else {
          const { font: _, ...style } = draft.style;
          setError("");
          setDraft({ ...draft, style });
        }
      }}>
        <option value="">{ "paragraph" in draft
          ? draft.paragraph.font ? `Original (${sourceFace(draft.paragraph.font)})` : "Original"
          : "Helvetica" }</option>
        <option value="helvetica">Helvetica</option>
        <option value="times">Times Roman</option>
        <option value="courier">Courier</option>
      </select>
    </label>
    {"paragraph" in draft && !draft.style.font && <label className="pdf-source-font">
      {draft.fontFiles?.map(file => file.name).join(", ") ?? "Cargar fuentes originales"}
      <input type="file" aria-label="Cargar fuente original" accept=".ttf,.otf" multiple disabled={saving} onChange={loadSourceFonts} />
    </label>}
    <label>Tamaño
      <input type="number" min={1} max={500} step="any" disabled={saving}
        value={draft.style.size ?? ("paragraph" in draft ? draft.paragraph.size || 14 : 14)}
        onChange={e => { if (e.target.valueAsNumber > 0) updateStyle({ size: e.target.valueAsNumber }); }} />
    </label>
    <label>Color
      <input type="color" disabled={saving} value={draft.style.color || "#222226"}
        onChange={e => updateStyle({ color: e.target.value })} />
    </label>
    <button type="button" disabled={saving} aria-pressed={draft.style.bold ?? ("paragraph" in draft && /bold/i.test(draft.paragraph.font || ""))}
      onClick={e => updateStyle({ bold: e.currentTarget.getAttribute("aria-pressed") !== "true" })}>Negrita</button>
    <button type="button" disabled={saving} aria-pressed={draft.style.italic ?? ("paragraph" in draft && /italic|oblique/i.test(draft.paragraph.font || ""))}
      onClick={e => updateStyle({ italic: e.currentTarget.getAttribute("aria-pressed") !== "true" })}>Cursiva</button>
  </>;

  return <>
    <ToolbarPortal id="content-edit-controls">
      <button aria-label="Editar contenido" aria-pressed={!panning && tool === "text"} disabled={!!draft || !!image}
        onClick={() => selectTool("text")} title="Editar texto existente">
        <MousePointer size={17} /><span className="tool-label">Texto del PDF</span>
      </button>
      <button aria-label="Añadir texto" aria-pressed={!panning && tool === "add"} disabled={!!draft || !!image}
        onClick={() => selectTool("add")} title="Añadir texto">
        <PlusCircle size={17} />
      </button>
      <button aria-label="Editar imágenes" aria-pressed={!panning && tool === "image"} disabled={!!draft || !!image}
        onClick={() => selectTool("image")} title="Editar imágenes">
        <Image size={17} />
      </button>
    </ToolbarPortal>
    {[...new Set([...visiblePages, currentPage, draft?.page, image?.page])].map(page => {
      if (!page) return null;
      const view = viewer.getPageView(page - 1);
      if (!view?.pdfPage) return null;
      return <EditablePage key={page} view={view} bus={bus} scroller={viewer.container} filename={doc.filename}
        tool={tool} panning={panning} blocked={!!draft || !!image} saving={saving}
        draft={draft?.page === page ? draft : null}
        textFormat={textFormat} textError={textError}
        selectedImage={image?.page === page ? image : null}
        onText={value => { setError(""); setDraft(value); }} onPreviewIssue={setPreviewIssue} onImage={setImage}
        onCommit={apply} onCancel={cancel} onNotice={onNotice} />;
    })}
    {image && (
      <div className="pdf-content-actions pdf-image-actions" role="toolbar" aria-label="Cambios de imagen">
        <div className="reader-group">
          <button disabled={saving} onClick={() => applyImage("rotate")}>Girar 90°</button>
          <button disabled={saving} onClick={() => applyImage("flip_horizontal")}>Voltear horizontal</button>
          <button disabled={saving} onClick={() => applyImage("delete")}>Eliminar</button>
          <button disabled={saving} onClick={cancel}>Cancelar</button>
        </div>
        <div className="reader-group">
          {(["X1", "Y1", "X2", "Y2"] as const).map((label, index) => (
            <label key={label}>{label}
              <input type="number" step="any" disabled={saving} aria-label={`Imagen ${label}`}
                value={image.rect[index]} onChange={e => {
                  const rect: Rect = [...image.rect];
                  rect[index] = Number(e.target.value);
                  setImage({ ...image, rect });
                }} />
            </label>
          ))}
          <button className="reader-primary" disabled={saving} onClick={() => applyImage("move")}>Aplicar posición y tamaño</button>
        </div>
        {error && <span role="alert">{error}</span>}
      </div>
    )}
  </>;
}
