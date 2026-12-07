// Same text-layer read as lib/pdf-text.ts, which is server-only and cannot be
// loaded by the offline eval scripts. Keep the two in step.
export async function readPdfPageText(bytes) {
  const { getDocument } = await import("pdfjs-dist/legacy/build/pdf.mjs");
  const task = getDocument({ data: new Uint8Array(bytes).slice(), useSystemFonts: true, useWorkerFetch: false });
  try {
    const document = await task.promise;
    const pages = [];
    for (let index = 1; index <= document.numPages; index++) {
      const page = await document.getPage(index);
      const content = await page.getTextContent();
      pages.push(content.items.map(item => ("str" in item ? item.str : "")).join(" "));
      page.cleanup();
    }
    return pages;
  } finally { await task.destroy(); }
}
