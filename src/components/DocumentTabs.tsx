import { useLayoutEffect, useRef } from "react";
import { ChevronDown, FileText, X } from "lucide-react";
import { DocumentName } from "./DocumentName";
import type { PdfDocument } from "../types";

interface DocumentTabsProps {
  documents: PdfDocument[];
  activeDoc: PdfDocument | null;
  onSelectDoc: (doc: PdfDocument) => void;
  onCloseDoc: (id: string) => Promise<void>;
}

export function DocumentTabs(p: DocumentTabsProps) {
  const tabs = useRef<HTMLDivElement>(null);
  const closingButton = useRef<HTMLButtonElement | null>(null);
  const focusSelected = useRef<string | null>(null);
  const activeId = p.activeDoc?.id;
  useLayoutEffect(() => {
    const selected = tabs.current?.querySelector<HTMLButtonElement>('[aria-selected="true"]');
    const revealSelected = () => selected?.closest('.document-tab')?.scrollIntoView({ block: "nearest", inline: "nearest" });
    revealSelected();
    if ((focusSelected.current && focusSelected.current === activeId) || (closingButton.current && !closingButton.current.isConnected)) {
      focusSelected.current = null;
      closingButton.current = null;
      (selected ?? document.getElementById("dashboard-open-pdf"))?.focus({ preventScroll: true });
    }
    if (!tabs.current) return;
    const observer = new ResizeObserver(revealSelected);
    observer.observe(tabs.current);
    return () => observer.disconnect();
  }, [activeId, p.documents]);

  const closeTab = async (id: string, button: HTMLButtonElement) => {
    closingButton.current = button;
    await p.onCloseDoc(id);
  };

  if (!p.documents.length) return null;

  return (
    <div className="document-switcher">
      <div
        ref={tabs}
        className="document-tabs"
        role="tablist"
        aria-label="PDF abiertos"
      >
        {p.documents.map((doc, index) => (
          <div
            className="document-tab"
            key={doc.id}
            role="presentation"
            data-active={doc.id === activeId}
          >
            <button
              type="button"
              role="tab"
              aria-selected={doc.id === activeId}
              aria-label={doc.name}
              tabIndex={doc.id === activeId ? 0 : -1}
              title={doc.name}
              onClick={() => p.onSelectDoc(doc)}
              onKeyDown={(event) => {
                let next = index;
                if (event.key === "ArrowRight")
                  next = (index + 1) % p.documents.length;
                else if (event.key === "ArrowLeft")
                  next = (index - 1 + p.documents.length) % p.documents.length;
                else if (event.key === "Home") next = 0;
                else if (event.key === "End") next = p.documents.length - 1;
                else return;
                event.preventDefault();
                if (p.documents[next].id === activeId) return;
                focusSelected.current = p.documents[next].id;
                p.onSelectDoc(p.documents[next]);
              }}
            >
              <FileText size={14} aria-hidden="true" />
              <DocumentName name={doc.name} />
            </button>
            <button
              type="button"
              className="close-document-tab"
              aria-label={`Cerrar ${doc.name}`}
              title={`Cerrar ${doc.name}`}
              onClick={(event) => {
                void closeTab(doc.id, event.currentTarget);
              }}
            >
              <X size={14} aria-hidden="true" />
            </button>
          </div>
        ))}
      </div>
      {p.documents.length > 1 && (
        <details className="workspace-menu document-menu">
          <summary aria-label="Cambiar de PDF" title="Cambiar de PDF">
            <ChevronDown size={16} aria-hidden="true" />
          </summary>
          <div className="workspace-dropdown">
            {p.documents.filter(doc => doc.id !== activeId).map(doc => (
              <div className="document-menu-row" key={doc.id}>
                <button type="button" aria-label={doc.name} title={doc.name} onClick={event => {
                  const menu = event.currentTarget.closest("details");
                  menu?.removeAttribute("open");
                  menu?.querySelector("summary")?.focus();
                  focusSelected.current = doc.id;
                  p.onSelectDoc(doc);
                }}>
                  <FileText size={15} aria-hidden="true" /> <DocumentName name={doc.name} />
                </button>
                <button type="button" aria-label={`Cerrar ${doc.name}`} title={`Cerrar ${doc.name}`}
                  onClick={event => { void closeTab(doc.id, event.currentTarget); }}>
                  <X size={14} aria-hidden="true" />
                </button>
              </div>
            ))}
          </div>
        </details>
      )}
    </div>
  );
}
