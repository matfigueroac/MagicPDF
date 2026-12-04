import { useId, useLayoutEffect, useRef, useState } from "react";
import type { ReactNode, RefObject } from "react";
import { createPortal } from "react-dom";
import { Check, ChevronDown, SlidersHorizontal } from "lucide-react";
import type { EventBus } from "pdfjs-dist/web/pdf_viewer.mjs";

type Props = {
  anchor: RefObject<HTMLTextAreaElement | null>;
  scroller: HTMLElement;
  bus: EventBus;
  children: ReactNode;
  error: string;
  saving: boolean;
  onApply: () => void;
  onCancel: () => void;
};

export function InlineTextActions({ anchor, scroller, bus, children, error, saving, onApply, onCancel }: Props) {
  const stage = scroller.parentElement;
  const dock = useRef<HTMLDivElement>(null);
  const formatButton = useRef<HTMLButtonElement>(null);
  const format = useRef<HTMLDivElement>(null);
  const formatId = useId();
  const [open, setOpen] = useState(false);

  useLayoutEffect(() => {
    const field = anchor.current;
    const menu = dock.current;
    if (!field || !menu || !stage) return;
    let frame = 0;
    const place = () => {
      frame = 0;
      const inset = 8, gap = 12;
      const viewport = scroller.getBoundingClientRect();
      const origin = stage.getBoundingClientRect();
      const fieldBox = field.getBoundingClientRect();
      const left = viewport.left + inset, top = viewport.top + inset;
      const right = viewport.left + scroller.clientWidth - inset;
      const bottom = viewport.top + scroller.clientHeight - inset;
      menu.style.maxWidth = `${Math.max(0, right - left)}px`;
      menu.style.maxHeight = `${Math.max(0, bottom - top)}px`;
      const { offsetWidth: width, offsetHeight: height } = menu;
      const below = Math.max(top, fieldBox.bottom + gap);
      const above = Math.min(bottom, fieldBox.top - gap);
      const useBelow = below + height <= bottom || bottom - below >= above - top;
      const x = Math.max(left, Math.min(fieldBox.right - width, right - width));
      const y = Math.max(top, Math.min(useBelow ? below : above - height, bottom - height));
      menu.dataset.side = useBelow ? "below" : "above";
      menu.style.left = `${x - origin.left}px`;
      menu.style.top = `${y - origin.top}px`;
    };
    const requestPlace = () => { if (!frame) frame = requestAnimationFrame(place); };
    place();
    const resize = new ResizeObserver(requestPlace);
    resize.observe(field);
    resize.observe(menu);
    resize.observe(scroller);
    scroller.addEventListener("scroll", requestPlace, { passive: true });
    const events = ["updateviewarea", "rotationchanging", "pagerendered"];
    events.forEach(event => bus.on(event, requestPlace));
    return () => {
      cancelAnimationFrame(frame);
      resize.disconnect();
      scroller.removeEventListener("scroll", requestPlace);
      events.forEach(event => bus.off(event, requestPlace));
    };
  }, [anchor, scroller, stage, bus]);

  useLayoutEffect(() => {
    if (open) format.current?.querySelector("select")?.focus({ preventScroll: true });
  }, [open]);

  if (!stage) return null;
  return createPortal(
    <div ref={dock} className="pdf-text-dock" onKeyDown={event => {
      if (event.key !== "Escape" || !open) return;
      event.stopPropagation();
      setOpen(false);
      formatButton.current?.focus();
    }}>
      <div className="pdf-text-toolbar" role="toolbar" aria-label="Cambios de texto">
        <button type="button" ref={formatButton} disabled={saving} aria-expanded={open} aria-controls={formatId}
          onClick={() => setOpen(value => !value)}>
          <SlidersHorizontal size={14} aria-hidden="true" /> Formato <ChevronDown size={12} aria-hidden="true" />
        </button>
        <button type="button" disabled={saving} onClick={onCancel}>Cancelar</button>
        <button type="button" className="reader-primary" disabled={saving} onClick={onApply}
          aria-label={saving ? "Aplicando texto" : "Aplicar texto"} title="Aplicar texto (Ctrl+Enter)">
          <Check size={14} aria-hidden="true" /> {saving ? "Aplicando…" : "Aplicar"}
        </button>
      </div>
      <div id={formatId} ref={format} className="pdf-text-format" hidden={!open}>{children}</div>
      {error && <p className="pdf-text-error" role="alert">{error}</p>}
    </div>,
    stage,
  );
}
