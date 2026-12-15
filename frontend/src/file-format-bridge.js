import { strFromU8, strToU8, unzipSync, zipSync } from "fflate";
import { createXlsxBytes } from "./xlsx-export.js";

const OFFICE_WARNING = "Content-only conversion: rich layout, macros, images, and animations may change or be omitted.";
const PDF_WARNING = "PDF editing is reconstruction from extracted text, not exact layout-preserving editing; rich layout, images, and other visual content may change or be omitted.";
const CONTENT_TYPES_NS = "http://schemas.openxmlformats.org/package/2006/content-types";
const REL_NS = "http://schemas.openxmlformats.org/package/2006/relationships";
const DRAWING_NS = "http://schemas.openxmlformats.org/drawingml/2006/main";
const SHEET_NS = "http://schemas.openxmlformats.org/spreadsheetml/2006/main";
const PRESENTATION_NS = "http://schemas.openxmlformats.org/presentationml/2006/main";
const DOCUMENT_NS = "http://schemas.openxmlformats.org/wordprocessingml/2006/main";
const MAX_OFFICE_EXPANDED_BYTES = 64 * 1024 * 1024;
const MAX_OFFICE_ENTRIES = 1024;

function bytesOf(input) {
  if (input instanceof Uint8Array) return input;
  if (input instanceof ArrayBuffer) return new Uint8Array(input);
  if (ArrayBuffer.isView(input)) return new Uint8Array(input.buffer, input.byteOffset, input.byteLength);
  throw new TypeError("File input must be a Uint8Array, ArrayBuffer, or typed-array view.");
}

function extension(filename) {
  const match = String(filename || "").toLowerCase().match(/\.([^.]+)$/);
  return match ? match[1] : "";
}

function safeFilename(filename, format) {
  const base = String(filename || "untitled").replace(/\\/g, "/").split("/").pop() || "untitled";
  const stem = base.replace(/\.[^.]*$/, "") || "untitled";
  return `${stem}.${format}`;
}

function decodeText(bytes) {
  try { return new TextDecoder("utf-8").decode(bytes); }
  catch { throw new Error("The text file is not valid UTF-8. Save it as UTF-8 and try again."); }
}

function xmlEscape(value) {
  return String(value ?? "")
    .replace(/[\u0000-\u0008\u000B\u000C\u000E-\u001F]/g, "")
    .replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;").replace(/'/g, "&apos;");
}

