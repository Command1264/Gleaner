import { DatabaseSync, backup } from 'node:sqlite';
import { openSync, closeSync, lstatSync, existsSync, linkSync, unlinkSync } from 'node:fs';
import { randomUUID } from 'node:crypto';
import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';

export async function backupDatabase(source, destination) {
  source = resolve(source); destination = resolve(destination);
  if (source === destination || existsSync(destination)) throw new Error('backup_destination_exists');
  const stat = lstatSync(source);
  if (!stat.isFile() || stat.isSymbolicLink()) throw new Error('invalid_backup_source');
  // A crash or failed verification leaves a clearly incomplete artifact, never
  // a normal-looking finished snapshot. Publishing uses a no-overwrite link.
  const incomplete = `${destination}.incomplete-${randomUUID()}`;
  closeSync(openSync(incomplete, 'wx', 0o600));
  const database = new DatabaseSync(source, { readOnly: true });
  try { await backup(database, incomplete); }
  finally { database.close(); }
  const snapshot = new DatabaseSync(incomplete);
  try {
    // Make the verified snapshot a standalone file without WAL sidecars.
    snapshot.exec('PRAGMA journal_mode=DELETE');
    const integrity = snapshot.prepare('PRAGMA integrity_check').all();
    const foreignKeys = snapshot.prepare('PRAGMA foreign_key_check').all();
    if (integrity.length !== 1 || Object.values(integrity[0])[0] !== 'ok' || foreignKeys.length) throw new Error('backup_integrity_failed');
  } finally { snapshot.close(); }
  linkSync(incomplete, destination);
  unlinkSync(incomplete);
  return { backedUp: true, integrity: 'ok' };
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  try {
    if (process.argv.length !== 4) throw new Error('usage');
    console.log(JSON.stringify(await backupDatabase(process.argv[2], process.argv[3])));
  } catch {
    console.error('backup_failed');
    process.exitCode = 1;
  }
}
