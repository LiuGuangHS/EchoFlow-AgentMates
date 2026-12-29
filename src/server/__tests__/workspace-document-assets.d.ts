// The server's document parity test imports the renderer registry. Its PDF
// viewer uses these Vite loaders. The full vite/client globals conflict with
// Bun's ImportMeta in this project.
declare module '*/pdfPage.css' {}

declare module '*/pdf.worker?worker' {
  const PdfWorker: new (options?: { name?: string }) => Worker
  export default PdfWorker
}
