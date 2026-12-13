import { jsPDF } from "jspdf";
import autoTable from "jspdf-autotable";

const MAX_ROWS = 50;
const MAX_COLUMNS = 20;

/** Generate a real, single-sheet PDF from a fixed-grid array of display values. */
export function createSheetPdfBytes(rows, title = "Workspace", generatedAt = new Date().toLocaleString()) {
  if (!Array.isArray(rows) || rows.length > MAX_ROWS || rows.some((row) => !Array.isArray(row) || row.length > MAX_COLUMNS)) {
    throw new Error(`The sheet PDF export is limited to ${MAX_ROWS} rows by ${MAX_COLUMNS} columns.`);
  }

  const pdf = new jsPDF({ orientation: "landscape", unit: "pt", format: "a3" });
  pdf.setProperties({ title: `${title} — Sheet 1`, subject: "COLLABSPACE Sheets export" });
  pdf.setFontSize(15);
  pdf.text(`${title} — Sheet 1`, 24, 26);
  pdf.setFontSize(8);
  pdf.text("Fixed grid: A1:T50 · recognized formulas are shown as their calculated values", 24, 40);
  const head = [["#", ...Array.from({ length: MAX_COLUMNS }, (_, col) => String.fromCharCode(65 + col))]];
  const body = Array.from({ length: MAX_ROWS }, (_, row) => [
    String(row + 1),
    ...Array.from({ length: MAX_COLUMNS }, (_, col) => String(rows[row]?.[col] ?? "")),
  ]);
  autoTable(pdf, {
    startY: 50,
    head,
    body,
    theme: "grid",
    margin: { left: 24, right: 24, top: 24, bottom: 24 },
    styles: { fontSize: 5, cellPadding: 2, overflow: "linebreak", valign: "middle" },
    headStyles: { fillColor: [235, 231, 221], textColor: [27, 27, 31] },
    columnStyles: { 0: { cellWidth: 23, halign: "right" } },
    didDrawPage: () => {
      pdf.setFontSize(7);
      pdf.text(`Generated ${generatedAt}`, 24, pdf.internal.pageSize.getHeight() - 10);
    },
  });
  return new Uint8Array(pdf.output("arraybuffer"));
}
