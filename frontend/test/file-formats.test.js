import test from "node:test";
import assert from "node:assert/strict";
import { strFromU8, unzipSync } from "fflate";
import { parseCsvForSheet } from "../src/csv-import.js";
import { createXlsxBytes } from "../src/xlsx-export.js";
import { createSheetPdfBytes } from "../src/sheet-pdf-export.js";

function collabCsv() {
  const columns = Array.from({ length: 20 }, (_, index) => String.fromCharCode(65 + index));
  const rows = [["", ...columns]];
  for (let row = 1; row <= 50; row += 1) {
    rows.push([String(row), ...Array.from({ length: 20 }, (_, col) => row === 1 && col === 0 ? "comma, quote \" and newline\nvalue" : "")]);
  }
  return rows.map((row) => row.map((value) => `"${value.replaceAll('"', '""')}"`).join(",")).join("\r\n");
}

test("CSV importer handles escaped quotes, commas, line breaks, and the app's own export", () => {
  const imported = parseCsvForSheet(collabCsv());
  assert.equal(imported.collabSpaceExport, true);
  assert.equal(imported.rows.length, 50);
  assert.equal(imported.rows[0].length, 20);
  assert.equal(imported.rows[0][0], "comma, quote \" and newline\nvalue");
  const plain = parseCsvForSheet('alpha,"beta,gamma"\r\n"line 1\nline 2",delta');
  assert.equal(plain.collabSpaceExport, false);
  assert.deepEqual(plain.rows, [["alpha", "beta,gamma"], ["line 1\nline 2", "delta"]]);
});

test("CSV importer rejects malformed quoting and values beyond the fixed grid", () => {
  assert.throws(() => parseCsvForSheet('"unfinished'), /unclosed quoted field/);
  assert.throws(() => parseCsvForSheet(Array.from({ length: 51 }, () => "x").join("\n")), /at most 50 CSV rows/);
  assert.throws(() => parseCsvForSheet(Array.from({ length: 21 }, () => "x").join(",")), /at most 20 CSV columns/);
});

test("XLSX exporter creates a readable Open XML workbook with formulas and escaped text", () => {
  const bytes = createXlsxBytes([
    [{ formula: "SUM(A1:B2)", result: 10 }, "<&\"value\""],
  ], "Project Sheet");
  const archive = unzipSync(bytes);
  assert.ok(archive["[Content_Types].xml"]);
  assert.ok(archive["xl/workbook.xml"]);
  const workbook = strFromU8(archive["xl/workbook.xml"]);
  const sheet = strFromU8(archive["xl/worksheets/sheet1.xml"]);
  assert.match(workbook, /name="Project Sheet"/);
  assert.match(sheet, /<f>SUM\(A1:B2\)<\/f><v>10<\/v>/);
  assert.match(sheet, /&lt;&amp;&quot;value&quot;/);
  assert.match(sheet, /dimension ref="A1:T50"/);
});

test("Sheet PDF exporter produces a complete PDF document from fixed-grid values", () => {
  const values = Array.from({ length: 50 }, () => Array(20).fill(""));
  values[0][0] = "Project plan";
  values[1][1] = "42";
  const pdf = strFromU8(createSheetPdfBytes(values, "Demo workspace", "Test timestamp"));
  assert.match(pdf, /^%PDF-/);
  assert.match(pdf, /%%EOF\s*$/);
  assert.match(pdf, /\/Type \/Page\b/);
  assert.throws(() => createSheetPdfBytes(Array.from({ length: 51 }, () => [])), /limited to 50 rows/);
});
