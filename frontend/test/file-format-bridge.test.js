import test from "node:test";
import assert from "node:assert/strict";
import { strFromU8, strToU8, unzipSync, zipSync } from "fflate";
import { exportFileBytes, importFileBytes } from "../src/file-format-bridge.js";

const archiveEntry = (archive, name) => archive[name] && strFromU8(archive[name]);

test("plain text formats import as editor text and unsupported formats fail actionably", async () => {
  const imported = await importFileBytes("notes.md", strToU8("# Offline\nA & B"));
  assert.deepEqual(imported, { kind: "text", title: "notes", text: "# Offline\nA & B", warnings: [] });
  await assert.rejects(importFileBytes("payload.html", strToU8("<script>no</script>")), /Unsupported file type.*TXT/);
});

test("minimal DOCX export is a readable zipped OOXML document with escaped text", async () => {
  const result = await exportFileBytes("notes.txt", "document", "First <line> & second", "docx");
  assert.equal(result.filename, "notes.docx");
  assert.equal(result.mimeType, "application/vnd.openxmlformats-officedocument.wordprocessingml.document");
  const archive = unzipSync(result.bytes);
  assert.ok(archive["[Content_Types].xml"]);
  const xml = archiveEntry(archive, "word/document.xml");
  assert.match(xml, /First &lt;line&gt; &amp; second/);
  assert.match(xml, /<w:sectPr>/);
  const imported = await importFileBytes(result.filename, result.bytes);
  assert.equal(imported.kind, "document");
  assert.match(imported.text, /First <line> & second/);
  assert.ok(imported.warnings.some((warning) => /rich layout.*macros.*images.*animations/i.test(warning)));
});

test("XLSX import reads first-sheet common values, formulas, inline strings, and shared strings", async () => {
  const parts = {
    "[Content_Types].xml": `<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"><Override PartName="/xl/workbook.xml" ContentType="x"/></Types>`,
    "xl/workbook.xml": `<workbook xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships"><sheets><sheet name="Budget" sheetId="1" r:id="rId1"/></sheets></workbook>`,
    "xl/_rels/workbook.xml.rels": `<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/worksheet" Target="worksheets/sheet1.xml"/></Relationships>`,
    "xl/sharedStrings.xml": `<sst xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main"><si><t>Food &amp; travel</t></si></sst>`,
    "xl/worksheets/sheet1.xml": `<worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main"><sheetData><row r="1"><c r="A1" t="s"><v>0</v></c><c r="B1"><v>12.5</v></c></row><row r="2"><c r="A2" t="inlineStr"><is><t>memo</t></is></c><c r="B2"><f>SUM(B1:B1)</f><v>12.5</v></c></row></sheetData></worksheet>`,
  };
  const bytes = zipSync(Object.fromEntries(Object.entries(parts).map(([name, value]) => [name, strToU8(value)])));
  const imported = await importFileBytes("numbers.xlsx", bytes);
  assert.equal(imported.kind, "spreadsheet");
  assert.equal(imported.title, "numbers");
  assert.equal(imported.text, "Food & travel\t12.5\nmemo\t=SUM(B1:B1) [value: 12.5]");
  assert.ok(imported.warnings.some((warning) => /first worksheet/i.test(warning)));
});

test("XLSX/PPTX exports contain minimal OOXML and retain text-only content", async () => {
  const xlsx = await exportFileBytes("grid.tsv", "spreadsheet", "Name\tCount\nTea\t2", "xlsx");
  const xlsxArchive = unzipSync(xlsx.bytes);
  assert.ok(archiveEntry(xlsxArchive, "xl/worksheets/sheet1.xml").includes("Tea"));
  assert.equal(xlsx.filename, "grid.xlsx");

  const pptx = await exportFileBytes("deck.txt", "presentation", "Opening\nKey point\n---\nClosing", "pptx");
  const pptxArchive = unzipSync(pptx.bytes);
  assert.ok(pptxArchive["ppt/slides/slide1.xml"]);
  assert.ok(pptxArchive["ppt/slides/slide2.xml"]);
  assert.equal(pptx.filename, "deck.pptx");
  const imported = await importFileBytes("deck.pptx", pptx.bytes);
  assert.equal(imported.kind, "presentation");
  assert.match(imported.text, /Slide 1\nOpening\nKey point/);
  assert.match(imported.text, /Slide 2\nClosing/);
  assert.ok(imported.warnings.some((warning) => /rich layout.*macros.*images.*animations/i.test(warning)));
});

test("malformed/encrypted OOXML and oversized XLSX export give useful errors", async () => {
  await assert.rejects(importFileBytes("broken.xlsx", strToU8("not a zip")), /valid ZIP directory/i);
  const cfbSignature = Uint8Array.of(0xd0, 0xcf, 0x11, 0xe0, 0, 0, 0, 0);
  await assert.rejects(importFileBytes("locked.xlsx", cfbSignature), /encrypted or legacy Office/i);
  const rows = Array.from({ length: 51 }, () => "a").join("\n");
  await assert.rejects(exportFileBytes("large.xlsx", "spreadsheet", rows, "xlsx"), /limited to 50 rows by 20 columns/i);
});

test("Office imports reject archives with excessive declared expansion before extraction", async () => {
  const archive = zipSync({ "[Content_Types].xml": strToU8("<Types/>") });
  const view = new DataView(archive.buffer, archive.byteOffset, archive.byteLength);
  let centralOffset = -1;
  for (let index = 0; index <= archive.byteLength - 4; index += 1) {
    if (view.getUint32(index, true) === 0x02014b50) { centralOffset = index; break; }
  }
  assert.notEqual(centralOffset, -1);
  view.setUint32(centralOffset + 24, 70 * 1024 * 1024, true);
  await assert.rejects(importFileBytes("inflated.docx", archive), /expands beyond the 64 MB/i);
});

test("PDF and DOCX export metadata uses correct formats and warnings for reconstruction", async () => {
  const pdf = await exportFileBytes("memo.txt", "document", "One paragraph\nAnother paragraph", "pdf");
  assert.equal(pdf.mimeType, "application/pdf");
  assert.equal(pdf.bytes[0], 0x25);
  assert.equal(pdf.bytes[1], 0x50);
  assert.match(pdf.filename, /\.pdf$/);
  const imported = await importFileBytes(pdf.filename, pdf.bytes);
  assert.equal(imported.kind, "pdf");
  assert.match(imported.text, /One paragraph/);
  assert.ok(imported.warnings.some((warning) => /PDF editing is reconstruction.*not exact layout-preserving/i.test(warning)));
  const originalFormat = await exportFileBytes("memo.txt", "text", "keep extension", "source");
  assert.equal(originalFormat.filename, "memo.txt");
  assert.equal(new TextDecoder().decode(originalFormat.bytes), "keep extension");
});
