import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

const MAX_RECENT = 50;
const METRICS = [
  'queue_wait_ms', 'upload_ms', 'send_rpc_ms', 'first_draft_ms', 'first_body_ms',
  'download_ms', 'total_ms', 'attachments_in', 'attachments_out',
  'live_updates', 'first_live_ms', 'last_live_ms', 'watch_wait_ms',
];
const FLAGS = ['stream', 'cancelled', 'choice_mapped', 'in_reply_to_matched', 'watch_ready'];
const STATUS = new Set(['ok', 'success', 'done', 'completed', 'cancelled', 'canceled', 'aborted', 'timeout', 'failed', 'error']);
const ERRORS = new Set(['timeout', 'cancelled', 'aborted', 'rpc_error', 'upload_error', 'download_error', 'bridge_error', 'internal_error']);

export function defaultLatencyPath(home = os.homedir()) {
  return process.env.ALMA_MUSE_LATENCY_PATH || path.join(home, '.config', 'alma-muse-plugin', 'latency.jsonl');
}

// A valid-looking identifier may still contain a pasted credential.
const SENSITIVE = /hatch_sess|cookie|authorization|bearer|token|secret|password|api[_-]?key|(?:^|[:_-])(?:sk-|gh[pousr]_|github_pat_|AKIA)/i;
function isIdentifier(value) {
  return typeof value === 'string' && /^[a-z0-9_-][a-z0-9_:-]{0,119}$/i.test(value) && !SENSITIVE.test(value);
}

// Never serialize the caller's object, error message, or any arbitrary text field.
function sanitize(raw) {
  const entry = { ts: new Date().toISOString() };
  const { stage, status, error } = raw;
  if (isIdentifier(stage) && /^[a-z][a-z0-9_]{0,47}$/i.test(stage)) entry.stage = stage;
  for (const key of ['request_id', 'session_key']) {
    const value = raw[key];
    if (isIdentifier(value) || Number.isSafeInteger(value)) entry[key] = value;
  }
  for (const key of METRICS) {
    const value = raw[key];
    if (Number.isFinite(value)) entry[key] = Math.max(0, Math.round(value));
  }
  for (const key of FLAGS) {
    const value = raw[key];
    if (typeof value === 'boolean') entry[key] = value;
  }
  if (STATUS.has(status) || Number.isSafeInteger(status)) entry.status = status;
  if (typeof error === 'boolean' || ERRORS.has(error)) entry.error = error;
  else if (error) entry.error = true;
  return entry;
}

function average(turns, key) {
  const values = turns.map(turn => turn[key]).filter(Number.isFinite);
  return values.length ? values.reduce((sum, value) => sum + value, 0) / values.length : null;
}

export class LatencyLogger {
  #queue = Promise.resolve();
  #recent = [];

  constructor({ filePath = defaultLatencyPath(), maxBytes = 2 * 1024 * 1024, enabled = true } = {}) {
    this.filePath = filePath ? path.resolve(filePath) : null;
    this.maxBytes = maxBytes;
    this.setEnabled(enabled);
  }

  setEnabled(enabled) {
    this.enabled = Boolean(enabled);
  }

  record(raw) {
    if (!this.enabled || !raw || typeof raw !== 'object') return null;
    const entry = sanitize(raw);
    this.#recent.push(entry);
    if (this.#recent.length > MAX_RECENT) this.#recent.shift();
    if (this.filePath) {
      const line = `${JSON.stringify(entry)}\n`;
      // Telemetry failures must not break the turn or block subsequent writes.
      this.#queue = this.#queue.then(() => this.#append(line)).catch(() => {});
    }
    return { ...entry };
  }

  async #append(line) {
    const file = this.filePath;
    await fs.mkdir(path.dirname(file), { recursive: true, mode: 0o700 });
    try {
      const stat = await fs.stat(file);
      if (process.platform !== 'win32' && (stat.mode & 0o777) !== 0o600) await fs.chmod(file, 0o600);
      if (stat.size && stat.size + Buffer.byteLength(line) > this.maxBytes) {
        await fs.rename(file, `${file}.1`);
      }
    } catch (error) {
      if (error.code !== 'ENOENT') throw error;
    }
    await fs.appendFile(file, line, { encoding: 'utf8', mode: 0o600 });
  }

  lastSummary() {
    const last = this.#recent.findLast(entry => entry.stage === 'turn_done');
    return last ? { ...last } : null;
  }

  stats() {
    const turns = this.#recent.filter(entry => entry.stage === 'turn_done');
    return {
      count: turns.length,
      last: this.lastSummary(),
      avgFirstBodyMs: average(turns, 'first_body_ms'),
      avgTotalMs: average(turns, 'total_ms'),
    };
  }

  async drain() {
    await this.#queue;
  }
}
