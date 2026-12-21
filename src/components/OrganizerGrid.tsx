import { useLayoutEffect, useRef, useState, type KeyboardEvent } from 'react';
import { ArrowLeft, ArrowRight, RotateCw, Trash2, Undo2, Check } from 'lucide-react';
import { getPageImageUrl } from '../api/client';
import type { Change, Sheet } from './pagePlan';

const rowHeight = 264;
const gap = 14;

function SheetPreview({ src, rotation }: { src: string; rotation: number }) {
  const [state, setState] = useState<'loading' | 'ready' | 'error'>('loading');
  return (
    <span className="sheet-preview" aria-busy={state === 'loading'}>
      {state !== 'ready' && <span>{state === 'error' ? 'Sin vista previa' : 'Cargando…'}</span>}
      <img decoding="async" alt="" src={src} style={{ transform: 'rotate(' + rotation + 'deg)' }}
        onLoad={() => setState('ready')} onError={() => setState('error')} />
    </span>
  );
}

interface GridProps {
  filename: string;
  pages: Sheet[];
  selected: Set<number>;
  select: (index: number, extend: boolean) => void;
  edit: (action: Change) => void;
  lastActive: boolean;
  busy: boolean;
}

export function OrganizerGrid({ filename, pages, selected, select, edit, lastActive, busy }: GridProps) {
  const host = useRef<HTMLDivElement>(null);
  const [layout, setLayout] = useState({ columns: 1, first: 0, end: 0 });
  const [focus, setFocus] = useState<number | null>(null);
  const pending = useRef<number | null>(null);
  const { columns, first, end } = layout;
  useLayoutEffect(() => {
    const el = host.current!;
    const measure = () => {
      const columns = Math.min(7, Math.max(1, Math.floor((el.clientWidth - gap) / 180)));
      const first = Math.max(0, Math.floor(el.scrollTop / rowHeight) - 1) * columns;
      const end = Math.min(pages.length, (Math.ceil((el.scrollTop + el.clientHeight) / rowHeight) + 1) * columns);
      setLayout(old => old.columns === columns && old.first === first && old.end === end
        ? old : { columns, first, end });
    };
    const resize = new ResizeObserver(measure);
    resize.observe(el);
    el.addEventListener('scroll', measure);
    measure();
    return () => {
      resize.disconnect();
      el.removeEventListener('scroll', measure);
    };
  }, [pages.length]);

  useLayoutEffect(() => {
    if (pending.current === null) return;
    const button = host.current!.querySelector<HTMLButtonElement>('[data-index="' + pending.current + '"] .sheet-select');
    if (button) {
      button.focus({ preventScroll: true });
      button.scrollIntoView({ block: 'nearest' });
      pending.current = null;
    }
  });

  function navigate(event: KeyboardEvent, index: number) {
    if (event.altKey || event.ctrlKey || event.metaKey) return;
    const targets: Record<string, number> = {
      ArrowDown: index + columns, ArrowUp: index - columns, ArrowLeft: index - 1,
      ArrowRight: index + 1, Home: 0, End: pages.length - 1,
    };
    if (!Object.hasOwn(targets, event.key)) return;
    event.preventDefault();
    const to = Math.min(pages.length - 1, Math.max(0, targets[event.key]));
    if (to === index) return;
    pending.current = to;
    setFocus(pages[to].id);
  }

  const mounted = Array.from({ length: Math.max(0, end - first) }, (_, i) => first + i);
  if (focus !== null) {
    const index = pages.findIndex(p => p.id === focus);
    if (index >= 0 && (index < first || index >= end)) mounted.push(index);
  }
  const width = 'calc((100% - ' + (columns + 1) * gap + 'px) / ' + columns + ')';
  return (
    <div className="sheet-scroll" ref={host} role="region" aria-label="Vista previa de páginas">
      <div style={{ position: 'relative', height: Math.ceil(pages.length / columns) * rowHeight + gap }}>
        {mounted.sort((a, b) => a - b).map(index => {
          const { id, rotation, deleted } = pages[index];
          const column = index % columns;
          return (
            <article key={id} data-index={index} aria-label={'Página ' + id}
              className={'sheet-card' + (deleted ? ' removed' : '')}
              onFocus={() => setFocus(id)}
              onBlur={e => { if (!e.currentTarget.contains(e.relatedTarget)) setFocus(null); }}
              style={{ width, height: rowHeight - gap, top: Math.floor(index / columns) * rowHeight + gap,
                left: 'calc(' + column + ' * ' + width + ' + ' + (column + 1) * gap + 'px)' }}>
              <button className="sheet-select" aria-pressed={selected.has(id)} disabled={busy}
                aria-label={'Seleccionar página ' + id} onKeyDown={e => navigate(e, index)}
                onClick={e => select(index, e.shiftKey)}>
                <span className="sheet-label">
                  <span className="sheet-check">{selected.has(id) && <Check size={13} />}</span>
                  Página {id}
                  <span>{deleted ? 'Eliminada' : rotation ? rotation + '°' : ''}</span>
                </span>
                <SheetPreview key={filename} src={getPageImageUrl(filename, id, 36)} rotation={rotation} />
              </button>
              <div className="sheet-actions">
                <button title="Rotar 90°" disabled={busy || deleted}
                  onClick={() => edit({ type: 'rotate', ids: new Set([id]) })}><RotateCw /></button>
                <button title="Mover a la izquierda" disabled={busy || deleted || !index}
                  onClick={() => edit({ type: 'move', index, delta: -1 })}><ArrowLeft /></button>
                <button title="Mover a la derecha" disabled={busy || deleted || index === pages.length - 1}
                  onClick={() => edit({ type: 'move', index, delta: 1 })}><ArrowRight /></button>
                <button title={deleted ? 'Restaurar página' : 'Eliminar página'}
                  disabled={busy || (!deleted && lastActive)}
                  onClick={() => edit({ type: deleted ? 'restore' : 'delete', ids: new Set([id]) })}>
                  {deleted ? <Undo2 /> : <Trash2 />}
                </button>
              </div>
            </article>
          );
        })}
      </div>
    </div>
  );
}
