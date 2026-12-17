import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs'; import os from 'node:os'; import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { createNeonSnapshotLayer } from '../src/persistence/neonSnapshot.js';
test('constant writes still produce a snapshot', async () => {
  let uploads = 0;
  const pool = { async connect(){ return { release(){}, async query(sql){ const q=sql.replace(/\s+/g,' ').trim();
    if (q.startsWith('SELECT * FROM snapshot_meta')) return {rows:[{generation:0,db_sha256:null}]};
    if (q.startsWith('UPDATE snapshot_meta')) uploads++;
    if (q.startsWith('SELECT COALESCE')) return {rows:[{bytes:0,files:0}]};
    return {rows:[]}; } }; }, async end(){} };
  const d = fs.mkdtempSync(path.join(os.tmpdir(),'st-'));
  const l = createNeonSnapshotLayer({ databaseUrl:'x', encryptionKeyHex:'ab'.repeat(32), dataDir:d, dbPath:path.join(d,'s.sqlite'),
    poolFactory: async()=>pool, debounceMs:50, maxWaitMs:200, retries:1, logger:{error(){}} });
  await l.restore();
  const db = new DatabaseSync(path.join(d,'s.sqlite')); db.exec('CREATE TABLE t(x)'); l.attachDatabase(db);
  const end = Date.now()+700; while (Date.now()<end) { l.markDirty(); await new Promise(r=>setTimeout(r,10)); }
  assert.ok(uploads >= 1, 'uploads during constant writes: '+uploads);
  db.close();
});
