import { useLayoutEffect, useRef, useState, type KeyboardEvent } from "react";
import { getPageImageUrl } from "../api/client";
import type { PdfDocument } from "../types";

const rowHeight = 206;
const overscan = 1;

export function PageRail({
  document: doc,
  currentPage,
  onPageChange,
}: {
  document: PdfDocument;
  currentPage: number;
  onPageChange: (page: number) => void;
}) {
  const list = useRef<HTMLDivElement>(null);
  const [range, setRange] = useState({ first: 1, last: 0 });
  const [focused, setFocused] = useState<number | null>(null);
  const pendingFocus = useRef<number | null>(null);

  // Fixed slots keep scroll positions stable while images of different sizes load.
  useLayoutEffect(() => {
    const el = list.current!;
    function measure() {
      const first = Math.max(
        1,
        Math.floor(el.scrollTop / rowHeight) + 1 - overscan,
      );
      const last = Math.min(
        doc.pages,
        Math.ceil((el.scrollTop + el.clientHeight) / rowHeight) + overscan,
      );
      setRange((old) =>
        old.first === first && old.last === last ? old : { first, last },
      );
    }
    const observer = new ResizeObserver(measure);
    observer.observe(el);
    el.addEventListener("scroll", measure);
    measure();
    return () => {
      observer.disconnect();
      el.removeEventListener("scroll", measure);
    };
  }, [doc.pages]);

  useLayoutEffect(() => {
    const el = list.current!;
    const top = (currentPage - 1) * rowHeight;
    if (
      top < el.scrollTop ||
      top + rowHeight > el.scrollTop + el.clientHeight
    ) {
      el.scrollTop = top - (el.clientHeight - rowHeight) / 2;
    }
    if (pendingFocus.current === currentPage) {
      el.querySelector<HTMLButtonElement>('[aria-current="page"]')?.focus({
        preventScroll: true,
      });
    }
    pendingFocus.current = null;
  }, [currentPage, doc.id, doc.pages]);

  function navigate(event: KeyboardEvent<HTMLButtonElement>, page: number) {
    const step = Math.max(
      1,
      Math.floor(list.current!.clientHeight / rowHeight),
    );
    const targets: Record<string, number> = {
      ArrowUp: page - 1,
      ArrowDown: page + 1,
      Home: 1,
      End: doc.pages,
      PageUp: page - step,
      PageDown: page + step,
    };
    if (
      !Object.hasOwn(targets, event.key) ||
      event.ctrlKey ||
      event.altKey ||
      event.metaKey
    )
      return;
    event.preventDefault();
    const next = Math.min(doc.pages, Math.max(1, targets[event.key]));
    if (next === currentPage) {
      list.current
        ?.querySelector<HTMLButtonElement>('[aria-current="page"]')
        ?.focus();
      return;
    }
    pendingFocus.current = next;
    onPageChange(next);
  }

  // Keep the tab stop and focused button mounted even during manual scrolling.
  const visible = new Set<number>();
  for (let page = range.first; page <= Math.min(range.last, doc.pages); page++)
    visible.add(page);
  if (currentPage <= doc.pages) visible.add(currentPage);
  if (focused && focused <= doc.pages) visible.add(focused);

  return (
    <aside
      id="document-pages"
      className="page-rail"
      aria-label="Páginas del documento"
    >
      <div className="page-rail-heading">
        Páginas{" "}
        <span>
          {currentPage} / {doc.pages}
        </span>
      </div>
      <div className="page-rail-list" ref={list}>
        <div style={{ height: doc.pages * rowHeight, position: "relative" }}>
          {Array.from(visible)
            .sort((a, b) => a - b)
            .map((page) => (
              <button
                key={page}
                style={{ top: (page - 1) * rowHeight, height: rowHeight - 8 }}
                aria-label={`Ir a página ${page}`}
                aria-current={page === currentPage ? "page" : undefined}
                tabIndex={page === currentPage ? 0 : -1}
                onFocus={() => setFocused(page)}
                onBlur={() => setFocused(null)}
                onKeyDown={(e) => navigate(e, page)}
                onClick={() => onPageChange(page)}
              >
                <img
                  loading="lazy"
                  decoding="async"
                  src={getPageImageUrl(doc.filename, page, 36)}
                  alt=""
                />
                <span>{page}</span>
              </button>
            ))}
        </div>
      </div>
    </aside>
  );
}
