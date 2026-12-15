import test from "node:test";
import assert from "node:assert/strict";
import * as Y from "yjs";
import { seedText, shiftIndex } from "../src/coedit-utils.js";

const key = "file:f1:content";
function sync(a, b) {
  Y.applyUpdate(b, Y.encodeStateAsUpdate(a));
  Y.applyUpdate(a, Y.encodeStateAsUpdate(b));
}

test("two people opening the same file at once do not duplicate the text", () => {
  const a = new Y.Doc(); const b = new Y.Doc();
  seedText(a, "f1", "Hello team", null);
  seedText(b, "f1", "Hello team", null);
  sync(a, b);
  assert.equal(a.getText(key).toString(), "Hello team");
  assert.equal(b.getText(key).toString(), "Hello team");
});

test("different files in one room do not clash", () => {
  const a = new Y.Doc(); const b = new Y.Doc();
  seedText(a, "f1", "one", null); seedText(a, "f2", "two", null);
  seedText(b, "f1", "one", null); seedText(b, "f2", "two", null);
  sync(a, b);
  assert.equal(a.getText("file:f1:content").toString(), "one");
  assert.equal(a.getText("file:f2:content").toString(), "two");
  assert.equal(b.getText("file:f2:content").toString(), "two");
});

test("two coworkers edit at the same time and both edits are kept", () => {
  const a = new Y.Doc(); const b = new Y.Doc();
  seedText(a, "f1", "Hello team", null); sync(a, b);
  a.getText(key).insert(0, "Hi! ");
  b.getText(key).insert(10, " Ready?");
  sync(a, b);
  assert.equal(a.getText(key).toString(), b.getText(key).toString());
  assert.equal(a.getText(key).toString(), "Hi! Hello team Ready?");
});

test("a cursor stays in place when a teammate types before it", () => {
  const doc = new Y.Doc(); const text = doc.getText(key); text.insert(0, "abcdef");
  let delta; text.observe((event) => { delta = event.delta; });
  text.insert(0, "XY");
  assert.equal(shiftIndex(delta, 3), 5);
  text.delete(0, 2);
  assert.equal(shiftIndex(delta, 5), 3);
});
