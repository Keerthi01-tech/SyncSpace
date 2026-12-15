import * as Y from "yjs";

export function hashNumber(text) {
  let hash = 2166136261;
  for (let i = 0; i < text.length; i += 1) { hash ^= text.charCodeAt(i); hash = Math.imul(hash, 16777619); }
  return hash >>> 0;
}

// Moves a cursor position so it stays in the same place when a teammate types before it.
export function shiftIndex(delta, index) {
  let oldPos = 0;
  let shift = 0;
  for (const op of delta) {
    if (op.retain) oldPos += op.retain;
    else if (op.insert) { if (oldPos <= index) shift += String(op.insert).length; }
    else if (op.delete) {
      const end = oldPos + op.delete;
      if (end <= index) shift -= op.delete; else if (oldPos < index) shift -= index - oldPos;
      oldPos = end;
    }
  }
  return Math.max(0, index + shift);
}

// Everyone who opens a file first makes the same starting text with the same hidden id,
// so two people opening together never end up with the text twice.
export function seedText(doc, fileId, text, origin) {
  const key = `file:${fileId}:content`;
  const target = doc.getText(key);
  if (!text || target.length > 0) return false;
  const seedDoc = new Y.Doc();
  seedDoc.clientID = (hashNumber(`seed:${fileId}`) % 4294967000) + 1;
  seedDoc.getText(key).insert(0, text);
  Y.applyUpdate(doc, Y.encodeStateAsUpdate(seedDoc), origin);
  seedDoc.destroy();
  return true;
}
