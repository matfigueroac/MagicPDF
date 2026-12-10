import { useLayoutEffect, useRef, useState } from "react";

const graphemeSegmenter = new Intl.Segmenter();
let nameMeasure: CanvasRenderingContext2D | null = null;

export function DocumentName({ name }: { name: string }) {
  const label = useRef<HTMLSpanElement>(null);
  const [text, setText] = useState(name);

  useLayoutEffect(() => {
    const element = label.current;
    if (!element) return;
    const fit = () => {
      const { width } = element.getBoundingClientRect();
      if (!width) return;
      const measure = nameMeasure ??= document.createElement("canvas").getContext("2d");
      if (!measure) return;
      const { fontWeight, fontSize, fontFamily } = getComputedStyle(element);
      measure.font = `${fontWeight} ${fontSize} ${fontFamily}`;
      if (measure.measureText(name).width <= width) {
        setText(name);
        return;
      }

      const letters = Array.from(graphemeSegmenter.segment(name), ({ segment }) => segment);
      let shortened = "…";
      let min = 2;
      let max = letters.length - 1;
      while (min <= max) {
        const count = Math.floor((min + max) / 2);
        const suffixLength = Math.ceil(count / 2);
        const candidate = `${letters.slice(0, count - suffixLength).join("")}…${letters.slice(-suffixLength).join("")}`;
        if (measure.measureText(candidate).width <= width) {
          shortened = candidate;
          min = count + 1;
        } else {
          max = count - 1;
        }
      }
      setText(shortened);
    };
    fit();
    const observer = new ResizeObserver(fit);
    observer.observe(element);
    return () => observer.disconnect();
  }, [name]);

  return <span className="document-name" ref={label} aria-hidden="true">{text}</span>;
}
