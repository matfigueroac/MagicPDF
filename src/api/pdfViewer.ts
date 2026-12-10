// The viewer bundle reads globalThis.pdfjsLib during module initialization.
// Load the core first, including when search is the first viewer import.
import { getDocument, GlobalWorkerOptions } from "pdfjs-dist";
import workerUrl from "pdfjs-dist/build/pdf.worker.min.mjs?url";

GlobalWorkerOptions.workerSrc = workerUrl;
export { getDocument };
export {
  EventBus,
  FindState,
  PDFViewer,
  PDFLinkService,
  PDFFindController,
} from "pdfjs-dist/web/pdf_viewer.mjs";
