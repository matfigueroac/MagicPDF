import { useMemo, useReducer, useRef, useState } from 'react';
import { Check, Redo2, RotateCcw, RotateCw, Trash2, Undo2, X } from 'lucide-react';
import type { PdfDocument } from '../types';
import { organizePages } from '../api/client';
import { editPlan, initialPlan, pageOperations, type Change } from './pagePlan';
import { OrganizerGrid } from './OrganizerGrid';
import './organizer.css';

interface OrganizeViewProps {
  document: PdfDocument;
  onDocumentUpdated: (pageCount: number) => void;
}

export function OrganizeView({ document, onDocumentUpdated }: OrganizeViewProps) {
  const [plan, dispatch] = useReducer(editPlan, document.pages, initialPlan);
  const [selected, setSelected] = useState(new Set<number>());
  const anchor = useRef<number | null>(null);
  const [busy, setBusy] = useState(false);
  const [notice, setNotice] = useState('');
  const { pages, past, future } = plan;
  const { order, rotations, deletions, changed } = useMemo(() => pageOperations(pages), [pages]);
  const activeSelected = order.reduce((n, id) => n + Number(selected.has(id)), 0);

  function select(index: number, extend: boolean) {
    const id = pages[index].id;
    const start = extend ? pages.findIndex(p => p.id === anchor.current) : -1;
    const next = new Set(selected);
    if (start >= 0) {
      for (let i = Math.min(start, index); i <= Math.max(start, index); i++) next.add(pages[i].id);
    } else {
      if (next.has(id)) next.delete(id);
      else next.add(id);
      anchor.current = id;
    }
    setSelected(next);
  }

  function clearSelection() {
    setSelected(new Set());
    anchor.current = null;
  }

  function edit(action: Change) {
    if (busy) return;
    setNotice('');
    dispatch(action);
    if (action.type === 'reset') clearSelection();
  }

  async function apply() {
    if (busy || !changed || !order.length) return;
    try {
      setBusy(true);
      setNotice('');
      const info = await organizePages(document.filename, rotations, deletions, order);
      onDocumentUpdated(info.pages);
    } catch {
      setNotice('No se pudieron aplicar los cambios. Tu selección sigue disponible para reintentar.');
    } finally {
      setBusy(false);
    }
  }

  return (
    <section className="organizer" aria-label="Organizar páginas" aria-busy={busy}>
      <div className="plan-bar">
        <strong>Organizar páginas</strong>
        <span aria-live="polite">{order.length} de {pages.length} páginas activas</span>
        <button disabled={busy} onClick={() => edit({ type: 'rotate', ids: new Set(order) })}>
          <RotateCw />Rotar Todo 90°
        </button>
        <button disabled={busy || !past.length} title="Deshacer cambio pendiente" onClick={() => edit({ type: 'undo' })}><Undo2 /></button>
        <button disabled={busy || !future.length} title="Rehacer cambio pendiente" onClick={() => edit({ type: 'redo' })}><Redo2 /></button>
        <button disabled={busy || !changed} onClick={() => edit({ type: 'reset' })}><RotateCcw />Restablecer</button>
        <button className="plan-apply" disabled={busy || !changed || !order.length} onClick={apply}>
          <Check />{busy ? 'Aplicando…' : 'Aplicar cambios'}
        </button>
      </div>
      <div className="plan-bar plan-selection">
        {selected.size ? <>
          <strong aria-live="polite">{selected.size} en selección</strong>
          <button disabled={busy || !activeSelected} onClick={() => edit({ type: 'rotate', ids: selected })}><RotateCw />Girar selección</button>
          <button disabled={busy || !activeSelected || activeSelected === order.length}
            onClick={() => edit({ type: 'delete', ids: selected })}><Trash2 />Eliminar selección</button>
          {selected.size > activeSelected && <button disabled={busy} onClick={() => edit({ type: 'restore', ids: selected })}><Undo2 />Restaurar selección</button>}
          <button disabled={busy} onClick={clearSelection}><X />Quitar selección</button>
        </> : <span>Selecciona páginas con un clic. Usa Mayús + clic para seleccionar un intervalo.</span>}
        {deletions.length > 0 && <span className="plan-warning">Se eliminarán {deletions.length} de {pages.length}</span>}
      </div>
      {notice && <p role="alert" className="open-error">{notice}</p>}
      <OrganizerGrid filename={document.filename} pages={pages} selected={selected}
        select={select} edit={edit} busy={busy} lastActive={order.length === 1} />
    </section>
  );
}
