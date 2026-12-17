import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { createNeonSnapshotLayer } from '../src/persistence/neonSnapshot.js';

// Tiny in-memory stand-in for the Neon tables, matching the exact queries the layer sends.
function fakeStore() {
  const s = { meta: { id:1, generation:0, db_sha256:null }, blobs: new Map(), vmeta: new Map(), vblobs: new Map(), fail:false };
  const clone = () => structuredClone({ meta:s.meta, blobs:[...s.blobs], vmeta:[...s.vmeta], vblobs:[...s.vblobs] });
  const pool = { async connect() {
    let backup = null;
    return {
      release(){},
      async query(sql, p = []) {
        if (s.fail) throw new Error('connection refused');
        const q = sql.replace(/\s+/g,' ').trim();
        if (q.startsWith('BEGIN')) { backup = clone(); return {rows:[]}; }
        if (q === 'COMMIT') { backup = null; return {rows:[]}; }
        if (q === 'ROLLBACK') { if (backup){ s.meta=backup.meta; s.blobs=new Map(backup.blobs); s.vmeta=new Map(backup.vmeta); s.vblobs=new Map(backup.vblobs);} return {rows:[]}; }
        if (q.startsWith('CREATE TABLE')) return {rows:[]};
        if (q.startsWith('SELECT * FROM snapshot_meta')) return {rows:[{...s.meta}]};
        if (q.startsWith('SELECT chunk_index,data FROM snapshot_blobs')) return {rows:[...s.blobs].filter(([k])=>k.startsWith(p[0]+':')).sort().map(([k,v])=>({chunk_index:+k.split(':')[1],data:v}))};
        if (q.startsWith('SELECT * FROM snapshot_vault_meta')) return {rows:[...s.vmeta.values()]};
        if (q.startsWith('SELECT chunk_index,data FROM snapshot_vault_blobs')) return {rows:[...s.vblobs].filter(([k])=>k.startsWith(p[0]+'|')).map(([k,v])=>({chunk_index:+k.split('|')[1],data:v}))};
        if (q.startsWith('SELECT source_sha256')) { const m=s.vmeta.get(p[0]); return {rows:m?[{source_sha256:m.source_sha256}]:[]}; }
        if (q.startsWith('INSERT INTO snapshot_vault_meta')) { s.vmeta.set(p[0],{storage_key:p[0],ciphertext_sha256:p[1],nonce:p[2],auth_tag:p[3],original_bytes:p[4],generation:p[5],source_sha256:p[6]}); return {rows:[]}; }
        if (q.startsWith('DELETE FROM snapshot_vault_blobs')) { for (const k of [...s.vblobs.keys()]) if (k.startsWith(p[0]+'|')) s.vblobs.delete(k); return {rows:[]}; }
        if (q.startsWith('INSERT INTO snapshot_vault_blobs')) { s.vblobs.set(p[0]+'|'+p[1],p[2]); return {rows:[]}; }
        if (q.startsWith('DELETE FROM snapshot_blobs')) { for (const k of [...s.blobs.keys()]) if (k.startsWith(p[0]+':')) s.blobs.delete(k); return {rows:[]}; }
        if (q.startsWith('INSERT INTO snapshot_blobs')) { s.blobs.set(p[0]+':'+p[1],p[2]); return {rows:[]}; }
        if (q.startsWith('SELECT COALESCE(SUM')) { const v=[...s.vmeta.values()]; return {rows:[{bytes:v.reduce((a,b)=>a+Number(b.original_bytes),0),files:v.length}]}; }
        if (q.startsWith('UPDATE snapshot_meta')) { Object.assign(s.meta,{generation:p[0],db_sha256:p[1],db_nonce:p[2],db_tag:p[3],db_bytes:p[4],vault_bytes:p[5],snapshot_bytes:p[6]}); return {rows:[]}; }
        throw new Error('fake pool: unhandled query: '+q.slice(0,80));
      } }; }, async end(){} };
  return { s, poolFactory: async () => pool };
}
const KEY = 'ab'.repeat(32);
function mkdir(){ return fs.mkdtempSync(path.join(os.tmpdir(),'snap-')); }
function makeLayer(dir, store, extra={}) {
  return createNeonSnapshotLayer({ databaseUrl:'postgres://fake', encryptionKeyHex:KEY, dataDir:dir, dbPath:path.join(dir,'studio.sqlite'),
    poolFactory:store.poolFactory, debounceMs:20, retries:1, logger:{error(){}}, ...extra });
}

test('full round trip: db rows and a vault file survive a wiped disk', async () => {
  const store = fakeStore();
  // server 1
  const d1 = mkdir(); const l1 = makeLayer(d1, store);
  assert.equal((await l1.restore()).restored, false);          // empty Neon, confirmed
  const db1 = new DatabaseSync(path.join(d1,'studio.sqlite'));
  db1.exec('PRAGMA journal_mode=WAL; CREATE TABLE users(id INTEGER, name TEXT); INSERT INTO users VALUES (1,\'Keerthi\');');
  fs.mkdirSync(path.join(d1,'vault/ws1'),{recursive:true});
  fs.writeFileSync(path.join(d1,'vault/ws1/file1.bin'), Buffer.from('encrypted-file-bytes'));
  l1.attachDatabase(db1);
  l1.markDirty();
  await l1.flush();
  assert.equal(l1.getStatus().generation, 1);
  db1.exec("INSERT INTO users VALUES (2,'Ravi')");           // later edit, still in WAL
  l1.markDirty(); await l1.flush(); assert.equal(l1.getStatus().generation, 2);
  db1.close(); await l1.close();
  // server 2 on a brand-new empty disk
  const d2 = mkdir(); const l2 = makeLayer(d2, store);
  const res = await l2.restore();
  assert.equal(res.restored, true); assert.equal(res.vaultFiles, 1);
  const db2 = new DatabaseSync(path.join(d2,'studio.sqlite'));
  assert.deepEqual(db2.prepare('SELECT name FROM users ORDER BY id').all().map(x=>x.name), ['Keerthi','Ravi']);
  assert.equal(fs.readFileSync(path.join(d2,'vault/ws1/file1.bin')).toString(), 'encrypted-file-bytes');
  db2.close();
});

test('restore failure: nothing is uploaded and an empty db cannot overwrite Neon', async () => {
  const store = fakeStore(); store.s.fail = true;
  const d = mkdir(); const l = makeLayer(d, store);
  const out = await l.restore();
  assert.ok(out.error);
  const db = new DatabaseSync(path.join(d,'studio.sqlite')); db.exec('CREATE TABLE t(x)');
  l.attachDatabase(db);
  store.s.fail = false;
  await assert.rejects(() => l._takeSnapshot(), /before Neon restore has succeeded/);
  assert.equal(store.s.meta.generation, 0);
  db.close();
});

test('stale server is refused when Neon moved on', async () => {
  const store = fakeStore();
  const d1 = mkdir(), d2 = mkdir();
  const a = makeLayer(d1, store), b = makeLayer(d2, store);
  await a.restore(); await b.restore();
  const dbA = new DatabaseSync(path.join(d1,'studio.sqlite')); dbA.exec('CREATE TABLE t(x)'); a.attachDatabase(dbA);
  const dbB = new DatabaseSync(path.join(d2,'studio.sqlite')); dbB.exec('CREATE TABLE t(x)'); b.attachDatabase(dbB);
  await a._takeSnapshot();
  await assert.rejects(() => b._takeSnapshot(), /generation changed/);
  dbA.close(); dbB.close();
});
