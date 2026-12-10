import { useEffect, useState, type RefObject } from "react";
import { ChevronDown, ChevronUp, Search, X } from "lucide-react";
import { FindState, type EventBus } from "../api/pdfViewer";

type Count = { current: number; total: number };
type FindEvent = { matchesCount: Count; state?: number; rawQuery?: string };

export function ReaderSearch({
  bus,
  input,
  onClose,
}: {
  bus?: EventBus;
  input: RefObject<HTMLInputElement | null>;
  onClose: () => void;
}) {
  const [query, setQuery] = useState("");
  const [caseSensitive, setCaseSensitive] = useState(false);
  const [entireWord, setEntireWord] = useState(false);
  const [matchDiacritics, setMatchDiacritics] = useState(false);
  const [count, setCount] = useState<Count | null>(null);
  const [missing, setMissing] = useState(false);
  const active = !!query.trim();

  useEffect(() => {
    if (!bus) return;
    return () => bus.dispatch("findbarclose", { source: input.current });
  }, [bus, input]);

  useEffect(() => {
    setCount(null);
    setMissing(false);
    if (!bus) return;
    if (!active) {
      bus.dispatch("findbarclose", { source: input.current });
      return;
    }
    function update({ matchesCount, state, rawQuery }: FindEvent) {
      if (rawQuery != null && rawQuery !== query) return;
      if (state === FindState.PENDING) return;
      if (state === FindState.NOT_FOUND) {
        setMissing(true);
        setCount(null);
      } else if (matchesCount.current > 0) {
        setMissing(false);
        setCount(matchesCount);
      }
    }
    bus.on("updatefindcontrolstate", update);
    bus.on("updatefindmatchescount", update);
    // PDF.js already debounces typing. Even an empty find indexes every page.
    bus.dispatch("find", {
      source: input.current,
      type: "",
      query,
      caseSensitive,
      entireWord,
      matchDiacritics,
      highlightAll: true,
      findPrevious: false,
    });
    return () => {
      bus.off("updatefindcontrolstate", update);
      bus.off("updatefindmatchescount", update);
    };
  }, [active, bus, input, query, caseSensitive, entireWord, matchDiacritics]);

  function navigate(findPrevious: boolean) {
    if (!active || missing) return;
    bus?.dispatch("find", {
      source: input.current,
      type: "again",
      query,
      caseSensitive,
      entireWord,
      matchDiacritics,
      highlightAll: true,
      findPrevious,
    });
  }

  return (
    <div
      role="search"
      aria-label="Buscar en el PDF"
      className="reader-search search-floating"
    >
      <div className="search-row">
        <Search size={16} aria-hidden="true" />
        <input
          ref={input}
          autoFocus
          aria-label="Buscar texto"
          placeholder="Buscar en el documento…"
          value={query}
          onChange={(e) => setQuery(e.target.value)}
          onKeyDown={(e) => {
            if (e.key === "Enter" && !e.nativeEvent.isComposing)
              navigate(e.shiftKey);
          }}
        />
        <span aria-live="polite" aria-atomic="true">
          {!active
            ? ""
            : missing
              ? "Sin resultados"
              : count
                ? count.current + " / " + count.total
                : "Buscando…"}
        </span>
        <button
          aria-label="Coincidencia anterior"
          title="Anterior (Mayús+Enter)"
          disabled={!count}
          onClick={() => navigate(true)}
        >
          <ChevronUp size={16} />
        </button>
        <button
          aria-label="Siguiente coincidencia"
          title="Siguiente (Enter)"
          disabled={!count}
          onClick={() => navigate(false)}
        >
          <ChevronDown size={16} />
        </button>
        <button
          aria-label="Cerrar búsqueda"
          title="Cerrar (Esc)"
          onClick={onClose}
        >
          <X size={16} />
        </button>
      </div>
      <div className="search-options">
        <label>
          <input
            type="checkbox"
            checked={caseSensitive}
            onChange={(e) => setCaseSensitive(e.target.checked)}
          />
          Mayúsculas
        </label>
        <label>
          <input
            type="checkbox"
            checked={entireWord}
            onChange={(e) => setEntireWord(e.target.checked)}
          />
          Palabra completa
        </label>
        <label>
          <input
            type="checkbox"
            checked={matchDiacritics}
            onChange={(e) => setMatchDiacritics(e.target.checked)}
          />
          Distinguir tildes
        </label>
      </div>
    </div>
  );
}
