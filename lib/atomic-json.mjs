import { existsSync, mkdirSync, readFileSync, renameSync, unlinkSync, writeFileSync } from 'node:fs';
import { dirname } from 'node:path';

const sleepBuf = typeof SharedArrayBuffer === 'function' ? new Int32Array(new SharedArrayBuffer(4)) : null;

/**
 * Synchronous sleep using Atomics.wait without burning CPU.
 */
export function sleepSync(ms) {
  const waitMs = Math.max(1, Math.min(2000, Number(ms) || 10));
  if (sleepBuf) {
    try {
      Atomics.wait(sleepBuf, 0, 0, waitMs);
      return;
    } catch {}
  }
  const end = Date.now() + waitMs;
  while (Date.now() < end) {
    // Fallback only if SharedArrayBuffer is unavailable
  }
}

/**
 * Safely read and parse a JSON file with retries for transient concurrent-write
 * or Windows file-lock errors. Never silently coerces an unreadable existing file
 * into "not found".
 */
export function readJsonSafe(filePath, { retries = 4, retryDelayMs = 20 } = {}) {
  if (!existsSync(filePath)) {
    return { ok: true, exists: false, data: null, error: null };
  }
  let lastErr = null;
  for (let attempt = 0; attempt <= retries; attempt++) {
    try {
      if (!existsSync(filePath)) {
        return { ok: true, exists: false, data: null, error: null };
      }
      const raw = readFileSync(filePath, 'utf-8');
      if (!raw || !raw.trim()) {
        throw new SyntaxError('Empty JSON file');
      }
      const data = JSON.parse(raw);
      return { ok: true, exists: true, data, error: null };
    } catch (err) {
      if (err && err.code === 'ENOENT') {
        return { ok: true, exists: false, data: null, error: null };
      }
      lastErr = err;
      if (attempt < retries) {
        sleepSync(retryDelayMs * (attempt + 1));
      }
    }
  }
  return { ok: false, exists: true, data: null, error: lastErr };
}

/**
 * Atomically write JSON via a unique temp file + renameSync with Windows EPERM/EBUSY
 * retries. Never truncates the target file directly in place.
 */
export function writeJsonAtomic(filePath, data, { retries = 5, retryDelayMs = 25, pretty = true } = {}) {
  let tmpPath = '';
  let lastErr = null;
  try {
    mkdirSync(dirname(filePath), { recursive: true });
    tmpPath = `${filePath}.${process.pid}.${Date.now()}.${Math.random().toString(36).slice(2, 6)}.tmp`;
    const serialized = pretty ? JSON.stringify(data, null, 2) : JSON.stringify(data);
    writeFileSync(tmpPath, serialized, 'utf-8');
    for (let attempt = 0; attempt <= retries; attempt++) {
      try {
        renameSync(tmpPath, filePath);
        tmpPath = '';
        return { ok: true, error: null };
      } catch (err) {
        lastErr = err;
        const code = err && err.code;
        if (attempt < retries && (code === 'EPERM' || code === 'EBUSY' || code === 'EACCES')) {
          sleepSync(retryDelayMs * (attempt + 1));
          continue;
        }
        return { ok: false, error: err };
      }
    }
    return { ok: false, error: lastErr };
  } catch (err) {
    return { ok: false, error: err };
  } finally {
    if (tmpPath && existsSync(tmpPath)) {
      try {
        unlinkSync(tmpPath);
      } catch {}
    }
  }
}
