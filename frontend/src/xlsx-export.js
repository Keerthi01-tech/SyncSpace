import { strToU8, zipSync } from "fflate";

const MAX_ROWS = 50;
const MAX_COLUMNS = 20;
const XML_NAMESPACE = "http://schemas.openxmlformats.org/spreadsheetml/2006/main";

function xmlText(value) {
  return String(value ?? "")
    .replace(/[\u0000-\u0008\u000B\u000C\u000E-\u001F]/g, "")
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&apos;");
}

function columnName(index) {
  let value = index + 1;
  let name = "";
  while (value > 0) {
    value -= 1;
    name = String.fromCharCode(65 + (value % 26)) + name;
    value = Math.floor(value / 26);
  }
  return name;
}

function cellXml(address, value) {
  if (value === null || value === undefined || value === "") return `<c r="${address}"/>`;
  if (typeof value === "number" && Number.isFinite(value)) {
    return `<c r="${address}"><v>${value}</v></c>`;
  }
  if (typeof value === "object" && typeof value.formula === "string") {
    const formula = value.formula.replace(/^=/, "");
    if (!/^(SUM|AVERAGE|COUNT|MIN|MAX)\([A-T](?:[1-9]|[1-4][0-9]|50):[A-T](?:[1-9]|[1-4][0-9]|50)\)$/i.test(formula)) {
      throw new Error(`Unsupported formula in XLSX export at ${address}.`);
    }
    const result = value.result ?? "";
    const resultIsNumber = typeof result === "number" && Number.isFinite(result);
    return `<c r="${address}"${resultIsNumber ? "" : " t=\"str\""}><f>${xmlText(formula)}</f><v>${xmlText(result)}</v></c>`;
  }
  const text = xmlText(value);
  return `<c r="${address}" t="inlineStr"><is><t xml:space="preserve">${text}</t></is></c>`;
}

/** Build a minimal Open XML workbook without a heavy spreadsheet dependency. */
export function createXlsxBytes(rows, sheetName = "Sheet 1") {
  if (!Array.isArray(rows) || rows.length > MAX_ROWS || rows.some((row) => !Array.isArray(row) || row.length > MAX_COLUMNS)) {
    throw new Error(`The sheet export is limited to ${MAX_ROWS} rows by ${MAX_COLUMNS} columns.`);
  }
  const safeName = String(sheetName).replace(/[\\/*?:\[\]]/g, " ").slice(0, 31) || "Sheet 1";
  const rowXml = Array.from({ length: MAX_ROWS }, (_, rowIndex) => {
    const row = Array.isArray(rows[rowIndex]) ? rows[rowIndex] : [];
    const cells = Array.from({ length: MAX_COLUMNS }, (_, colIndex) => cellXml(`${columnName(colIndex)}${rowIndex + 1}`, row[colIndex]));
    return `<row r="${rowIndex + 1}">${cells.join("")}</row>`;
  }).join("");

  const files = {
    "[Content_Types].xml": strToU8(`<?xml version="1.0" encoding="UTF-8" standalone="yes"?><Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"><Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/><Default Extension="xml" ContentType="application/xml"/><Override PartName="/xl/workbook.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.sheet.main+xml"/><Override PartName="/xl/worksheets/sheet1.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.worksheet+xml"/></Types>`),
    "_rels/.rels": strToU8(`<?xml version="1.0" encoding="UTF-8" standalone="yes"?><Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="xl/workbook.xml"/></Relationships>`),
    "xl/workbook.xml": strToU8(`<?xml version="1.0" encoding="UTF-8" standalone="yes"?><workbook xmlns="${XML_NAMESPACE}" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships"><sheets><sheet name="${xmlText(safeName)}" sheetId="1" r:id="rId1"/></sheets></workbook>`),
    "xl/_rels/workbook.xml.rels": strToU8(`<?xml version="1.0" encoding="UTF-8" standalone="yes"?><Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/worksheet" Target="worksheets/sheet1.xml"/></Relationships>`),
    "xl/worksheets/sheet1.xml": strToU8(`<?xml version="1.0" encoding="UTF-8" standalone="yes"?><worksheet xmlns="${XML_NAMESPACE}"><dimension ref="A1:T50"/><sheetData>${rowXml}</sheetData></worksheet>`),
  };
  return zipSync(files, { level: 6 });
}
