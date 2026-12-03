import { lstatSync, readFileSync, writeFileSync, renameSync, unlinkSync } from 'node:fs';
import { randomUUID } from 'node:crypto';

const states = new Set(['starting', 'running', 'stopping', 'stopped', 'failed']);
const uuid = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/iu;
const stamp = () => new Date().toISOString();

function readJson(path) {
  try {
    const stat = lstatSync(path);
    if (!stat.isFile() || stat.isSymbolicLink() || stat.size > 4096) throw new Error('invalid_control');
    return JSON.parse(readFileSync(path, 'utf8'));
  } catch (error) {
    if (error.code === 'ENOENT') return null;
    throw new Error('invalid_control');
  }
}

function atomicJson(path, value) {
  const temporary = `${path}.${randomUUID()}.tmp`;
  try {
    writeFileSync(temporary, JSON.stringify(value), { flag: 'wx', mode: 0o600 });
    renameSync(temporary, path);
  } finally {
    try { unlinkSync(temporary); } catch (error) { if (error.code !== 'ENOENT') throw error; }
  }
}

export function readControl(databasePath) {
  const value = readJson(databasePath + '.control.json');
  if (value === null) return null;
  if (value.version !== 1 || !uuid.test(value.runId) || !Number.isSafeInteger(value.pid) || value.pid <= 0 ||
      !states.has(value.state) || !Number.isFinite(Date.parse(value.startedAt)) || !Number.isFinite(Date.parse(value.updatedAt))) {
    throw new Error('invalid_control');
  }
  // Return an allowlisted shape, never arbitrary file contents.
  return { version: 1, runId: value.runId, pid: value.pid, startedAt: value.startedAt, state: value.state, updatedAt: value.updatedAt };
}

export function processState(pid) {
  try { process.kill(pid, 0); return 'alive'; }
  catch (error) { return error.code === 'ESRCH' ? 'absent' : 'unknown'; }
}

export function requestStop(databasePath, probe = processState) {
  const control = readControl(databasePath);
  if (!control) return { requested: false, state: 'not_running' };
  if (['stopped', 'failed'].includes(control.state)) return { requested: false, state: control.state };
  const state = probe(control.pid);
  if (state === 'absent') return { requested: false, state: 'not_running' };
  if (state !== 'alive') throw new Error('process_state_unknown');
  atomicJson(databasePath + '.stop.json', { version: 1, runId: control.runId, requestedAt: stamp() });
  return { requested: true, runId: control.runId, pid: control.pid };
}

// Call only while holding the database lock. A stop request is bound to one run,
// so an old request cannot accidentally stop a newly restarted process.
export async function withManagedControl(databasePath, action, { intervalMs = 500 } = {}) {
  const controller = new AbortController();
  let control = { version: 1, runId: randomUUID(), pid: process.pid, startedAt: stamp(), state: 'starting', updatedAt: stamp() };
  const persist = state => {
    control = { ...control, state, updatedAt: stamp() };
    atomicJson(databasePath + '.control.json', control);
  };
  persist('starting');
  let controlError = false;
  const stop = () => {
    if (controller.signal.aborted) return;
    controller.abort();
    try { persist('stopping'); } catch { controlError = true; }
  };
  const timer = setInterval(() => {
    try {
      const request = readJson(databasePath + '.stop.json');
      if (request && request.version === 1 && request.runId === control.runId) stop();
    } catch { controlError = true; stop(); }
  }, intervalMs);
  timer.unref();
  process.once('SIGINT', stop);
  process.once('SIGTERM', stop);
  try {
    const result = await action(controller.signal, () => { if (!controller.signal.aborted) persist('running'); });
    if (controlError) throw new Error('invalid_control');
    persist('stopped');
    return result;
  } catch (error) {
    try { persist('failed'); } catch { /* Do not replace the original sanitized error. */ }
    throw error;
  } finally {
    clearInterval(timer);
    process.off('SIGINT', stop);
    process.off('SIGTERM', stop);
  }
}
