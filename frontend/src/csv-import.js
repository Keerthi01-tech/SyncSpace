const MAX_ROWS = 50;
const MAX_COLUMNS = 20;

function parseCsvRows(source) {
  const text = String(source ?? "").replace(/^\uFEFF/, "");
  if (!text.length) return [];
  const rows = [];
  let row = [];
  let field = "";
  let quoted = false;

  for (let index = 0; index < text.length; index += 1) {
    const character = text[index];
    if (quoted) {
      if (character === '"' && text[index + 1] === '"') {
        field += '"';
        index += 1;
      } else if (character === '"') {
        quoted = false;
      } else {
        field += character;
      }
      continue;
    }
    if (character === '"' && field === "") {
      quoted = true;
    } else if (character === ",") {
      row.push(field);
      field = "";
    } else if (character === "\n" || character === "\r") {
      if (character === "\r" && text[index + 1] === "\n") index += 1;
      row.push(field);
      rows.push(row);
      row = [];
      field = "";
    } else {
      field += character;
    }
  }
  if (quoted) throw new Error("The CSV file has an unclosed quoted field.");
  if (field.length || row.length) {
    row.push(field);
    rows.push(row);
  }
  return rows;
}

function isCollabSpaceExport(rows) {
  if (rows.length !== MAX_ROWS + 1 || rows[0]?.length !== MAX_COLUMNS + 1 || rows[0][0] !== "") return false;
  for (let col = 0; col < MAX_COLUMNS; col += 1) {
    if (rows[0][col + 1] !== String.fromCharCode(65 + col)) return false;
  }
  return rows.slice(1).every((row, index) => row.length === MAX_COLUMNS + 1 && row[0] === String(index + 1));
}

/** Parse CSV as cell text. Formula evaluation remains constrained by the sheet's existing formula engine. */
export function parseCsvForSheet(source) {
  let rows = parseCsvRows(source);
  if (!rows.length) throw new Error("The CSV file is empty.");
  const collabSpaceExport = isCollabSpaceExport(rows);
  if (collabSpaceExport) rows = rows.slice(1).map((row) => row.slice(1));
  if (rows.length > MAX_ROWS) throw new Error(`This sheet accepts at most ${MAX_ROWS} CSV rows.`);
  if (rows.some((row) => row.length > MAX_COLUMNS)) throw new Error(`This sheet accepts at most ${MAX_COLUMNS} CSV columns.`);
  return { rows, collabSpaceExport };
}