function xmlUnescape(value) {
  return String(value ?? "").replace(/&#x([\da-f]+);/gi, (_, code) => String.fromCodePoint(parseInt(code, 16)))
    .replace(/&#(\d+);/g, (_, code) => String.fromCodePoint(Number(code)))
    .replace(/&lt;/g, "<").replace(/&gt;/g, ">")
    .replace(/&quot;/g, '"').replace(/&apos;/g, "'").replace(/&amp;/g, "&");
}

// Office archives are treated strictly as data. Reject DTD/entity declarations (including
// external entities) before DOMParser sees them; DOMParser does not fetch resources, but this
// also avoids parser differentials and makes the non-browser fallback predictable.
function validateXml(xml, label = "Office XML") {
  if (typeof xml !== "string" || /<!DOCTYPE|<!ENTITY/i.test(xml)) {
    throw new Error(`${label} contains a forbidden XML declaration and cannot be imported safely.`);
  }
  if (typeof DOMParser !== "undefined") {
    const doc = new DOMParser().parseFromString(xml, "application/xml");
    if (doc.querySelector("parsererror")) throw new Error(`${label} is malformed. Re-save the file in a supported office format and try again.`);
  } else {
    // The fallback only accepts ordinary XML markup and is used by Node tests/older runtimes.
    const withoutComments = xml.replace(/<!--[\s\S]*?-->/g, "");
    const stack = [];
    for (const match of withoutComments.matchAll(/<([^>]+)>/g)) {
      const token = match[1].trim();
      if (token.startsWith("?") || token.startsWith("!")) continue;
      if (token.startsWith("/")) {
        const name = token.slice(1).trim();
        if (stack.pop() !== name) throw new Error(`${label} is malformed. Re-save the file in a supported office format and try again.`);
      } else if (!token.endsWith("/")) {
        const name = token.match(/^([^\s/>]+)/)?.[1];
        if (!name) throw new Error(`${label} is malformed.`);
        stack.push(name);
      }
    }
    if (stack.length || (withoutComments.match(/</g) || []).length !== (withoutComments.match(/>/g) || []).length) {
      throw new Error(`${label} is malformed. Re-save the file in a supported office format and try again.`);
    }
  }
  return xml;
}

function xmlTextValues(xml, localName) {
  validateXml(xml);
  if (typeof DOMParser !== "undefined") {
    const doc = new DOMParser().parseFromString(xml, "application/xml");
    return [...doc.getElementsByTagNameNS("*", localName)].map((node) => node.textContent || "");
  }
  const escaped = localName.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const regex = new RegExp(`<(?:(?:[\\w.-]+):)?${escaped}(?:\\s[^>]*)?>([\\s\\S]*?)<\\/(?:(?:[\\w.-]+):)?${escaped}\\s*>`, "g");
  return [...xml.matchAll(regex)].map((match) => xmlUnescape(match[1].replace(/<[^>]*>/g, "")));
}

function xmlAttributes(tag) {
  const attrs = {};
  for (const match of tag.matchAll(/([\w:.-]+)\s*=\s*(?:"([^"]*)"|'([^']*)')/g)) attrs[match[1]] = xmlUnescape(match[2] ?? match[3]);
  return attrs;
}

function xmlBlocks(xml, localName) {
  validateXml(xml);
  const escaped = localName.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const re = new RegExp(`<((?:[\\w.-]+:)?${escaped})(\\s[^>]*?)?\\s*(?:\\/>|>([\\s\\S]*?)<\\/\\1\\s*>)`, "g");
  return [...xml.matchAll(re)].map((m) => ({ attrs: xmlAttributes(m[2] || ""), body: m[3] || "" }));
}

function validateOfficeZipEnvelope(inputBytes) {
  const bytes = bytesOf(inputBytes);
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const searchStart = Math.max(0, bytes.byteLength - 65_557);
  let endRecord = -1;
  for (let index = bytes.byteLength - 22; index >= searchStart; index -= 1) {
    if (view.getUint32(index, true) === 0x06054b50) { endRecord = index; break; }
  }
  if (endRecord < 0) throw new Error("This Office archive has no valid ZIP directory.");
  const entryCount = view.getUint16(endRecord + 10, true);
  const directorySize = view.getUint32(endRecord + 12, true);
  const directoryOffset = view.getUint32(endRecord + 16, true);
  const commentLength = view.getUint16(endRecord + 20, true);
  if (entryCount === 0xffff || directorySize === 0xffffffff || directoryOffset === 0xffffffff) {
    throw new Error("This Office archive uses ZIP64, which is not supported by this browser editor.");
  }
  if (entryCount > MAX_OFFICE_ENTRIES || endRecord + 22 + commentLength > bytes.byteLength || directoryOffset + directorySize > endRecord) {
    throw new Error("This Office archive has an invalid or oversized ZIP directory.");
  }
  let offset = directoryOffset;
  let expandedBytes = 0;
  for (let index = 0; index < entryCount; index += 1) {
    if (offset + 46 > directoryOffset + directorySize || view.getUint32(offset, true) !== 0x02014b50) {
      throw new Error("This Office archive has a malformed ZIP directory.");
    }
    const flags = view.getUint16(offset + 8, true);
    const expandedSize = view.getUint32(offset + 24, true);
    const nameLength = view.getUint16(offset + 28, true);
    const extraLength = view.getUint16(offset + 30, true);
    const entryCommentLength = view.getUint16(offset + 32, true);
    if (flags & 1) throw new Error("This Office archive is password-protected. Remove the password and try again.");
    if (expandedSize === 0xffffffff) throw new Error("This Office archive uses ZIP64, which is not supported by this browser editor.");
    expandedBytes += expandedSize;
    if (expandedBytes > MAX_OFFICE_EXPANDED_BYTES) throw new Error("This Office file expands beyond the 64 MB browser editing limit.");
    offset += 46 + nameLength + extraLength + entryCommentLength;
    if (offset > directoryOffset + directorySize) throw new Error("This Office archive has a malformed ZIP directory.");
  }
  if (offset !== directoryOffset + directorySize) throw new Error("This Office archive has a malformed ZIP directory.");
}

function decodeArchive(inputBytes, type) {
  const bytes = bytesOf(inputBytes);
  if (bytes.length >= 4 && bytes[0] === 0xd0 && bytes[1] === 0xcf && bytes[2] === 0x11 && bytes[3] === 0xe0) {
    throw new Error(`This ${type} appears to be an encrypted or legacy Office file. Remove its password or save it as an unencrypted .${type} file before importing.`);
  }
  try {
    validateOfficeZipEnvelope(bytes);
    const archive = unzipSync(bytes);
    if (!archive["[Content_Types].xml"]) throw new Error("missing package content types");
    return archive;
  } catch (error) {
    if (error instanceof Error && /encrypted|password|legacy Office|ZIP64|expands beyond|ZIP directory/i.test(error.message)) throw error;
    throw new Error(`This ${type.toUpperCase()} file is malformed, incomplete, or encrypted. Verify it opens locally, remove any password, and try again.`);
  }
}

function archiveText(archive, path) {
  const entry = archive[path];
  return entry ? validateXml(strFromU8(entry), path) : null;
}

function normalizePackagePath(path) {
  const stack = [];
  for (const part of String(path).replace(/^\//, "").split("/")) {
    if (!part || part === ".") continue;
    if (part === "..") { if (!stack.length) throw new Error("Office package contains an invalid relationship path."); stack.pop(); }
    else stack.push(part);
  }
  return stack.join("/");
}

function relationshipTarget(relsXml, relationshipId) {
  for (const item of xmlBlocks(relsXml, "Relationship")) {
    const id = item.attrs.Id;
    if (id === relationshipId) {
      if (item.attrs.TargetMode === "External") throw new Error("Office package contains an external relationship; external content is not imported.");
      return item.attrs.Target;
    }
  }
  return null;
}

function importXlsx(bytes) {
  const archive = decodeArchive(bytes, "xlsx");
  const workbook = archiveText(archive, "xl/workbook.xml");
  const workbookRels = archiveText(archive, "xl/_rels/workbook.xml.rels");
  if (!workbook || !workbookRels) throw new Error("This XLSX has no readable workbook metadata. Re-save it as a standard .xlsx file and try again.");
  const sheetEntry = xmlBlocks(workbook, "sheet")[0];
  if (!sheetEntry) throw new Error("This XLSX workbook contains no worksheets.");
  const relationshipId = sheetEntry.attrs["r:id"] || sheetEntry.attrs.id;
  const target = relationshipTarget(workbookRels, relationshipId);
  if (!target) throw new Error("The first worksheet reference in this XLSX is missing or invalid.");
  const sheetPath = normalizePackagePath(target.startsWith("/") ? target : `xl/${target}`);
  const sheetXml = archiveText(archive, sheetPath);
  if (!sheetXml) throw new Error("The first worksheet data is missing from this XLSX file.");
  const sharedStringsXml = archiveText(archive, "xl/sharedStrings.xml");
  const sharedStrings = sharedStringsXml ? xmlBlocks(sharedStringsXml, "si").map((item) => xmlTextValues(item.body, "t").join("")) : [];
  const rows = [];
  for (const rowBlock of xmlBlocks(sheetXml, "row")) {
    const cells = [];
    for (const cell of xmlBlocks(rowBlock.body, "c")) {
      const addr = cell.attrs.r || "";
      const colLetters = addr.match(/^([A-Z]+)/i)?.[1] || "";
      let col = 0;
      for (const letter of colLetters.toUpperCase()) col = col * 26 + letter.charCodeAt(0) - 64;
      col -= 1;
      if (col < 0 || col > 16383) continue;
      const formula = xmlTextValues(cell.body, "f")[0];
      const value = xmlTextValues(cell.body, "v")[0] ?? "";
      const type = cell.attrs.t;
      let result = type === "s" ? (sharedStrings[Number(value)] ?? "") : type === "inlineStr" ? xmlTextValues(cell.body, "t").join("") : type === "b" ? (value === "1" ? "TRUE" : "FALSE") : value;
      if (formula) {
        // Keep simple formulas the editor can write back; otherwise show the saved value so export never writes junk text.
        const supported = /^(SUM|AVERAGE|COUNT|MIN|MAX)\([A-T](?:[1-9]|[1-4][0-9]|50):[A-T](?:[1-9]|[1-4][0-9]|50)\)$/i.test(formula);
        result = supported ? `=${formula}` : (value !== "" ? result : `=${formula}`);
      }
      cells[col] = result;
    }
    rows.push(cells);
  }
  const text = rows.map((row) => row.map((v) => String(v ?? "")).join("\t").replace(/\t+$/, "")).join("\n").replace(/\n+$/, "");
  return { kind: "spreadsheet", title: sheetEntry.attrs.name || "Imported spreadsheet", text, warnings: [OFFICE_WARNING, "Only the first worksheet is imported; formulas are shown as text with cached values when available."] };
}

async function importDocx(bytes) {
  const archive = decodeArchive(bytes, "docx");
  if (!archive["word/document.xml"]) throw new Error("This DOCX has no readable document body. Re-save it as a standard .docx file and try again.");
  validateXml(strFromU8(archive["word/document.xml"]), "DOCX document body");
  try {
    const mammoth = await import("mammoth");
    const arrayBuffer = bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength);
    // extractRawText reads content only; never injects imported HTML into the application.
    const input = typeof window === "undefined" ? { buffer: bytes } : { arrayBuffer };
    const result = await mammoth.extractRawText(input);
    return { kind: "document", title: "Imported document", text: String(result.value || "").replace(/\r?\n\r?\n/g, "\n").replace(/\n+$/, ""), warnings: [OFFICE_WARNING, ...(result.messages || []).map((message) => message.message)] };
  } catch (error) {
    if (error.message?.includes("password") || error.message?.includes("encrypted")) throw new Error("This DOCX is encrypted. Remove its password and try again.");
    if (error.message?.includes("DOCX")) throw error;
    throw new Error("Unable to read this DOCX. It may be malformed or encrypted; verify it opens locally and save an unencrypted .docx copy.");
  }
}

function importPptx(bytes) {
  const archive = decodeArchive(bytes, "pptx");
  const presentation = archiveText(archive, "ppt/presentation.xml");
  const rels = archiveText(archive, "ppt/_rels/presentation.xml.rels");
  if (!presentation || !rels) throw new Error("This PPTX has no readable presentation metadata. Re-save it as a standard .pptx file and try again.");
  const slideRels = new Map();
  for (const relation of xmlBlocks(rels, "Relationship")) {
    if (/\/slide$/.test(relation.attrs.Type || "")) {
      if (relation.attrs.TargetMode === "External") continue;
      slideRels.set(relation.attrs.Id, relation.attrs.Target);
    }
  }
  const orderedIds = xmlBlocks(presentation, "sldId").map((slide) => slide.attrs["r:id"] || slide.attrs.id).filter(Boolean);
  const slides = [];
  for (const [index, id] of orderedIds.entries()) {
    const target = slideRels.get(id);
    if (!target) continue;
    const path = normalizePackagePath(target.startsWith("/") ? target : `ppt/${target}`);
    const xml = archiveText(archive, path);
    if (!xml) continue;
    const paragraphs = xmlBlocks(xml, "p").map((paragraph) => xmlTextValues(paragraph.body, "t").join("")).filter((value) => value.trim());
    slides.push(`Slide ${index + 1}\n${paragraphs.join("\n")}`);
  }
  if (!slides.length) throw new Error("No readable slide text was found in this PPTX.");
  return { kind: "presentation", title: "Imported presentation", text: slides.join("\n\n"), warnings: [OFFICE_WARNING, "Only slide text is imported; speaker notes, charts, and embedded objects are omitted."] };
}

async function importPdf(bytes) {
  try {
    const pdfjs = await import("pdfjs-dist/legacy/build/pdf.mjs");
    const loadingTask = pdfjs.getDocument({ data: bytes.slice(), isEvalSupported: false, useWorkerFetch: false, disableAutoFetch: true, disableStream: true });
    const pdf = await loadingTask.promise;
    const pages = [];
    for (let number = 1; number <= pdf.numPages; number += 1) {
      const page = await pdf.getPage(number);
      const content = await page.getTextContent();
      const lineItems = [];
      let lastY = null;
      for (const item of content.items) {
        if (!item.str) continue;
        const y = item.transform?.[5];
        if (lastY !== null && y !== undefined && Math.abs(y - lastY) > 2) lineItems.push("\n");
        lineItems.push(item.str);
        if (item.hasEOL) lineItems.push("\n");
        lastY = y ?? lastY;
      }
      pages.push(lineItems.join("").trim());
    }
    return { kind: "pdf", title: "Imported PDF", text: pages.map((text, index) => `Page ${index + 1}\n${text}`).join("\n\n"), warnings: [PDF_WARNING] };
  } catch (error) {
    const message = String(error?.message || "");
    if (/password|encrypted/i.test(message) || error?.name === "PasswordException") throw new Error("This PDF is password-protected. Remove the password using a trusted local PDF tool and try again.");
    throw new Error("Unable to extract text from this PDF. It may be malformed, encrypted, or image-only; verify it opens locally and use OCR for scanned pages.");
  }
}

/** Import supported file bytes into content-only editor text. */
export async function importFileBytes(filename, inputBytes) {
  const bytes = bytesOf(inputBytes);
  const ext = extension(filename);
  const title = String(filename || "Untitled").replace(/\\/g, "/").split("/").pop().replace(/\.[^.]*$/, "") || "Untitled";
  if (["txt", "md", "csv", "json", "log"].includes(ext)) {
    return { kind: "text", title, text: decodeText(bytes), warnings: [] };
  }
  if (ext === "docx") return { ...(await importDocx(bytes)), title };
  if (ext === "xlsx") return { ...importXlsx(bytes), title };
  if (ext === "pptx") return { ...importPptx(bytes), title };
  if (ext === "pdf") return { ...(await importPdf(bytes)), title };
  throw new Error(`Unsupported file type .${ext || "(no extension)"}. Choose TXT, MD, CSV, JSON, LOG, DOCX, XLSX, PPTX, or PDF.`);
}

function tabularRows(text) {
  const lines = String(text ?? "").replace(/\r\n?/g, "\n").split("\n");
  return lines.map((line) => line.split("\t").map((cell) => {
    const formula = cell.match(/^=(SUM|AVERAGE|COUNT|MIN|MAX)\([A-T](?:[1-9]|[1-4][0-9]|50):[A-T](?:[1-9]|[1-4][0-9]|50)\)$/i);
    return formula ? { formula: cell.slice(1) } : cell;
  }));
}

function docxBytes(text) {
  const paragraphs = String(text ?? "").split(/\r?\n/).map((line) => `<w:p><w:r><w:t xml:space="preserve">${xmlEscape(line)}</w:t></w:r></w:p>`).join("");
  const files = {
    "[Content_Types].xml": `<?xml version="1.0" encoding="UTF-8" standalone="yes"?><Types xmlns="${CONTENT_TYPES_NS}"><Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/><Default Extension="xml" ContentType="application/xml"/><Override PartName="/word/document.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.document.main+xml"/></Types>`,
    "_rels/.rels": `<?xml version="1.0" encoding="UTF-8" standalone="yes"?><Relationships xmlns="${REL_NS}"><Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="word/document.xml"/></Relationships>`,
    "word/document.xml": `<?xml version="1.0" encoding="UTF-8" standalone="yes"?><w:document xmlns:w="${DOCUMENT_NS}"><w:body>${paragraphs}<w:sectPr><w:pgSz w:w="12240" w:h="15840"/><w:pgMar w:top="1440" w:right="1440" w:bottom="1440" w:left="1440"/></w:sectPr></w:body></w:document>`,
  };
  return zipSync(Object.fromEntries(Object.entries(files).map(([path, value]) => [path, strToU8(value)])), { level: 6 });
}

function pptxBytes(text) {
  const source = String(text ?? "");
  const lines = source.split(/\r?\n/);
  const slideStarts = [];
  for (let index = 0; index < lines.length; index += 1) {
    if (/^Slide\s+\d+\s*$/i.test(lines[index].trim())) slideStarts.push(index);
  }
  const slideTexts = slideStarts.length
    ? slideStarts.map((start, index) => lines.slice(start + 1, slideStarts[index + 1] ?? lines.length).join("\n").trim())
    : source.split(/\n\s*---\s*\n/);
  const slideIds = slideTexts.map((_, index) => `<p:sldId id="${256 + index}" r:id="rId${index + 2}"/>`).join("");
  const slideOverrides = slideTexts.map((_, index) => `<Override PartName="/ppt/slides/slide${index + 1}.xml" ContentType="application/vnd.openxmlformats-officedocument.presentationml.slide+xml"/>`).join("");
  const slides = {};
  const slideRelations = {};
  slideTexts.forEach((slide, index) => {
    const paragraphs = slide.split(/\r?\n/).map((line) => `<a:p><a:r><a:rPr lang="en-US"/><a:t xml:space="preserve">${xmlEscape(line)}</a:t></a:r><a:endParaRPr lang="en-US"/></a:p>`).join("");
    slides[`ppt/slides/slide${index + 1}.xml`] = strToU8(`<?xml version="1.0" encoding="UTF-8" standalone="yes"?><p:sld xmlns:a="${DRAWING_NS}" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships" xmlns:p="${PRESENTATION_NS}"><p:cSld><p:spTree><p:nvGrpSpPr><p:cNvPr id="1" name=""/><p:cNvGrpSpPr/><p:nvPr/></p:nvGrpSpPr><p:grpSpPr/><p:sp><p:nvSpPr><p:cNvPr id="2" name="Content"/><p:cNvSpPr/><p:nvPr/></p:nvSpPr><p:spPr/><p:txBody><a:bodyPr/><a:lstStyle/>${paragraphs}</p:txBody></p:sp></p:spTree></p:cSld><p:clrMapOvr><a:masterClrMapping/></p:clrMapOvr></p:sld>`);
    slideRelations[`ppt/slides/_rels/slide${index + 1}.xml.rels`] = strToU8(`<?xml version="1.0" encoding="UTF-8" standalone="yes"?><Relationships xmlns="${REL_NS}"><Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/slideLayout" Target="../slideLayouts/slideLayout1.xml"/></Relationships>`);
  });
  const files = {
    "[Content_Types].xml": strToU8(`<?xml version="1.0" encoding="UTF-8" standalone="yes"?><Types xmlns="${CONTENT_TYPES_NS}"><Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/><Default Extension="xml" ContentType="application/xml"/><Override PartName="/ppt/presentation.xml" ContentType="application/vnd.openxmlformats-officedocument.presentationml.presentation.main+xml"/><Override PartName="/ppt/slideMasters/slideMaster1.xml" ContentType="application/vnd.openxmlformats-officedocument.presentationml.slideMaster+xml"/><Override PartName="/ppt/slideLayouts/slideLayout1.xml" ContentType="application/vnd.openxmlformats-officedocument.presentationml.slideLayout+xml"/><Override PartName="/ppt/theme/theme1.xml" ContentType="application/vnd.openxmlformats-officedocument.theme+xml"/>${slideOverrides}</Types>`),
    "_rels/.rels": strToU8(`<?xml version="1.0" encoding="UTF-8" standalone="yes"?><Relationships xmlns="${REL_NS}"><Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="ppt/presentation.xml"/></Relationships>`),
    "ppt/presentation.xml": strToU8(`<?xml version="1.0" encoding="UTF-8" standalone="yes"?><p:presentation xmlns:a="${DRAWING_NS}" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships" xmlns:p="${PRESENTATION_NS}"><p:sldIdLst>${slideIds}</p:sldIdLst><p:sldSz cx="9144000" cy="5143500" type="wide"/><p:notesSz cx="6858000" cy="9144000"/></p:presentation>`),
    "ppt/_rels/presentation.xml.rels": strToU8(`<?xml version="1.0" encoding="UTF-8" standalone="yes"?><Relationships xmlns="${REL_NS}"><Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/slideMaster" Target="slideMasters/slideMaster1.xml"/>${slideTexts.map((_, index) => `<Relationship Id="rId${index + 2}" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/slide" Target="slides/slide${index + 1}.xml"/>`).join("")}</Relationships>`),
    "ppt/slideMasters/slideMaster1.xml": strToU8(`<?xml version="1.0" encoding="UTF-8" standalone="yes"?><p:sldMaster xmlns:a="${DRAWING_NS}" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships" xmlns:p="${PRESENTATION_NS}"><p:cSld><p:spTree><p:nvGrpSpPr><p:cNvPr id="1" name=""/><p:cNvGrpSpPr/><p:nvPr/></p:nvGrpSpPr><p:grpSpPr/></p:spTree></p:cSld><p:clrMap accent1="accent1" accent2="accent2" bg1="lt1" bg2="lt2" tx1="dk1" tx2="dk2" hlink="hlink" folHlink="folHlink"/><p:sldLayoutIdLst><p:sldLayoutId id="1" r:id="rId1"/></p:sldLayoutIdLst><p:txStyles><p:titleStyle/><p:bodyStyle/><p:otherStyle/></p:txStyles></p:sldMaster>`),
    "ppt/slideMasters/_rels/slideMaster1.xml.rels": strToU8(`<?xml version="1.0" encoding="UTF-8" standalone="yes"?><Relationships xmlns="${REL_NS}"><Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/slideLayout" Target="../slideLayouts/slideLayout1.xml"/><Relationship Id="rId2" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/theme" Target="../theme/theme1.xml"/></Relationships>`),
    "ppt/slideLayouts/slideLayout1.xml": strToU8(`<?xml version="1.0" encoding="UTF-8" standalone="yes"?><p:sldLayout xmlns:a="${DRAWING_NS}" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships" xmlns:p="${PRESENTATION_NS}" type="blank"><p:cSld name="Blank"><p:spTree><p:nvGrpSpPr><p:cNvPr id="1" name=""/><p:cNvGrpSpPr/><p:nvPr/></p:nvGrpSpPr><p:grpSpPr/></p:spTree></p:cSld><p:clrMapOvr><a:masterClrMapping/></p:clrMapOvr></p:sldLayout>`),
    "ppt/slideLayouts/_rels/slideLayout1.xml.rels": strToU8(`<?xml version="1.0" encoding="UTF-8" standalone="yes"?><Relationships xmlns="${REL_NS}"><Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/slideMaster" Target="../slideMasters/slideMaster1.xml"/></Relationships>`),
    "ppt/theme/theme1.xml": strToU8(`<?xml version="1.0" encoding="UTF-8" standalone="yes"?><a:theme xmlns:a="${DRAWING_NS}" name="Office Theme"><a:themeElements><a:clrScheme name="Office"><a:dk1><a:srgbClr val="000000"/></a:dk1><a:lt1><a:srgbClr val="FFFFFF"/></a:lt1><a:dk2><a:srgbClr val="44546A"/></a:dk2><a:lt2><a:srgbClr val="E7E6E6"/></a:lt2><a:accent1><a:srgbClr val="4472C4"/></a:accent1><a:accent2><a:srgbClr val="ED7D31"/></a:accent2><a:accent3><a:srgbClr val="A5A5A5"/></a:accent3><a:accent4><a:srgbClr val="FFC000"/></a:accent4><a:accent5><a:srgbClr val="5B9BD5"/></a:accent5><a:accent6><a:srgbClr val="70AD47"/></a:accent6><a:hlink><a:srgbClr val="0563C1"/></a:hlink><a:folHlink><a:srgbClr val="954F72"/></a:folHlink></a:clrScheme><a:fontScheme name="Office"><a:majorFont><a:latin typeface="Aptos Display"/><a:ea typeface=""/><a:cs typeface=""/></a:majorFont><a:minorFont><a:latin typeface="Aptos"/><a:ea typeface=""/><a:cs typeface=""/></a:minorFont></a:fontScheme><a:fmtScheme name="Office"><a:fillStyleLst><a:solidFill><a:schemeClr val="phClr"/></a:solidFill></a:fillStyleLst><a:lnStyleLst><a:ln w="6350"><a:solidFill><a:schemeClr val="phClr"/></a:solidFill><a:prstDash val="solid"/></a:ln></a:lnStyleLst><a:effectStyleLst><a:effectStyle><a:effectLst/></a:effectStyle></a:effectStyleLst><a:bgFillStyleLst><a:solidFill><a:schemeClr val="phClr"/></a:solidFill></a:bgFillStyleLst></a:fmtScheme></a:themeElements></a:theme>`),
    ...slides,
    ...slideRelations,
  };
  return zipSync(files, { level: 6 });
}

async function pdfBytes(text) {
  try {
    const { jsPDF } = await import("jspdf");
    const pdf = new jsPDF({ unit: "pt", format: "a4" });
    const margin = 48;
    const width = pdf.internal.pageSize.getWidth() - margin * 2;
    const height = pdf.internal.pageSize.getHeight() - margin * 2;
    const lines = pdf.splitTextToSize(String(text ?? ""), width);
    let y = margin;
    for (const line of lines) {
      if (y > height) { pdf.addPage(); y = margin; }
      pdf.text(line, margin, y);
      y += 15;
    }
    return new Uint8Array(pdf.output("arraybuffer"));
  } catch {
    throw new Error("PDF export failed. Ensure the text is valid and try again.");
  }
}

/** Export editor text to a content-only file. `format` is the target extension (with or without a dot). */
export async function exportFileBytes(filename, kind, text, format) {
  const requestedFormat = String(format || extension(filename)).replace(/^\./, "").toLowerCase();
  const target = requestedFormat === "source" ? extension(filename) : requestedFormat;
  let bytes;
  let mimeType;
  if (["txt", "md", "csv", "json", "log"].includes(target)) {
    bytes = strToU8(String(text ?? ""));
    mimeType = target === "json" ? "application/json;charset=utf-8" : target === "csv" ? "text/csv;charset=utf-8" : target === "md" ? "text/markdown;charset=utf-8" : "text/plain;charset=utf-8";
  } else if (target === "docx") {
    bytes = docxBytes(text);
    mimeType = "application/vnd.openxmlformats-officedocument.wordprocessingml.document";
  } else if (target === "xlsx") {
    const rows = tabularRows(text);
    bytes = createXlsxBytes(rows, String(filename || "Sheet").replace(/\.[^.]*$/, ""));
    mimeType = "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet";
  } else if (target === "pptx") {
    bytes = pptxBytes(text);
    mimeType = "application/vnd.openxmlformats-officedocument.presentationml.presentation";
  } else if (target === "pdf") {
    bytes = await pdfBytes(text);
    mimeType = "application/pdf";
  } else {
    throw new Error(`Unsupported export format .${target || "(none)"}. Choose TXT, MD, CSV, JSON, LOG, DOCX, XLSX, PPTX, or PDF.`);
  }
  return { bytes, filename: safeFilename(filename, target), mimeType };
}
