import test from 'node:test';
import assert from 'node:assert/strict';
import { writeFileSync, readFileSync, existsSync, readdirSync } from 'node:fs';
import { dirname } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { fixture, update } from './helpers.mjs';
import { readControl, requestStop, withManagedControl, processState } from '../src/lifecycle.mjs';
import { backupDatabase } from '../src/backup.mjs';
import { DatabaseSync } from 'node:sqlite';

test('managed control starts, stops one run gracefully, preserves terminal evidence', async t => {
  const f = fixture(t);
  assert.equal(readControl(f.file), null);
  assert.deepEqual(requestStop(f.file), { requested: false, state: 'not_running' });
  let didFinish = false;
  await withManagedControl(f.file, async (signal, ready) => {
    assert.equal(readControl(f.file).state, 'starting');
    ready();
    assert.equal(readControl(f.file).state, 'running');
    const result = requestStop(f.file);
    assert.equal(result.requested, true);
    assert.equal(result.pid, process.pid);
    while (!signal.aborted) await sleep(5);
    assert.equal(readControl(f.file).state, 'stopping');
    // In-flight work completes before terminal status is written.
    await sleep(10); didFinish = true;
  }, { intervalMs: 5 });
  assert.equal(didFinish, true);
  assert.equal(readControl(f.file).state, 'stopped');
  assert.deepEqual(requestStop(f.file), { requested: false, state: 'stopped' });
});

test('old stop requests cannot stop a new run; failures leave sanitized state', async t => {
  const f = fixture(t);
  await withManagedControl(f.file, async () => { requestStop(f.file); });
  const prior = readControl(f.file).runId;
  await withManagedControl(f.file, async (signal, ready) => {
    ready(); await sleep(20);
    assert.equal(signal.aborted, false);
    assert.notEqual(readControl(f.file).runId, prior);
  }, { intervalMs: 5 });
  await assert.rejects(withManagedControl(f.file, async () => { throw new Error('FAKE_SECRET_NEVER_STORE'); }), /FAKE_SECRET/);
  assert.equal(readControl(f.file).state, 'failed');
  assert.equal(readFileSync(f.file + '.control.json', 'utf8').includes('FAKE_SECRET'), false);
});

test('malformed control or uncertain process status fails closed without terminating anything', async t => {
  const f = fixture(t);
  assert.equal(processState(process.pid), 'alive');
  assert.equal(processState(2147483647), 'absent');
  await withManagedControl(f.file, async () => {
    assert.throws(() => requestStop(f.file, () => 'unknown'), /process_state_unknown/);
    assert.deepEqual(requestStop(f.file, () => 'absent'), { requested: false, state: 'not_running' });
  });
  writeFileSync(f.file + '.control.json', '{');
  assert.throws(() => readControl(f.file), /invalid_control/);
  writeFileSync(f.file + '.control.json', JSON.stringify({ version: 1, runId: 'invalid', pid: -1, state: 'running' }));
  assert.throws(() => readControl(f.file), /invalid_control/);
  writeFileSync(f.file + '.control.json', 'x'.repeat(4097));
  assert.throws(() => requestStop(f.file), /invalid_control/);
});

test('bad stop request shuts down safely and never reports a successful run', async t => {
  const f = fixture(t);
  await assert.rejects(withManagedControl(f.file, async signal => {
    writeFileSync(f.file + '.stop.json', '{bad');
    while (!signal.aborted) await sleep(5);
  }, { intervalMs: 5 }), /invalid_control/);
  assert.equal(readControl(f.file).state, 'failed');
});

test('SQLite backup includes WAL data, validates integrity, refuses overwrite and retains source', async t => {
  const f = fixture(t);
  f.inbox.ingest(update(42));
  const target = f.file + '.snapshot.sqlite';
  assert.deepEqual(await backupDatabase(f.file, target), { backedUp: true, integrity: 'ok' });
  const snapshot = new DatabaseSync(target, { readOnly: true });
  try {
    assert.equal(snapshot.prepare('SELECT count(*) AS n FROM messages').get().n, 1);
    assert.equal(snapshot.prepare('SELECT count(*) AS n FROM events').get().n, 1);
  } finally { snapshot.close(); }
  assert.equal(f.store.events().length, 1);
  await assert.rejects(backupDatabase(f.file, target), /backup_destination_exists/);
  await assert.rejects(backupDatabase(f.file, f.file), /backup_destination_exists/);
  assert.ok(existsSync(target));
});

test('management commands and backup failures require no tokens and do not disclose paths or content', t => {
  const f = fixture(t);
  const env = { ...process.env, DB_PATH: f.file, TELEGRAM_BOT_TOKEN: '', NOTION_TOKEN: '', NOTION_DATA_SOURCE_ID: '', TELEGRAM_ALLOWED_USER_ID: '' };
  const cli = fileURLToPath(new URL('../src/cli.mjs', import.meta.url));
  for (const command of ['daemon-status', 'stop']) {
    const result = spawnSync(process.execPath, [cli, command], { env, encoding: 'utf8', timeout: 10000 });
    assert.equal(result.status, 0); assert.equal(JSON.parse(result.stdout).state, 'not_running');
  }
  const managed = spawnSync(process.execPath, [cli, 'run-managed'], { env, encoding: 'utf8', timeout: 10000 });
  assert.equal(managed.status, 1); assert.equal(readControl(f.file).state, 'failed');
  assert.equal(existsSync(f.file + '.lock'), false);
  const backupCli = fileURLToPath(new URL('../src/backup.mjs', import.meta.url));
  const bad = spawnSync(process.execPath, [backupCli, 'FAKE_PRIVATE_PATH', f.file], { encoding: 'utf8', timeout: 10000 });
  assert.equal(bad.status, 1); assert.match(bad.stderr, /backup_failed/); assert.equal(bad.stderr.includes('FAKE_PRIVATE_PATH'), false);
});

test('a rejected backup is visibly incomplete and cannot be mistaken for a restore candidate', async t => {
  const f = fixture(t);
  const source = f.file + '.invalid';
  const target = f.file + '.rejected.sqlite';
  writeFileSync(source, 'not a SQLite database');
  await assert.rejects(backupDatabase(source, target));
  assert.equal(existsSync(target), false);
  assert.ok(readdirSync(dirname(target)).some(name => name.includes('.rejected.sqlite.incomplete-')));
});
