import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { fixture } from './helpers.mjs';

const cli = fileURLToPath(new URL('../src/cli.mjs', import.meta.url));
const execute = (args, env) => spawnSync(process.execPath, [cli, ...args], { encoding: 'utf8', env: { ...process.env, ...env }, timeout: 10000 });

test('CLI 離線 help、status、export；缺少憑證不發起連線、不列出密鑰', t => {
  const f = fixture(t);
  const env = { DB_PATH: f.file, TELEGRAM_BOT_TOKEN: '', TELEGRAM_ALLOWED_USER_ID: '', NOTION_TOKEN: '', NOTION_DATA_SOURCE_ID: '' };
  assert.equal(execute(['help'], env).status, 0);
  const status = execute(['status'], env);
  assert.equal(status.status, 0); assert.deepEqual(JSON.parse(status.stdout).counts, []);
  const exported = execute(['export', join(dirname(f.file), 'cli-export.json')], env);
  assert.equal(exported.status, 0);
  const failure = execute(['check'], env);
  assert.equal(failure.status, 1); assert.match(failure.stderr, /missing_TELEGRAM_BOT_TOKEN/);
  const badOwner = execute(['run'], { ...env, TELEGRAM_BOT_TOKEN: 'FAKE_SECRET_DO_NOT_PRINT', TELEGRAM_ALLOWED_USER_ID: '*', NOTION_TOKEN: 'FAKE_NOTION_DO_NOT_PRINT', NOTION_DATA_SOURCE_ID: 'fake' });
  assert.equal(badOwner.status, 1); assert.ok(!badOwner.stderr.includes('FAKE_SECRET')); assert.ok(!badOwner.stderr.includes('FAKE_NOTION'));
  assert.equal(execute(['unknown'], env).status, 1);
});
