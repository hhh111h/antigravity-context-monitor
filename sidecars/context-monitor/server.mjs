import { execFile } from 'node:child_process';
import { createServer } from 'node:http';
import { closeSync, existsSync, mkdirSync, openSync, readdirSync, readFileSync, readSync, renameSync, statSync, unlinkSync, writeFileSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { fileURLToPath } from 'node:url';
import { readJsonSafe, writeJsonAtomic } from '../../lib/atomic-json.mjs';

const __dirname = dirname(fileURLToPath(import.meta.url));
const PLUGIN_ROOT = resolve(__dirname, '..', '..');
const PLUGIN_REPO_URL = 'https://github.com/hhh111h/antigravity-context-monitor';
const PLUGIN_GIT_URL = `${PLUGIN_REPO_URL}.git`;
const PLUGIN_RELEASES_URL = `${PLUGIN_REPO_URL}/releases`;
const PLUGIN_RAW_MANIFEST_URL = 'https://raw.githubusercontent.com/hhh111h/antigravity-context-monitor/main/plugin.json';
const PLUGIN_TAGS_API = 'https://api.github.com/repos/hhh111h/antigravity-context-monitor/tags?per_page=10';
const PORT = Number(process.env.ANTIGRAVITY_SIDECAR_WEB_PORT) || 0;
const APP_DATA = process.env.ANTIGRAVITY_APP_DATA_DIR || join(homedir(), '.gemini', 'antigravity');
const BRAIN_DIR = join(APP_DATA, 'brain');
const CONV_DB_DIR = join(APP_DATA, 'conversations');
const CONV_SUMMARIES_DB_PATH = join(APP_DATA, 'conversation_summaries.db');
const PLUGIN_DATA_DIR = join(APP_DATA, 'plugin_data', 'context-monitor');
const SIDECAR_HEARTBEAT_PATH = join(PLUGIN_DATA_DIR, 'sidecar-heartbeat.json');
const HANDOFF_AUDIT_PATH = join(PLUGIN_DATA_DIR, 'handoff-audit.jsonl');
const PARSE_CACHE_PATH = join(PLUGIN_DATA_DIR, 'transcript-cache-v1.json');
const PARSE_CACHE_VERSION = 2;
const ID_RE = /^[0-9a-f-]{8,}$/i;
const COMPACT_THRESHOLD = 256000;
const MODEL_RE = /\b((?:gemini-(?:\d|pro|flash|ultra|exp)|claude-|gpt-|o[134]-)[a-z0-9._-]+)\b/gi;

const parseCache = new Map();
let parseCacheLoaded = false;
let parseCacheDirty = false;
let parseCacheSaveTimer = null;

function ensureParseCacheLoaded() {
  if (parseCacheLoaded) return;
  parseCacheLoaded = true;
  try {
    if (!existsSync(PARSE_CACHE_PATH)) return;
    const raw = JSON.parse(readFileSync(PARSE_CACHE_PATH, 'utf-8'));
    if (!raw || raw.version !== PARSE_CACHE_VERSION || !raw.entries || typeof raw.entries !== 'object') return;
    for (const [id, entry] of Object.entries(raw.entries)) {
      if (ID_RE.test(id) && entry && typeof entry.mtimeMs === 'number' && typeof entry.size === 'number' && entry.data) {
        parseCache.set(id, entry);
      }
    }
  } catch {}
}

export function flushParseCache() {
  if (!parseCacheDirty) return;
  parseCacheDirty = false;
  if (parseCacheSaveTimer) {
    clearTimeout(parseCacheSaveTimer);
    parseCacheSaveTimer = null;
  }
  try {
    mkdirSync(PLUGIN_DATA_DIR, { recursive: true });
    const entries = {};
    for (const [id, entry] of parseCache.entries()) {
      entries[id] = entry;
    }
    const tmpPath = `${PARSE_CACHE_PATH}.${process.pid}.tmp`;
    writeFileSync(tmpPath, JSON.stringify({ version: PARSE_CACHE_VERSION, savedAt: Date.now(), entries }), 'utf-8');
    try {
      renameSync(tmpPath, PARSE_CACHE_PATH);
    } catch {
      writeFileSync(PARSE_CACHE_PATH, readFileSync(tmpPath, 'utf-8'), 'utf-8');
      try { unlinkSync(tmpPath); } catch {}
    }
  } catch {}
}

function scheduleSaveParseCache() {
  parseCacheDirty = true;
  if (parseCacheSaveTimer) return;
  parseCacheSaveTimer = setTimeout(() => {
    parseCacheSaveTimer = null;
    flushParseCache();
  }, 2000);
  if (typeof parseCacheSaveTimer.unref === 'function') parseCacheSaveTimer.unref();
}

const CONV_SVC_TTL_MS = 10000;
const CONV_DETAIL_TTL_MS = 60000;
const CONV_SUMMARIES_TTL_MS = 5000;
const convSummariesDbCache = {
  dbPath: '',
  checkedAt: 0,
  mtimeMs: 0,
  map: new Map(),
};

function extractWorkspaceNameFromUri(rawUri) {
  const s = String(rawUri || '').trim();
  if (!s) return '';
  try {
    let decoded = decodeURIComponent(s);
    decoded = decoded.replace(/^file:\/+/i, '').replace(/[\\/]+$/, '');
    const parts = decoded.split(/[\\/]+/).filter(Boolean);
    return parts.length > 0 ? parts[parts.length - 1] : '';
  } catch {
    return '';
  }
}

export function loadConvSummariesFromDb(dbPath = CONV_SUMMARIES_DB_PATH, { force = false } = {}) {
  const now = Date.now();
  if (!dbPath || !existsSync(dbPath)) {
    return new Map();
  }
  let mtimeMs = 0;
  try {
    mtimeMs = statSync(dbPath).mtimeMs;
  } catch {
    return new Map();
  }
  if (
    !force &&
    convSummariesDbCache.dbPath === dbPath &&
    convSummariesDbCache.checkedAt > 0 &&
    now - convSummariesDbCache.checkedAt < CONV_SUMMARIES_TTL_MS &&
    convSummariesDbCache.mtimeMs === mtimeMs
  ) {
    return convSummariesDbCache.map;
  }
  const map = new Map();
  let db;
  try {
    db = new DatabaseSync(dbPath, { readOnly: true });
    const rows = db
      .prepare('SELECT conversation_id, title, parent_conversation_id, not_fully_idle, killed, workspace_uris FROM conversation_summaries')
      .all();
    for (const row of rows) {
      const id = String(row?.conversation_id || '').trim();
      if (!id) continue;
      const parentConversationId = String(row?.parent_conversation_id || '').trim();
      const workspaceNames = [];
      if (row?.workspace_uris) {
        try {
          const parsedUris = typeof row.workspace_uris === 'string'
            ? JSON.parse(row.workspace_uris)
            : row.workspace_uris;
          if (Array.isArray(parsedUris)) {
            for (const u of parsedUris) {
              const name = extractWorkspaceNameFromUri(u);
              if (name && !workspaceNames.includes(name)) workspaceNames.push(name);
            }
          }
        } catch {}
      }
      map.set(id, {
        title: String(row?.title || '').trim(),
        parentConversationId,
        isSubagent: Boolean(parentConversationId),
        notFullyIdle: Boolean(row?.not_fully_idle),
        killed: Boolean(row?.killed),
        workspaceNames,
      });
    }
    convSummariesDbCache.dbPath = dbPath;
    convSummariesDbCache.checkedAt = now;
    convSummariesDbCache.mtimeMs = mtimeMs;
    convSummariesDbCache.map = map;
    return map;
  } catch {
    if (convSummariesDbCache.dbPath === dbPath && convSummariesDbCache.map.size > 0) {
      return convSummariesDbCache.map;
    }
    return map;
  } finally {
    try { db?.close(); } catch {}
  }
}

const convServiceCache = {
  available: false,
  inFlight: null,
  checkedAt: 0,
  lastUpdatedAt: 0,
  map: new Map(),
  detailMap: new Map(),
  detailInFlight: new Set(),
};

export async function refreshConvServiceAsync(force = false) {
  const addr = String(process.env.ANTIGRAVITY_LS_ADDRESS || '').trim();
  const csrf = String(process.env.ANTIGRAVITY_CSRF_TOKEN || '').trim();
  if (!addr || !csrf) {
    convServiceCache.available = false;
    return false;
  }
  const now = Date.now();
  if (convServiceCache.inFlight) return convServiceCache.inFlight;
  if (!force && convServiceCache.checkedAt > 0 && now - convServiceCache.checkedAt < CONV_SVC_TTL_MS) {
    return convServiceCache.available;
  }
  convServiceCache.checkedAt = now;
  convServiceCache.inFlight = (async () => {
    try {
      // ListConversations omits agent-started subagents by default and returns active interactive
      // sessions (including Antigravity v2.39.0 forked top-level conversations). Keeping
      // includeArchived: false avoids timeouts when many archived handoff sessions exist.
      const res = await fetch(`http://${addr}/product.v1.ConversationService/ListConversations`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'Connect-Protocol-Version': '1',
          'x-antigravity-csrf-token': csrf,
        },
        body: JSON.stringify({ pageSize: 100, includeArchived: false }),
        signal: AbortSignal.timeout(6000),
      });
      if (!res.ok) {
        convServiceCache.available = false;
        return false;
      }
      const json = await res.json();
      const convs = Array.isArray(json?.conversations) ? json.conversations : [];
      const nextMap = new Map();
      for (const item of convs) {
        if (!item?.id) continue;
        const parentId = String(item.metadata?.parentConversationId || '');
        const rootId = String(item.metadata?.rootConversationId || '');
        nextMap.set(item.id, {
          title: String(item.annotations?.title || '').trim(),
          summary: String(item.state?.summary || '').trim(),
          runState: String(item.state?.runState || ''),
          archived: Boolean(item.annotations?.archived),
          pinned: Boolean(item.annotations?.pinned),
          interactive: true,
          parentConversationId: parentId,
          rootConversationId: rootId,
          isFork: Boolean(parentId || (rootId && rootId !== item.id)),
          isSubagent: false,
          updateTime: String(item.state?.updateTime || ''),
        });
      }
      convServiceCache.map = nextMap;
      convServiceCache.available = true;
      convServiceCache.lastUpdatedAt = Date.now();
      return true;
    } catch {
      convServiceCache.available = false;
      return false;
    } finally {
      convServiceCache.inFlight = null;
    }
  })();
  return convServiceCache.inFlight;
}

function probeUnlistedRecentConvsAsync(ids) {
  const addr = String(process.env.ANTIGRAVITY_LS_ADDRESS || '').trim();
  const csrf = String(process.env.ANTIGRAVITY_CSRF_TOKEN || '').trim();
  if (!addr || !csrf || !convServiceCache.available || !Array.isArray(ids)) return;
  const now = Date.now();
  for (const id of ids) {
    if (!id || convServiceCache.map.has(id) || convServiceCache.detailInFlight.has(id)) continue;
    const prev = convServiceCache.detailMap.get(id);
    if (prev && (prev.isSubagent || prev.archived || now - prev.fetchedAt < CONV_DETAIL_TTL_MS)) continue;
    convServiceCache.detailInFlight.add(id);
    (async () => {
      try {
        const res = await fetch(`http://${addr}/product.v1.ConversationService/GetConversation`, {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            'Connect-Protocol-Version': '1',
            'x-antigravity-csrf-token': csrf,
          },
          body: JSON.stringify({ conversationId: id }),
          signal: AbortSignal.timeout(4000),
        });
        if (!res.ok) return;
        const item = await res.json();
        if (!item?.id) return;
        const parentId = String(item.metadata?.parentConversationId || '');
        const rootId = String(item.metadata?.rootConversationId || '');
        const archived = Boolean(item.annotations?.archived);
        convServiceCache.detailMap.set(id, {
          title: String(item.annotations?.title || '').trim(),
          summary: String(item.state?.summary || '').trim(),
          runState: String(item.state?.runState || ''),
          archived,
          pinned: Boolean(item.annotations?.pinned),
          interactive: false,
          parentConversationId: parentId,
          rootConversationId: rootId,
          isFork: false,
          isSubagent: Boolean(parentId),
          updateTime: String(item.state?.updateTime || ''),
          fetchedAt: Date.now(),
        });
      } catch {
      } finally {
        convServiceCache.detailInFlight.delete(id);
      }
    })();
  }
}

const TIER_MAP = {
  xhigh: 'XHigh',
  high: 'High',
  medium: 'Medium',
  low: 'Low',
  thinking: 'Thinking',
  preview: 'Preview',
};

function formatTier(t) {
  if (!t) return '';
  const k = t.toLowerCase();
  return ` (${TIER_MAP[k] || (k.charAt(0).toUpperCase() + k.slice(1))})`;
}

function normalizeModelName(raw) {
  const s = String(raw || '').trim();
  if (!s || s === 'unknown') return s;
  // Already human-readable display name (contains space or parentheses)
  if (/[\s()]/.test(s)) return s;
  // Normalize raw transcript/DB/API model IDs into uniform human-readable display names
  const low = s.toLowerCase();
  const gemMatch = low.match(/^gemini-(\d+(?:\.\d+)?)-([a-z0-9]+)(?:-tiered)?(?:-(xhigh|high|medium|low|thinking|preview))?(?:-[a-z0-9]{1,3})?$/);
  if (gemMatch) {
    const ver = gemMatch[1];
    const fam = gemMatch[2].charAt(0).toUpperCase() + gemMatch[2].slice(1);
    return `Gemini ${ver} ${fam}${formatTier(gemMatch[3])}`;
  }
  const claudeMatch = low.match(/^claude-([a-z]+)-(\d+)(?:[.-](\d+))?(?:-(thinking))?(?:-(xhigh|high|medium|low))?$/);
  if (claudeMatch) {
    const fam = claudeMatch[1].charAt(0).toUpperCase() + claudeMatch[1].slice(1);
    const ver = claudeMatch[3] ? `${claudeMatch[2]}.${claudeMatch[3]}` : claudeMatch[2];
    const parts = [];
    if (claudeMatch[4]) parts.push(TIER_MAP[claudeMatch[4]] || claudeMatch[4]);
    if (claudeMatch[5]) parts.push(TIER_MAP[claudeMatch[5]] || claudeMatch[5]);
    const tier = parts.length > 0 ? ` (${parts.join(' · ')})` : '';
    return `Claude ${fam} ${ver}${tier}`;
  }
  const gptOssMatch = low.match(/^gpt-oss-([a-z0-9.]+)(?:-(xhigh|high|medium|low|thinking))?$/);
  if (gptOssMatch) {
    const size = gptOssMatch[1].toUpperCase();
    return `GPT-OSS ${size}${formatTier(gptOssMatch[2])}`;
  }
  const gptMatch = low.match(/^gpt-(\d+(?:\.\d+)?[a-z]?)(?:-(mini|nano|turbo|pro))?(?:-(xhigh|high|medium|low|thinking))?$/);
  if (gptMatch) {
    const ver = gptMatch[1];
    const sub = gptMatch[2] ? ` ${gptMatch[2].charAt(0).toUpperCase() + gptMatch[2].slice(1)}` : '';
    return `GPT-${ver}${sub}${formatTier(gptMatch[3])}`;
  }
  const oMatch = low.match(/^(o[134])(?:-(mini|pro|preview))?(?:-(xhigh|high|medium|low))?$/);
  if (oMatch) {
    const base = oMatch[1].toUpperCase();
    const sub = oMatch[2] ? ` ${oMatch[2].charAt(0).toUpperCase() + oMatch[2].slice(1)}` : '';
    return `${base}${sub}${formatTier(oMatch[3])}`;
  }
  return s;
}

function detectModelFromDb(id) {
  const dbPath = join(CONV_DB_DIR, `${id}.db`);
  if (!existsSync(dbPath)) return '';
  let db;
  try {
    db = new DatabaseSync(dbPath, { readOnly: true });
    const row = db.prepare('SELECT data FROM gen_metadata ORDER BY idx DESC LIMIT 1').get();
    if (!row?.data) return '';
    const txt = Buffer.from(row.data).toString('utf8').replace(/[^\x20-\x7e]/g, ' ');
    const matches = txt.match(MODEL_RE) || [];
    const filtered = matches.filter((m) => !/^gemini-api$/i.test(m));
    return filtered.length > 0 ? normalizeModelName(filtered[filtered.length - 1]) : '';
  } catch {
    return '';
  } finally {
    try { db?.close(); } catch {}
  }
}

function getTranscriptPath(id) {
  if (!ID_RE.test(id)) return null;
  const p = join(BRAIN_DIR, id, '.system_generated', 'logs', 'transcript.jsonl');
  return existsSync(p) ? p : null;
}

function parseModelCacheProfile(modelName) {
  const raw = String(modelName || '').trim();
  const lower = raw.toLowerCase();
  const isGemini4 = /\bgemini[\s-]*4\b/i.test(raw);
  const isGemini3 = /\bgemini[\s-]*3(?:\.\d+)?\b/i.test(raw);
  const isGemini25 = /\bgemini[\s-]*2\.5\b/i.test(raw);
  const minFloor = (isGemini4 || isGemini3) ? 4096 : (isGemini25 ? 2048 : 4096);
  const discountPct = isGemini4 ? 95 : ((isGemini3 || isGemini25) ? 90 : 75);
  let family = raw;
  let thinking = '';
  const parenMatch = raw.match(/^(.*?)\s*\((Low|Medium|High|Minimal|Max|Thinking)\)\s*$/i);
  if (parenMatch) {
    family = parenMatch[1].trim();
    thinking = parenMatch[2].trim();
  } else {
    const dashMatch = lower.match(/^(.*?)-(low|medium|high|minimal|max)$/);
    if (dashMatch) {
      family = dashMatch[1].trim();
      thinking = dashMatch[2].trim();
    }
  }
  return { family: family.toLowerCase(), thinking: thinking.toLowerCase(), isGemini4, isGemini3, isGemini25, minFloor, discountPct };
}

// Official Gemini Developer API paid-tier standard input pricing (<= 200K prompt tier, USD per 1M tokens)
// Source: ai.google.dev / blog.google. Non-Gemini models are intentionally left unpriced (priced: false).
export function estimateModelCacheSavings(modelName, cacheReadTokens) {
  const tokens = Number(cacheReadTokens) || 0;
  const raw = String(modelName || '').trim().toLowerCase();
  let inputPerM = 0;
  let discountPct = 0;
  let isGemini4 = false;

  if (/\bgemini[\s-]*4\b/.test(raw)) {
    isGemini4 = true;
    discountPct = 95;
    if (/\b(carbon|argon)\b/.test(raw)) inputPerM = 4.0;
    else if (/\bneon\b/.test(raw)) inputPerM = 3.0;
    else if (/\bhydrogen\b/.test(raw)) inputPerM = 1.5;
  } else if (/\bgemini[\s-]*3(?:\.\d+)?\b/.test(raw)) {
    discountPct = 90;
    if (/\bflash\b/.test(raw)) inputPerM = 0.75;
    else if (/\bpro\b/.test(raw)) inputPerM = 2.0;
  } else if (/\bgemini[\s-]*2\.5\b/.test(raw)) {
    discountPct = 90;
    if (/\bpro\b/.test(raw)) inputPerM = 1.25;
    else if (/\bflash\b/.test(raw)) inputPerM = 0.3;
  }

  const priced = inputPerM > 0 && discountPct > 0;
  const savedUsd = priced && tokens > 0 ? (tokens / 1_000_000) * inputPerM * (discountPct / 100) : 0;
  return { priced, inputPerM, discountPct, isGemini4, savedUsd };
}

function parseConversation(id) {
  const tPath = getTranscriptPath(id);
  if (!tPath) return null;
  const st = statSync(tPath);
  const cached = parseCache.get(id);
  if (cached && cached.mtimeMs === st.mtimeMs && cached.size === st.size) {
    return cached.data;
  }

  const raw = readFileSync(tPath, 'utf-8');
  const lines = raw.split('\n');
  const events = [];
  let title = '';
  let errorCount = 0;
  let currentModel = '';
  let lastRawType = '';
  let lastRawStatus = 'DONE';
  let lastRawToolCalls = 0;
  let sawCheckpointSinceLastToken = false;
  let sawErrorSinceLastToken = false;
  let sawSettingsChangeSinceLastToken = false;
  let isAutoHandoffConv = false;
  let tokenStepCount = 0;
  let lastTokenEvent = null;
  const runningTaskIds = new Set();

  for (const line of lines) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    let obj;
    try {
      obj = JSON.parse(trimmed);
    } catch {
      continue;
    }

    lastRawType = obj.type || '';
    lastRawStatus = obj.status || 'DONE';
    lastRawToolCalls = Array.isArray(obj.tool_calls) ? obj.tool_calls.length : 0;
    if (obj.type === 'USER_INPUT' || obj.type === 'CHECKPOINT') {
      runningTaskIds.clear();
    } else if (obj.status === 'RUNNING' && typeof obj.content === 'string') {
      const tm = obj.content.match(/task id:\s*([^\s\n"]+)/i);
      if (tm && tm[1]) runningTaskIds.add(tm[1]);
    } else if (obj.type === 'SYSTEM_MESSAGE' && typeof obj.content === 'string') {
      const fm = obj.content.match(/Task id "([^"]+)" finished/i) || obj.content.match(/sender=([^\s]+)/i);
      if (fm && fm[1]) runningTaskIds.delete(fm[1]);
    }

    let stepModel = '';
    if (typeof obj.model === 'string' && obj.model.trim()) {
      const normalized = normalizeModelName(obj.model);
      if (normalized) {
        stepModel = normalized;
        currentModel = normalized;
      }
    }

    if (typeof obj.content === 'string') {
      if (/<USER_SETTINGS_CHANGE>|changed\s+setting\s+`/i.test(obj.content)) {
        sawSettingsChangeSinceLastToken = true;
      }
      const mMatch = obj.content.match(/(?:changed\s+setting\s+`?Model Selection`?|Model Selection\s+from)\b[^\n]{0,120}?\bto\s+([A-Za-z][^\n<`"]{1,58}?)(?:\.\s+(?:No need|If reporting)|\.?\s*(?:\n|<|$))/i);
      if (mMatch && mMatch[1]) {
        const cleaned = normalizeModelName(mMatch[1].replace(/\.+$/, '').trim());
        if (cleaned) currentModel = cleaned;
      }
    }
    if (!title && obj.type === 'USER_INPUT' && typeof obj.content === 'string') {
      if (obj.content.includes('[Auto-Handoff Summary from conversation')) {
        isAutoHandoffConv = true;
      }
      const clean = obj.content.replace(/<[^>]+>/g, '').replace(/\s+/g, ' ').trim();
      if (clean) title = clean.slice(0, 48);
    }
    const isError = obj.status === 'ERROR' || obj.type === 'ERROR_MESSAGE';
    if (isError) {
      errorCount++;
      sawErrorSinceLastToken = true;
    }

    const isCheckpoint = obj.type === 'CHECKPOINT';
    if (isCheckpoint) {
      sawCheckpointSinceLastToken = true;
    }

    const hasTokens = typeof obj.input_tokens === 'number' || typeof obj.cache_read_tokens === 'number';
    if (!hasTokens && !isCheckpoint && !isError) continue;

    const input = obj.input_tokens ?? 0;
    const cacheRead = obj.cache_read_tokens ?? 0;
    const output = obj.output_tokens ?? 0;
    const contextTotal = input + cacheRead;
    const hitRate = contextTotal > 0 ? (cacheRead / contextTotal) * 100 : 0;
    const ts = obj.created_at ? Date.parse(obj.created_at) : st.mtimeMs;

    let cacheDrop = false;
    let afterCompaction = false;
    let dropReason = '';
    let cacheNote = '';
    let dropGapSec = null;
    let dropPrevModel = '';
    const resolvedStepModel = stepModel || currentModel || '';
    const currProf = parseModelCacheProfile(resolvedStepModel);
    if (hasTokens && !isCheckpoint) {
      tokenStepCount++;
      afterCompaction = sawCheckpointSinceLastToken;
      if (!afterCompaction && lastTokenEvent && lastTokenEvent.cacheRead > 10000 && cacheRead < lastTokenEvent.cacheRead * 0.5) {
        cacheDrop = true;
        dropGapSec = (Number.isFinite(lastTokenEvent.ts) && Number.isFinite(ts))
          ? Math.max(0, Math.round((ts - lastTokenEvent.ts) / 1000))
          : null;
        if (lastTokenEvent.model && resolvedStepModel && lastTokenEvent.model !== resolvedStepModel) {
          const prevProf = parseModelCacheProfile(lastTokenEvent.model);
          dropReason = (prevProf.family && prevProf.family === currProf.family) ? 'thinking_switch' : 'model_switch';
          dropPrevModel = lastTokenEvent.model;
        } else if (sawSettingsChangeSinceLastToken) {
          dropReason = 'settings_change';
        } else if (dropGapSec !== null && dropGapSec >= 43200 && currProf.isGemini4) {
          dropReason = 'ssd_ttl_expired';
        } else if (dropGapSec !== null && dropGapSec >= 180) {
          dropReason = 'idle_ttl';
        } else if (sawErrorSinceLastToken) {
          dropReason = 'after_error';
        } else if (dropGapSec !== null && dropGapSec < 180) {
          dropReason = contextTotal >= 200000 ? 'short_gap_high_ctx' : 'short_gap';
        } else {
          dropReason = 'unknown';
        }
      } else if (!afterCompaction) {
        if (isAutoHandoffConv && cacheRead === 0 && tokenStepCount <= 2) {
          cacheNote = tokenStepCount === 1
            ? 'handoff_cold'
            : (sawSettingsChangeSinceLastToken ? 'handoff_ide_warmup' : '');
        } else if (cacheRead === 0 && contextTotal > 0 && contextTotal < currProf.minFloor) {
          cacheNote = 'below_floor';
        } else if (currProf.isGemini4 && lastTokenEvent && cacheRead > 0) {
          const snapDelta = (lastTokenEvent.contextTotal || 0) - cacheRead;
          if (snapDelta >= 1950 && snapDelta <= 2150) {
            cacheNote = 'tail_recompute';
          }
        }
      }
      sawCheckpointSinceLastToken = false;
      sawErrorSinceLastToken = false;
      sawSettingsChangeSinceLastToken = false;
      lastTokenEvent = { cacheRead, input, contextTotal, ts, model: resolvedStepModel };
    }

    let detail = '';
    if (isError) {
      const errStr = typeof obj.error === 'string' ? obj.error : (obj.error ? JSON.stringify(obj.error) : '');
      detail = (errStr || (typeof obj.content === 'string' ? obj.content : '')).slice(0, 600);
    } else if (obj.type === 'CHECKPOINT' && typeof obj.content === 'string') {
      detail = obj.content.slice(0, 600);
    }

    const liveContextTokens = obj.type === 'CHECKPOINT'
      ? ((output > 0 ? output : 3000) + 26500)
      : contextTotal;

    events.push({
      convId: id,
      convTitle: title || id.slice(0, 8),
      model: resolvedStepModel,
      step: obj.step_index ?? 0,
      type: obj.type || 'PLANNER_RESPONSE',
      status: obj.status || 'DONE',
      isError,
      detail,
      ts: Number.isFinite(ts) ? ts : st.mtimeMs,
      createdAt: obj.created_at || '',
      input,
      cacheRead,
      output,
      contextTotal,
      liveContextTokens,
      hitRate: Number(hitRate.toFixed(1)),
      cacheDrop,
      dropReason,
      cacheNote,
      cacheDiscountPct: currProf.discountPct,
      dropGapSec,
      dropPrevModel,
      afterCompaction,
    });
  }

  const dbModel = detectModelFromDb(id);
  const resolvedModel = currentModel || dbModel || 'unknown';
  const resolvedTitle = title || id.slice(0, 8);
  for (const e of events) {
    e.convTitle = resolvedTitle;
    if (!e.model) e.model = resolvedModel;
  }

  const turnCompleted =
    (lastRawType === 'CHECKPOINT' && lastRawStatus === 'DONE') ||
    (lastRawType === 'PLANNER_RESPONSE' && lastRawStatus === 'DONE' && lastRawToolCalls === 0);
  const transcriptBusy = !turnCompleted || runningTaskIds.size > 0;

  const data = {
    id,
    title: resolvedTitle,
    model: resolvedModel,
    mtimeMs: st.mtimeMs,
    size: st.size,
    errorCount,
    transcriptBusy,
    lastRawType,
    lastRawToolCalls,
    runningTasksCount: runningTaskIds.size,
    events,
  };
  parseCache.set(id, { mtimeMs: st.mtimeMs, size: st.size, data });
  scheduleSaveParseCache();
  return data;
}

function getAllConversations() {
  ensureParseCacheLoaded();
  refreshConvServiceAsync();
  if (!existsSync(BRAIN_DIR)) return [];
  const dbSummaries = loadConvSummariesFromDb();
  const entries = readdirSync(BRAIN_DIR, { withFileTypes: true });
  const activeIds = new Set();
  const list = [];
  for (const entry of entries) {
    if (!entry.isDirectory() || !ID_RE.test(entry.name)) continue;
    activeIds.add(entry.name);
    const parsed = parseConversation(entry.name);
    if (!parsed) continue;
    const lsMeta = convServiceCache.map.get(parsed.id) || convServiceCache.detailMap.get(parsed.id);
    const dbMeta = dbSummaries.get(parsed.id);
    if (lsMeta || dbMeta) {
      const officialTitle = (lsMeta?.title || dbMeta?.title || lsMeta?.summary || '').trim();
      if (officialTitle && officialTitle !== parsed.title) {
        parsed.title = officialTitle;
        for (const ev of parsed.events) ev.convTitle = officialTitle;
      }
      parsed.lsRunState = lsMeta?.runState || '';
      parsed.lsArchived = Boolean(lsMeta?.archived);
      parsed.lsParentId = lsMeta?.parentConversationId || dbMeta?.parentConversationId || '';
      parsed.lsInteractive = Boolean(lsMeta?.interactive);
      parsed.lsIsSubagent = Boolean(
        lsMeta?.isSubagent ||
        dbMeta?.isSubagent ||
        (!parsed.lsInteractive && parsed.lsParentId)
      );
      parsed.lsIsFork = Boolean(lsMeta?.isFork);
      parsed.dbNotFullyIdle = Boolean(dbMeta?.notFullyIdle);
      parsed.workspaceNames = Array.isArray(dbMeta?.workspaceNames) ? dbMeta.workspaceNames : [];
    }
    list.push(parsed);
  }
  for (const cachedId of parseCache.keys()) {
    if (!activeIds.has(cachedId)) {
      parseCache.delete(cachedId);
      scheduleSaveParseCache();
    }
  }
  list.sort((a, b) => b.mtimeMs - a.mtimeMs);
  if (convServiceCache.available) {
    probeUnlistedRecentConvsAsync(list.slice(0, 8).map((c) => c.id));
  }
  return list;
}

function buildOverview(targetId, dayFilter, modelFilter, hourFilter) {
  const allConvs = getAllConversations();
  const selectedConvs = targetId && targetId !== 'all'
    ? allConvs.filter((c) => c.id === targetId)
    : allConvs;
  const activeModel = modelFilter && modelFilter !== 'all' ? modelFilter : '';

  let totalInput = 0;
  let totalCacheRead = 0;
  let totalOutput = 0;
  let totalErrors = 0;
  let totalCompactions = 0;
  let nonCompactDrops = 0;
  let totalSavedUsd = 0;
  let gemini4SavedUsd = 0;
  let pricedCacheRead = 0;
  let gemini4CacheRead = 0;

  const allEvents = [];
  const convSummaries = [];
  const dailyMap = new Map();
  const modelMap = new Map();

  for (const c of selectedConvs) {
    let cIn = 0;
    let cCache = 0;
    let cOut = 0;
    let cCp = 0;
    let cDrops = 0;
    let cCount = 0;
    let cSavedUsd = 0;
    let lastEv = null;

    for (const e of c.events) {
      const mKey = e.model || c.model || 'unknown';
      const evSavings = estimateModelCacheSavings(mKey, e.cacheRead);
      let mBucket = modelMap.get(mKey);
      if (!mBucket) {
        mBucket = {
          model: mKey,
          requests: 0,
          totalTokens: 0,
          input: 0,
          cacheRead: 0,
          output: 0,
          savedUsd: 0,
          priced: evSavings.priced,
          inputPerM: evSavings.inputPerM,
          discountPct: evSavings.discountPct,
        };
        modelMap.set(mKey, mBucket);
      }
      mBucket.requests += 1;
      mBucket.input += e.input;
      mBucket.cacheRead += e.cacheRead;
      mBucket.output += e.output;
      mBucket.totalTokens += e.input + e.cacheRead + e.output;
      mBucket.savedUsd += evSavings.savedUsd;

      if (activeModel && mKey !== activeModel) continue;

      cCount++;
      lastEv = e;
      cIn += e.input;
      cCache += e.cacheRead;
      cOut += e.output;
      if (evSavings.priced && e.cacheRead > 0) {
        cSavedUsd += evSavings.savedUsd;
        totalSavedUsd += evSavings.savedUsd;
        pricedCacheRead += e.cacheRead;
        if (evSavings.isGemini4) {
          gemini4SavedUsd += evSavings.savedUsd;
          gemini4CacheRead += e.cacheRead;
        }
      }
      if (e.type === 'CHECKPOINT') cCp++;
      if (e.cacheDrop && !e.afterCompaction) cDrops++;
      allEvents.push(e);

      const d = new Date(e.ts);
      const dayKey = `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
      let dayBucket = dailyMap.get(dayKey);
      if (!dayBucket) {
        dayBucket = { date: dayKey, tokens: 0, requests: 0, compactions: 0 };
        dailyMap.set(dayKey, dayBucket);
      }
      dayBucket.tokens += e.input + e.cacheRead + e.output;
      dayBucket.requests += 1;
      if (e.type === 'CHECKPOINT') dayBucket.compactions += 1;
    }

    if (cCount > 0) {
      totalErrors += c.events.filter((ev) => ev.isError && (!activeModel || (ev.model || c.model || 'unknown') === activeModel)).length;
      totalInput += cIn;
      totalCacheRead += cCache;
      totalOutput += cOut;
      totalCompactions += cCp;
      nonCompactDrops += cDrops;

      const cTotal = cIn + cCache + cOut;
      const cDenom = cIn + cCache;
      convSummaries.push({
        id: c.id,
        title: c.title,
        model: activeModel || c.model,
        requests: cCount,
        totalTokens: cTotal,
        input: cIn,
        cacheRead: cCache,
        output: cOut,
        compactions: cCp,
        hitRate: cDenom > 0 ? Number(((cCache / cDenom) * 100).toFixed(1)) : 0,
        savedUsd: Number(cSavedUsd.toFixed(2)),
        lastTs: lastEv.ts,
        mtimeMs: c.mtimeMs,
      });
    }
  }

  convSummaries.sort((a, b) => b.totalTokens - a.totalTokens);
  const modelsBreakdown = [...modelMap.values()]
    .map((m) => {
      const den = m.input + m.cacheRead;
      return {
        ...m,
        savedUsd: Number((m.savedUsd || 0).toFixed(2)),
        hitRate: den > 0 ? Number(((m.cacheRead / den) * 100).toFixed(1)) : 0,
      };
    })
    .sort((a, b) => b.totalTokens - a.totalTokens);

  // Hourly buckets for the target day (default: today local time)
  const refDate = dayFilter ? new Date(dayFilter + 'T00:00:00') : new Date();
  const targetDayKey = `${refDate.getFullYear()}-${String(refDate.getMonth() + 1).padStart(2, '0')}-${String(refDate.getDate()).padStart(2, '0')}`;

  const convModelMap = new Map(selectedConvs.map((c) => [c.id, c.model]));
  const hourly = Array.from({ length: 24 }, (_, h) => ({
    hour: h,
    label: `${String(h).padStart(2, '0')}:00`,
    tokens: 0,
    input: 0,
    cacheRead: 0,
    output: 0,
    requests: 0,
    compactions: 0,
    byConv: {},
    byModel: {},
  }));

  for (const e of allEvents) {
    const d = new Date(e.ts);
    const k = `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
    if (k !== targetDayKey) continue;
    const h = d.getHours();
    const b = hourly[h];
    const t = e.input + e.cacheRead + e.output;
    const modelKey = e.model || convModelMap.get(e.convId) || 'unknown';
    b.tokens += t;
    b.input += e.input;
    b.cacheRead += e.cacheRead;
    b.output += e.output;
    b.requests += 1;
    if (e.type === 'CHECKPOINT') b.compactions += 1;
    b.byConv[e.convId] = (b.byConv[e.convId] || 0) + t;
    b.byModel[modelKey] = (b.byModel[modelKey] || 0) + t;
  }

  allEvents.sort((a, b) => b.ts - a.ts || b.step - a.step);

  const advice = computeThresholdAdvice(allEvents);
  const latestEvent = allEvents[0] || null;
  const denom = totalInput + totalCacheRead;

  const hasHour = hourFilter !== '' && hourFilter !== null && hourFilter !== undefined && !Number.isNaN(Number(hourFilter));
  const targetHour = hasHour ? Number(hourFilter) : -1;
  const scopedEvents = hasHour
    ? allEvents.filter((e) => {
        const d = new Date(e.ts);
        const k = `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
        return k === targetDayKey && d.getHours() === targetHour;
      })
    : allEvents;

  return {
    scope: targetId || 'all',
    selectedModel: activeModel || 'all',
    selectedHour: hasHour ? targetHour : null,
    targetDay: targetDayKey,
    totalTokens: totalInput + totalCacheRead + totalOutput,
    totalInput,
    totalCacheRead,
    totalOutput,
    totalRequests: allEvents.length,
    totalErrors,
    totalCompactions,
    nonCompactDrops,
    overallHitRate: denom > 0 ? Number(((totalCacheRead / denom) * 100).toFixed(1)) : 0,
    cacheSavings: {
      estimatedUsd: Number(totalSavedUsd.toFixed(2)),
      gemini4Usd: Number(gemini4SavedUsd.toFixed(2)),
      pricedCacheRead,
      gemini4CacheRead,
      pricedModelsCount: modelsBreakdown.filter((m) => m.priced && m.cacheRead > 0).length,
      pricingBasis: 'gemini_api_paid_standard_lte200k',
    },
    latestWatermark: latestEvent ? {
      convId: latestEvent.convId,
      convTitle: latestEvent.convTitle,
      contextTokens: latestEvent.liveContextTokens ?? latestEvent.contextTotal,
      preCompactTokens: latestEvent.type === 'CHECKPOINT' ? latestEvent.contextTotal : 0,
      justCompacted: latestEvent.type === 'CHECKPOINT',
      threshold: advice.recommendedCompact,
      ceiling: advice.observedCeiling,
      pct: Math.min(100, Math.round(((latestEvent.liveContextTokens ?? latestEvent.contextTotal) / advice.recommendedCompact) * 100)),
    } : null,
    thresholdAdvice: advice,
    conversations: allConvs.map((c) => ({ id: c.id, title: c.title, model: c.model, mtimeMs: c.mtimeMs })),
    convBreakdown: convSummaries.slice(0, 6),
    modelsBreakdown,
    lastRequestTs: allEvents[0]?.ts || null,
    hourly,
    daily: Object.fromEntries(dailyMap),
    recentEvents: scopedEvents.slice(0, 120),
    checkpointEvents: scopedEvents.filter((e) => e.type === 'CHECKPOINT').slice(0, 100),
    dropEvents: scopedEvents.filter((e) => e.cacheDrop && !e.afterCompaction).slice(0, 100),
    errorEvents: scopedEvents.filter((e) => e.isError).slice(0, 100),
  };
}

const BENIGN_CACHE_NOTES = new Set(['handoff_cold', 'handoff_ide_warmup', 'below_floor', 'tail_recompute']);
const EXPECTED_DROP_REASONS = new Set(['thinking_switch', 'model_switch', 'session_resume', 'ttl_expired', 'ssd_ttl_expired']);

function computeThresholdAdvice(events) {
  const now = Date.now();
  const recentCutoff = now - 14 * 24 * 60 * 60 * 1000;
  const recentEvs = events.filter((e) => (e.ts || 0) >= recentCutoff);
  const activeEvs = recentEvs.length >= 10 ? recentEvs : events;

  const allCpWithCtx = events.filter((e) => e.type === 'CHECKPOINT' && e.contextTotal > 50000);
  const recentCpWithCtx = activeEvs.filter((e) => e.type === 'CHECKPOINT' && e.contextTotal > 50000);
  const cpWithCtx = recentCpWithCtx.length >= 3 ? recentCpWithCtx : allCpWithCtx;
  const maxObserved = activeEvs.reduce((m, e) => Math.max(m, e.contextTotal || 0), 0);

  let observedCeiling;
  if (cpWithCtx.length >= 4) {
    // Use P75 so occasional early manual /compact runs do not drag down the true auto-compaction ceiling
    const sorted = cpWithCtx.map((e) => e.contextTotal).sort((a, b) => a - b);
    const p75Idx = Math.min(sorted.length - 1, Math.floor((sorted.length - 1) * 0.75));
    observedCeiling = Math.round(sorted[p75Idx]);
  } else if (cpWithCtx.length > 0) {
    observedCeiling = Math.round(cpWithCtx.reduce((s, e) => s + e.contextTotal, 0) / cpWithCtx.length);
  } else {
    observedCeiling = Math.max(COMPACT_THRESHOLD, maxObserved);
  }

  const nonCpDrops = activeEvs.filter((e) => e.cacheDrop && !e.afterCompaction);
  const unexpectedDrops = nonCpDrops.filter(
    (e) => !BENIGN_CACHE_NOTES.has(e.cacheNote || '') && !EXPECTED_DROP_REASONS.has(e.dropReason || '')
  );
  const activeLlmSteps = activeEvs.filter((e) => e.type !== 'CHECKPOINT' && !e.isError).length;
  const unexpectedDropRate = activeLlmSteps > 0 ? unexpectedDrops.length / activeLlmSteps : 0;

  const avgDropRewarm = nonCpDrops.length > 0
    ? Math.round(nonCpDrops.reduce((s, e) => s + e.input, 0) / nonCpDrops.length)
    : 0;
  const avgUnexpectedRewarm = unexpectedDrops.length > 0
    ? Math.round(unexpectedDrops.reduce((s, e) => s + e.input, 0) / unexpectedDrops.length)
    : 0;
  const highCtxDrops = nonCpDrops.filter((e) => (e.input + e.cacheRead) >= 120000 || e.input >= 80000);
  const highDropShare = nonCpDrops.length > 0
    ? Math.round((highCtxDrops.length / nonCpDrops.length) * 100)
    : 0;

  const normalSteps = activeEvs.filter((e) => !e.isError && !e.cacheDrop && e.input > 0 && e.input < 30000);
  const avgStepNewInput = normalSteps.length > 0
    ? Math.round(normalSteps.reduce((s, e) => s + e.input, 0) / normalSteps.length)
    : 3500;

  // Sweet spot: ~70%-78% of ceiling, tightened only by recent unexpected mid-session cache drops
  let ratio = 0.78;
  if (unexpectedDrops.length >= 5 && (unexpectedDropRate >= 0.03 || avgUnexpectedRewarm >= 80000)) {
    ratio = 0.74;
  }
  if (unexpectedDrops.length >= 5 && (unexpectedDropRate >= 0.06 || avgUnexpectedRewarm >= 120000)) {
    ratio = 0.70;
  }

  const rawRec = Math.max(120000, Math.min(observedCeiling - 30000, observedCeiling * ratio));
  const recommendedCompact = Math.round(rawRec / 10000) * 10000;
  const softWarn = Math.round((recommendedCompact * 0.8) / 10000) * 10000;

  return {
    softWarn,
    recommendedCompact,
    observedCeiling,
    maxObserved,
    cpSampleCount: cpWithCtx.length,
    nonCpDropCount: nonCpDrops.length,
    unexpectedDropCount: unexpectedDrops.length,
    avgDropRewarm,
    highDropShare,
    avgStepNewInput,
    windowDays: recentEvs.length >= 10 ? 14 : 0,
  };
}

const AUTO_COMPACT_PATH = join(PLUGIN_DATA_DIR, 'auto-compact.json');
const AUTO_COMPACT_LOCK_PATH = join(PLUGIN_DATA_DIR, 'auto-compact.lock');

export const DEFAULT_AUTO_COMPACT = {
  enabled: true,
  lang: 'auto', // 'auto' | 'en' | 'zh' | 'ja' | 'fr' | 'de'
  resolvedLang: '',
  thresholdMode: 'auto', // 'auto' | 'manual_next' | 'manual_fixed'
  thresholdK: 180,
  manualSetAt: 0,
  effectiveThresholdK: 180,
  effectiveThresholdReason: 'Auto-calculated by model & recent history',
  idleSeconds: 20,
  cooldownSeconds: 60,
  inputIdleSeconds: 12,
  mode: 'auto_handoff', // 'auto_handoff' | 'ui_send' | 'toast_confirm' | 'hook_block'
  sendKey: 'enter', // 'enter' | 'ctrl_enter'
  draftProtect: true,
  verifyCompactSend: true,
  subagentOffload: true,
  postCompactLedger: true,
  handoffArchiveOld: true,
  idleGuardEnabled: false,
  idleGuardMode: 'auto', // 'auto' | 'manual'
  idleGuardMinK: 120,
  idleGuardResetMin: 5,
  idleGuardMaxPerHour: 6,
  rtkPath: '',
  snoozedUntil: 0,
  lastTriggeredAt: 0,
  lastTriggeredConvId: '',
  lastTriggeredEventTs: 0,
  lastTriggeredStatus: '',
  lastSkipReason: '',
  lastSkipAt: 0,
  history: [],
};

const VALID_LANGS = new Set(['auto', 'en', 'zh', 'ja', 'fr', 'de']);
function detectOsLang() {
  const raw = (Intl.DateTimeFormat().resolvedOptions().locale || process.env.LANG || process.env.LC_ALL || 'en').toLowerCase();
  if (raw.startsWith('zh')) return 'zh';
  if (raw.startsWith('ja')) return 'ja';
  if (raw.startsWith('fr')) return 'fr';
  if (raw.startsWith('de')) return 'de';
  return 'en';
}
function resolveLang(cfg) {
  if (cfg?.lang && cfg.lang !== 'auto' && VALID_LANGS.has(cfg.lang)) return cfg.lang;
  if (cfg?.resolvedLang && cfg.resolvedLang !== 'auto' && VALID_LANGS.has(cfg.resolvedLang)) return cfg.resolvedLang;
  return detectOsLang();
}

const BACKEND_I18N = {
  en: {
    toastTitle: 'Context & Cache · Threshold Reached',
    toastConfirm: 'Compact (/compact)',
    toastLater: 'Later',
    toastLine1: (cur, th, m) => `Occupancy ${cur} / Threshold ${th}K (${m})`,
    toastLine2: 'Click Compact to send /compact now',
  },
  zh: {
    toastTitle: 'Context & Cache · 到达压缩阈值',
    toastConfirm: '确定压缩 (/compact)',
    toastLater: '暂不',
    toastLine1: (cur, th, m) => `当前占用 ${cur} / 阈值 ${th}K (${m})`,
    toastLine2: '点击「确定压缩」将立即发送 /compact',
  },
  ja: {
    toastTitle: 'Context & Cache · 圧縮しきい値に到達',
    toastConfirm: '今すぐ圧縮 (/compact)',
    toastLater: '後で',
    toastLine1: (cur, th, m) => `使用量 ${cur} / しきい値 ${th}K (${m})`,
    toastLine2: 'クリックして /compact を実行',
  },
  fr: {
    toastTitle: 'Context & Cache · Seuil atteint',
    toastConfirm: 'Compresser (/compact)',
    toastLater: 'Plus tard',
    toastLine1: (cur, th, m) => `Occupation ${cur} / Seuil ${th}K (${m})`,
    toastLine2: 'Cliquez pour envoyer /compact',
  },
  de: {
    toastTitle: 'Context & Cache · Schwellenwert erreicht',
    toastConfirm: 'Komprimieren (/compact)',
    toastLater: 'Später',
    toastLine1: (cur, th, m) => `Auslastung ${cur} / Schwelle ${th}K (${m})`,
    toastLine2: 'Klicken, um /compact auszuführen',
  },
};

const VALID_MODES = new Set(['ui_send', 'toast_confirm', 'hook_block', 'auto_handoff']);
const VALID_SEND_KEYS = new Set(['enter', 'ctrl_enter']);
const VALID_THRESHOLD_MODES = new Set(['auto', 'manual_next', 'manual_fixed']);

let autoCompactDiskLoaded = false;

function normalizeLoadedConfig(parsed) {
  const merged = {
    ...DEFAULT_AUTO_COMPACT,
    ...parsed,
    history: Array.isArray(parsed.history) ? parsed.history.slice(0, 30) : [],
  };
  if (!VALID_MODES.has(merged.mode)) merged.mode = 'auto_handoff';
  return merged;
}

function loadAutoCompactConfig(previousCfg = null) {
  const res = readJsonSafe(AUTO_COMPACT_PATH, { retries: 4, retryDelayMs: 25 });
  if (res.ok && res.exists && res.data && typeof res.data === 'object') {
    autoCompactDiskLoaded = true;
    return normalizeLoadedConfig(res.data);
  }
  if (res.ok && !res.exists) {
    autoCompactDiskLoaded = true;
    return { ...DEFAULT_AUTO_COMPACT };
  }
  // File exists on disk but could not be read/parsed after retries:
  // NEVER reset to DEFAULT_AUTO_COMPACT (would revert ui_send -> auto_handoff and wipe history).
  return previousCfg || null;
}

function saveAutoCompactConfig(cfg, { forceUserWrite = false } = {}) {
  try {
    if (!forceUserWrite && !autoCompactDiskLoaded && existsSync(AUTO_COMPACT_PATH)) {
      return false;
    }
    const res = writeJsonAtomic(AUTO_COMPACT_PATH, cfg, { retries: 5, retryDelayMs: 25 });
    if (res.ok) {
      autoCompactDiskLoaded = true;
      try { autoCompactConfigMtime = statSync(AUTO_COMPACT_PATH).mtimeMs; } catch {}
      return true;
    }
  } catch {}
  return false;
}

const initialAutoCompactConfig = loadAutoCompactConfig(null);
let autoCompactConfig = initialAutoCompactConfig || { ...DEFAULT_AUTO_COMPACT };
let autoCompactConfigMtime = 0;
if (initialAutoCompactConfig && existsSync(AUTO_COMPACT_PATH)) {
  try { autoCompactConfigMtime = statSync(AUTO_COMPACT_PATH).mtimeMs; } catch {}
}
let autoCompactRunning = false;

const runtimeDiagnostics = {
  lastEvaluatedAt: 0,
  lastSkipReason: autoCompactConfig.lastSkipReason || '',
  lastSkipAt: autoCompactConfig.lastSkipAt || 0,
  lastSkipMessage: '',
  unverifiedRetryUntil: 0,
  lastUnverifiedConvId: '',
  unverifiedAttempts: {},
  deferredUntil: 0,
  lastCandidatesMtimeSig: 0,
};

function syncAutoCompactConfigFromDisk(force = false) {
  try {
    if (!existsSync(AUTO_COMPACT_PATH)) return;
    const st = statSync(AUTO_COMPACT_PATH);
    if (force || !autoCompactDiskLoaded || st.mtimeMs !== autoCompactConfigMtime) {
      const next = loadAutoCompactConfig(autoCompactDiskLoaded ? autoCompactConfig : null);
      if (next) {
        autoCompactConfig = next;
        autoCompactConfigMtime = st.mtimeMs;
      }
    }
  } catch {}
}

export function writeSidecarHeartbeat(heartbeatPath = SIDECAR_HEARTBEAT_PATH, pid = process.pid) {
  try {
    mkdirSync(dirname(heartbeatPath), { recursive: true });
    return writeJsonAtomic(heartbeatPath, { pid, ts: Date.now() }, { retries: 2, retryDelayMs: 10 }).ok;
  } catch {
    return false;
  }
}

export function clearSidecarHeartbeat(heartbeatPath = SIDECAR_HEARTBEAT_PATH, pid = process.pid) {
  try {
    const res = readJsonSafe(heartbeatPath, { retries: 1, retryDelayMs: 5 });
    if (res.ok && res.exists && Number(res.data?.pid) === Number(pid)) {
      unlinkSync(heartbeatPath);
    }
  } catch {}
}

function isPidAlive(pid) {
  const num = Number(pid);
  if (!Number.isInteger(num) || num <= 0) return false;
  try {
    process.kill(num, 0);
    return true;
  } catch (err) {
    return err?.code === 'EPERM';
  }
}

export function isSidecarPollerAlive(maxAgeMs = 15000, heartbeatPath = SIDECAR_HEARTBEAT_PATH) {
  try {
    const res = readJsonSafe(heartbeatPath, { retries: 1, retryDelayMs: 5 });
    if (!res.ok || !res.exists || !res.data || typeof res.data !== 'object') return false;
    const pid = Number(res.data.pid);
    const ts = Number(res.data.ts);
    if (!Number.isInteger(pid) || pid <= 0 || pid === process.pid) return false;
    if (!Number.isFinite(ts) || Date.now() - ts > maxAgeMs) return false;
    return isPidAlive(pid);
  } catch {
    return false;
  }
}

export function acquireCrossProcessLock(staleMs = 30000) {
  try {
    mkdirSync(PLUGIN_DATA_DIR, { recursive: true });
  } catch {}
  for (let attempt = 0; attempt < 2; attempt++) {
    let fd;
    try {
      fd = openSync(AUTO_COMPACT_LOCK_PATH, 'wx');
      try {
        writeFileSync(fd, JSON.stringify({ pid: process.pid, ts: Date.now() }), 'utf-8');
      } finally {
        try { closeSync(fd); } catch {}
      }
      return true;
    } catch (err) {
      if (err && err.code === 'EEXIST') {
        if (attempt === 0) {
          let shouldReclaim = false;
          try {
            const st = statSync(AUTO_COMPACT_LOCK_PATH);
            if (Date.now() - st.mtimeMs > staleMs) {
              shouldReclaim = true;
            } else {
              try {
                const raw = readFileSync(AUTO_COMPACT_LOCK_PATH, 'utf-8');
                const parsed = JSON.parse(raw);
                const lockPid = Number(parsed?.pid);
                if (Number.isInteger(lockPid) && lockPid > 0 && !isPidAlive(lockPid)) {
                  shouldReclaim = true;
                }
              } catch {}
            }
            if (shouldReclaim) {
              try { unlinkSync(AUTO_COMPACT_LOCK_PATH); } catch {}
              continue;
            }
          } catch (statErr) {
            if (statErr && statErr.code === 'ENOENT') continue;
          }
        }
        return false;
      }
      return false;
    }
  }
  return false;
}

export function releaseCrossProcessLock() {
  try {
    unlinkSync(AUTO_COMPACT_LOCK_PATH);
  } catch {}
}

function stripHandoffPrefix(text) {
  return String(text || '')
    .trim()
    .replace(/^\[(?:接力|已接力|handoff)\]\s*/i, '')
    .trim();
}

export function extractTitleTokens(text) {
  const s = stripHandoffPrefix(text).toLowerCase();
  const stopWords = new Set([
    'outside', 'project', 'antigravity', 'context', 'cache', 'model',
    'auto', 'handoff', 'summary', 'conversation', '接力', '已接力',
  ]);
  const tokens = new Set();
  for (const m of s.matchAll(/[a-z0-9]{4,}/g)) {
    if (!stopWords.has(m[0])) tokens.add(m[0]);
  }
  const cjk = s.match(/[\u4e00-\u9fff]{2,}/g) || [];
  for (const seg of cjk) {
    if (stopWords.has(seg)) continue;
    if (seg.length <= 6) {
      tokens.add(seg);
    } else {
      for (let i = 0; i <= seg.length - 3; i += 2) {
        const sub = seg.slice(i, i + 3);
        if (!stopWords.has(sub)) tokens.add(sub);
      }
    }
  }
  return [...tokens].slice(0, 14);
}

export function parseAntigravityWindowTitle(fgTitle) {
  const raw = String(fgTitle || '').trim();
  const noApp = raw.replace(/\s*[-–—]\s*Antigravity\s*$/i, '').trim();
  const fullConvPart = noApp.toLowerCase();
  const strippedConvPart = noApp.replace(/\s+-\s+[^-]+$/, '').trim().toLowerCase();
  const trimEllipsis = (s) => s.replace(/(?:\.{2,}|…)+$/, '').trim();
  return {
    raw,
    noApp,
    fullConvPart,
    strippedConvPart,
    fullPrefix: trimEllipsis(fullConvPart),
    strippedPrefix: trimEllipsis(strippedConvPart),
  };
}

function scoreCandidateAgainstWindowTitle(parsed, cand) {
  const rawTitle = String(cand?.title || '').trim();
  const tLower = rawTitle.toLowerCase();
  const cleanLower = stripHandoffPrefix(rawTitle).toLowerCase();
  const tokens = Array.isArray(cand?.tokens) ? cand.tokens : extractTitleTokens(rawTitle);

  const forms = [];
  if (tLower) forms.push(tLower);
  if (cleanLower && cleanLower !== tLower) forms.push(cleanLower);

  let bestScore = 0;
  for (const f of forms) {
    if (f === parsed.strippedConvPart || f === parsed.fullConvPart) {
      const sc = 1000 + f.length;
      if (sc > bestScore) bestScore = sc;
    } else if (
      (parsed.strippedPrefix.length >= 2 && f.startsWith(parsed.strippedPrefix)) ||
      (parsed.fullPrefix.length >= 2 && f.startsWith(parsed.fullPrefix)) ||
      (f.length >= 2 && parsed.strippedConvPart.startsWith(f))
    ) {
      const matchLen = Math.min(f.length, Math.max(parsed.strippedPrefix.length, parsed.fullPrefix.length));
      const sc = 800 + matchLen;
      if (sc > bestScore) bestScore = sc;
    } else if (
      f.length >= 2 &&
      (parsed.fullConvPart.includes(f) || parsed.strippedConvPart.includes(f))
    ) {
      const sc = 500 + f.length;
      if (sc > bestScore) bestScore = sc;
    }
  }

  if (bestScore === 0 && tokens.length > 0) {
    let overlap = 0;
    for (const k of tokens) {
      if (k && parsed.fullConvPart.includes(String(k).toLowerCase())) overlap++;
    }
    if (overlap > 0) bestScore = overlap * 100;
  }
  return bestScore;
}

export function matchForegroundTitleToCandidates(fgTitle, eligibleCandidates = [], otherCandidates = []) {
  const parsed = parseAntigravityWindowTitle(fgTitle);
  let bestEligible = null;
  let bestEligibleScore = 0;
  for (const cand of eligibleCandidates || []) {
    const score = scoreCandidateAgainstWindowTitle(parsed, cand);
    if (score > bestEligibleScore) {
      bestEligibleScore = score;
      bestEligible = cand;
    }
  }
  let bestOther = null;
  let bestOtherScore = 0;
  for (const cand of otherCandidates || []) {
    const score = scoreCandidateAgainstWindowTitle(parsed, cand);
    if (score > bestOtherScore) {
      bestOtherScore = score;
      bestOther = cand;
    }
  }
  if (!bestEligible || bestEligibleScore <= 0) {
    return { matched: null, score: 0, otherScore: bestOtherScore, reason: 'DEFERRED_WRONG_CONVERSATION' };
  }
  if (bestOther && bestOtherScore > bestEligibleScore) {
    return { matched: null, score: bestEligibleScore, otherScore: bestOtherScore, other: bestOther, reason: 'DEFERRED_WRONG_CONVERSATION' };
  }
  return { matched: bestEligible, score: bestEligibleScore, otherScore: bestOtherScore, reason: 'MATCHED' };
}

export function formatPowerShellError(err, stderr = '') {
  const cleanStderr = String(stderr || '')
    .replace(/#< CLIXML[\s\S]*/i, '')
    .trim();
  const rawMsg = cleanStderr || String(err?.message || 'PowerShell execution failed').trim();
  const singleLine = rawMsg
    .split(/\r?\n/)
    .map((s) => s.trim())
    .filter(Boolean)
    .join(' ')
    .slice(0, 220);
  const code = err?.code !== undefined && err?.code !== null ? err.code : 'unknown';
  const signal = err?.signal || 'none';
  const reason = err?.killed ? 'EXEC_TIMEOUT' : 'EXEC_ERROR';
  return {
    ok: false,
    reason,
    message: `[code=${code} signal=${signal}] ${singleLine || 'PowerShell execution failed'}`,
  };
}

export function runPowerShellCompact(mode, toastMeta = null, options = {}) {
  const platform = options.platform || process.platform;
  if (platform !== 'win32' && !options._execFile) {
    return Promise.resolve({
      ok: false,
      reason: 'UNSUPPORTED_PLATFORM',
      message: 'PowerShell compact helper is only available on Windows (win32).',
    });
  }
  const requireForeground = Boolean(options.requireForeground);
  const minInputIdleMs = Math.max(0, Number(options.minInputIdleMs) || 0);
  const draftProtect = options.draftProtect !== false;
  const keepClipboard = Boolean(options.keepClipboard);
  const targetTokens = Array.isArray(options.targetTokens) ? options.targetTokens : [];
  const otherTokens = Array.isArray(options.otherTokens) ? options.otherTokens : [];
  const targetTitle = String(options.targetTitle || '').trim();
  const rawCandidates = Array.isArray(options.candidates) && options.candidates.length > 0
    ? options.candidates
    : (targetTitle || targetTokens.length > 0
        ? [{ convId: String(options.targetConvId || ''), title: targetTitle, tokens: targetTokens }]
        : []);
  const normalizedCandidates = rawCandidates.map((c) => {
    const title = String(c?.title || '').trim();
    const tokens = Array.isArray(c?.tokens) ? c.tokens : extractTitleTokens(title);
    return {
      convId: String(c?.convId || ''),
      title,
      titleLower: title.toLowerCase(),
      cleanLower: stripHandoffPrefix(title).toLowerCase(),
      tokens: tokens.map((t) => String(t).toLowerCase()).filter(Boolean),
    };
  });
  const rawOtherCandidates = Array.isArray(options.otherCandidates)
    ? options.otherCandidates
    : (otherTokens.length > 0 ? [{ convId: '', title: '', tokens: otherTokens }] : []);
  const normalizedOtherCandidates = rawOtherCandidates.map((c) => {
    const title = String(c?.title || '').trim();
    const tokens = Array.isArray(c?.tokens) ? c.tokens : extractTitleTokens(title);
    return {
      convId: String(c?.convId || ''),
      title,
      titleLower: title.toLowerCase(),
      cleanLower: stripHandoffPrefix(title).toLowerCase(),
      tokens: tokens.map((t) => String(t).toLowerCase()).filter(Boolean),
    };
  });
  const candJsonB64 = Buffer.from(JSON.stringify(normalizedCandidates), 'utf8').toString('base64');
  const otherCandJsonB64 = Buffer.from(JSON.stringify(normalizedOtherCandidates), 'utf8').toString('base64');
  const firstDispName = (normalizedCandidates[0]?.title || targetTitle || '目标会话').replace(/'/g, "''");
  const sendKey = VALID_SEND_KEYS.has(options.sendKey)
    ? options.sendKey
    : (VALID_SEND_KEYS.has(autoCompactConfig.sendKey) ? autoCompactConfig.sendKey : 'enter');
  const submitKeySeq = sendKey === 'ctrl_enter' ? '^{ENTER}' : '{ENTER}';
  return new Promise((resolve) => {
    const win32CSharpClassLines = [
      'public class Win32 {',
      '  public const uint INPUT_KEYBOARD = 1;',
      '  public const uint KEYEVENTF_KEYUP = 0x0002;',
      '  public const uint KEYEVENTF_UNICODE = 0x0004;',
      '  [StructLayout(LayoutKind.Sequential)]',
      '  public struct LASTINPUTINFO { public uint cbSize; public uint dwTime; }',
      '  [StructLayout(LayoutKind.Sequential)]',
      '  public struct MOUSEINPUT { public int dx; public int dy; public uint mouseData; public uint dwFlags; public uint time; public IntPtr dwExtraInfo; }',
      '  [StructLayout(LayoutKind.Sequential)]',
      '  public struct KEYBDINPUT { public ushort wVk; public ushort wScan; public uint dwFlags; public uint time; public IntPtr dwExtraInfo; }',
      '  [StructLayout(LayoutKind.Sequential)]',
      '  public struct HARDWAREINPUT { public uint uMsg; public ushort wParamL; public ushort wParamH; }',
      '  [StructLayout(LayoutKind.Explicit)]',
      '  public struct INPUTUNION {',
      '    [FieldOffset(0)] public MOUSEINPUT mi;',
      '    [FieldOffset(0)] public KEYBDINPUT ki;',
      '    [FieldOffset(0)] public HARDWAREINPUT hi;',
      '  }',
      '  [StructLayout(LayoutKind.Sequential)]',
      '  public struct INPUT { public uint type; public INPUTUNION u; }',
      '  [DllImport("user32.dll")] public static extern bool SetForegroundWindow(IntPtr hWnd);',
      '  [DllImport("user32.dll")] public static extern bool ShowWindow(IntPtr hWnd, int nCmdShow);',
      '  [DllImport("user32.dll")] public static extern IntPtr GetForegroundWindow();',
      '  [DllImport("user32.dll")] public static extern uint GetWindowThreadProcessId(IntPtr hWnd, out uint lpdwProcessId);',
      '  [DllImport("user32.dll")] public static extern bool GetLastInputInfo(ref LASTINPUTINFO plii);',
      '  [DllImport("user32.dll", SetLastError = true)] public static extern uint SendInput(uint nInputs, INPUT[] pInputs, int cbSize);',
      '  public static uint GetInputIdleMs() {',
      '    LASTINPUTINFO lii = new LASTINPUTINFO();',
      '    lii.cbSize = (uint)Marshal.SizeOf(typeof(LASTINPUTINFO));',
      '    if (!GetLastInputInfo(ref lii)) return 999999;',
      '    return unchecked((uint)Environment.TickCount - lii.dwTime);',
      '  }',
      '  public static uint SendUnicodeChar(char ch) {',
      '    INPUT[] inputs = new INPUT[2];',
      '    inputs[0].type = INPUT_KEYBOARD;',
      '    inputs[0].u.ki.wVk = 0;',
      '    inputs[0].u.ki.wScan = (ushort)ch;',
      '    inputs[0].u.ki.dwFlags = KEYEVENTF_UNICODE;',
      '    inputs[1].type = INPUT_KEYBOARD;',
      '    inputs[1].u.ki.wVk = 0;',
      '    inputs[1].u.ki.wScan = (ushort)ch;',
      '    inputs[1].u.ki.dwFlags = KEYEVENTF_UNICODE | KEYEVENTF_KEYUP;',
      '    return SendInput((uint)inputs.Length, inputs, Marshal.SizeOf(typeof(INPUT)));',
      '  }',
      '  public static void SendUnicodeText(string text, int delayMs) {',
      '    if (string.IsNullOrEmpty(text)) return;',
      '    for (int i = 0; i < text.Length; i++) {',
      '      SendUnicodeChar(text[i]);',
      '      if (delayMs > 0) System.Threading.Thread.Sleep(delayMs);',
      '    }',
      '  }',
      '}',
    ];
    const uiaHelpers = [
      'Add-Type -AssemblyName UIAutomationClient -ErrorAction SilentlyContinue',
      'Add-Type -AssemblyName UIAutomationTypes -ErrorAction SilentlyContinue',
      'function Get-UiaText($el) {',
      '  if ($null -eq $el) { return "" }',
      '  try {',
      '    $vp = $null',
      '    if ($el.TryGetCurrentPattern([System.Windows.Automation.ValuePattern]::Pattern, [ref]$vp)) {',
      '      $v = ([string]$vp.Current.Value) -replace "[\\u200B-\\u200D\\uFEFF]", ""',
      '      return $v.Trim()',
      '    }',
      '  } catch {}',
      '  try {',
      '    $tp = $null',
      '    if ($el.TryGetCurrentPattern([System.Windows.Automation.TextPattern]::Pattern, [ref]$tp)) {',
      '      $t = (([string]$tp.DocumentRange.GetText(256)) -replace "[\\u200B-\\u200D\\uFEFF]", "").Trim()',
      '      $nm = ([string]$el.Current.Name).Trim()',
      '      if ($nm -and $t -eq $nm) { return "" }',
      '      return $t',
      '    }',
      '  } catch {}',
      '  return ""',
      '}',
      'function Find-AgyChatInput($rootEl) {',
      '  if ($null -eq $rootEl) { return $null }',
      '  $winRect = $rootEl.Current.BoundingRectangle',
      '  $comboCond = New-Object System.Windows.Automation.PropertyCondition([System.Windows.Automation.AutomationElement]::ControlTypeProperty, [System.Windows.Automation.ControlType]::ComboBox)',
      '  $editCond = New-Object System.Windows.Automation.PropertyCondition([System.Windows.Automation.AutomationElement]::ControlTypeProperty, [System.Windows.Automation.ControlType]::Edit)',
      '  $inputCond = New-Object System.Windows.Automation.OrCondition($comboCond, $editCond)',
      '  $cands = $rootEl.FindAll([System.Windows.Automation.TreeScope]::Descendants, $inputCond)',
      '  $bestEl = $null',
      '  $bestScore = -999999',
      '  foreach ($ed in $cands) {',
      '    try {',
      '      if (-not $ed.Current.IsKeyboardFocusable -or $ed.Current.IsOffscreen) { continue }',
      '      $nm = [string]$ed.Current.Name',
      '      if ($nm -match "地址栏|Address|Search|搜索|検索|Rechercher|Suchen|Filter|筛选|Terminal|终端|Command Palette|Access token|Password") { continue }',
      '      $er = $ed.Current.BoundingRectangle',
      '      if ($er.Width -lt 140 -or $er.Height -le 0) { continue }',
      '      $isChatName = ($nm -match "消息输入框|Message input|Ask anything|Chat input|メッセージ|Envoyer|Nachricht")',
      '      $inBottom = ($winRect.Height -le 0) -or ($er.Top -gt ($winRect.Top + $winRect.Height * 0.45))',
      '      if (-not $isChatName -and -not $inBottom) { continue }',
      '      $score = [int]$er.Top + [int]($er.Width * 0.1) + $(if ($isChatName) { 5000 } else { 0 })',
      '      if ($score -gt $bestScore) { $bestScore = $score; $bestEl = $ed }',
      '    } catch {}',
      '  }',
      '  return $bestEl',
      '}',
      'function Test-AgyComposerBusy($chatEl) {',
      '  if ($null -eq $chatEl) { return $false }',
      '  $btnCond = New-Object System.Windows.Automation.PropertyCondition([System.Windows.Automation.AutomationElement]::ControlTypeProperty, [System.Windows.Automation.ControlType]::Button)',
      '  $cur = $chatEl',
      '  for ($depth = 0; $depth -lt 2; $depth++) {',
      '    try {',
      '      $cur = [System.Windows.Automation.TreeWalker]::ControlViewWalker.GetParent($cur)',
      '      if ($null -eq $cur) { break }',
      '      $btns = $cur.FindAll([System.Windows.Automation.TreeScope]::Descendants, $btnCond)',
      '      foreach ($b in $btns) {',
      '        try {',
      '          if (-not $b.Current.IsEnabled -or $b.Current.IsOffscreen) { continue }',
      '          $cls = [string]$b.Current.ClassName',
      '          $nm = [string]$b.Current.Name',
      '          if ($cls -match "agy-stop-button" -or $nm -match "取消\\s*\\(Ctrl\\+D\\)|Cancel\\s*\\(Ctrl\\+D\\)|停止生成|Stop generating") {',
      '            return $true',
      '          }',
      '        } catch {}',
      '      }',
      '    } catch { break }',
      '  }',
      '  return $false',
      '}',
      'function Test-AgyComboExpanded($chatEl) {',
      '  if ($null -eq $chatEl) { return $false }',
      '  try {',
      '    $ecp = $null',
      '    if ($chatEl.TryGetCurrentPattern([System.Windows.Automation.ExpandCollapsePattern]::Pattern, [ref]$ecp)) {',
      '      return ([string]$ecp.Current.ExpandCollapseState -eq "Expanded")',
      '    }',
      '  } catch {}',
      '  return $false',
      '}',
      'function Find-AgyCompactMenuItem($rootEl) {',
      '  if ($null -eq $rootEl) { return $null }',
      '  $liCond = New-Object System.Windows.Automation.PropertyCondition([System.Windows.Automation.AutomationElement]::ControlTypeProperty, [System.Windows.Automation.ControlType]::ListItem)',
      '  $miCond = New-Object System.Windows.Automation.PropertyCondition([System.Windows.Automation.AutomationElement]::ControlTypeProperty, [System.Windows.Automation.ControlType]::MenuItem)',
      '  $anyItem = New-Object System.Windows.Automation.OrCondition($liCond, $miCond)',
      '  $listCond = New-Object System.Windows.Automation.PropertyCondition([System.Windows.Automation.AutomationElement]::ControlTypeProperty, [System.Windows.Automation.ControlType]::List)',
      '  $menuCond = New-Object System.Windows.Automation.PropertyCondition([System.Windows.Automation.AutomationElement]::ControlTypeProperty, [System.Windows.Automation.ControlType]::Menu)',
      '  $containerCond = New-Object System.Windows.Automation.OrCondition($listCond, $menuCond)',
      '  $btnCond = New-Object System.Windows.Automation.PropertyCondition([System.Windows.Automation.AutomationElement]::ControlTypeProperty, [System.Windows.Automation.ControlType]::Button)',
      '  $nameRe = "(?i)(^/?compact\\b|\\bcompact\\b.*(压缩|compress|context|convers)|压缩上下文)"',
      '  $script:compactMenuBestEl = $null',
      '  $script:compactMenuBestScore = -1',
      '  $checkCand = {',
      '    param($el, $baseScore)',
      '    try {',
      '      if ($el.Current.IsOffscreen) { return }',
      '      $nm = ([string]$el.Current.Name).Trim()',
      '      if (-not $nm -or $nm -notmatch $nameRe) { return }',
      '      $sc = $baseScore',
      '      if ($nm -match "(?i)^/?compact\\b") { $sc += 50 }',
      '      if ($nm -match "压缩|compress|context|convers") { $sc += 20 }',
      '      if ($sc -gt $script:compactMenuBestScore) { $script:compactMenuBestScore = $sc; $script:compactMenuBestEl = $el }',
      '    } catch {}',
      '  }',
      '  try {',
      '    $items = $rootEl.FindAll([System.Windows.Automation.TreeScope]::Descendants, $anyItem)',
      '    foreach ($it in $items) { & $checkCand $it 100 }',
      '  } catch {}',
      '  if ($null -eq $script:compactMenuBestEl) {',
      '    try {',
      '      $containers = $rootEl.FindAll([System.Windows.Automation.TreeScope]::Descendants, $containerCond)',
      '      foreach ($ct in $containers) {',
      '        try {',
      '          if ($ct.Current.IsOffscreen) { continue }',
      '          $btns = $ct.FindAll([System.Windows.Automation.TreeScope]::Descendants, $btnCond)',
      '          foreach ($b in $btns) { & $checkCand $b 60 }',
      '        } catch {}',
      '      }',
      '    } catch {}',
      '  }',
      '  return $script:compactMenuBestEl',
      '}',
      'function Type-AgyUnicode($text, $delayMs) {',
      '  if (-not $text) { return }',
      '  foreach ($ch in $text.ToCharArray()) {',
      '    [Win32]::SendUnicodeChar($ch) | Out-Null',
      '    if ($delayMs -gt 0) { Start-Sleep -Milliseconds $delayMs }',
      '  }',
      '}',
      'function Clear-AgyChatInput() {',
      '  [System.Windows.Forms.SendKeys]::SendWait("^a")',
      '  Start-Sleep -Milliseconds 60',
      '  [System.Windows.Forms.SendKeys]::SendWait("{BACKSPACE}")',
      '  Start-Sleep -Milliseconds 100',
      '}',
      'function Invoke-AgySlashCompact($rootEl, $chatEl, $submitKeySeq) {',
      '  $expanded = $false',
      '  $menuItem = $null',
      '  [Win32]::SendUnicodeChar([char]"/") | Out-Null',
      '  Start-Sleep -Milliseconds 180',
      '  Type-AgyUnicode "compact" 30',
      '  for ($i = 0; $i -lt 9; $i++) {',
      '    Start-Sleep -Milliseconds 100',
      '    $expanded = Test-AgyComboExpanded $chatEl',
      '    $menuItem = Find-AgyCompactMenuItem $rootEl',
      '    if ($expanded -or ($null -ne $menuItem)) { break }',
      '  }',
      '  if ((-not $expanded) -and ($null -eq $menuItem)) {',
      '    Clear-AgyChatInput',
      '    [System.Windows.Forms.SendKeys]::SendWait("/")',
      '    Start-Sleep -Milliseconds 240',
      '    Type-AgyUnicode "compact" 30',
      '    for ($i = 0; $i -lt 9; $i++) {',
      '      Start-Sleep -Milliseconds 100',
      '      $expanded = Test-AgyComboExpanded $chatEl',
      '      $menuItem = Find-AgyCompactMenuItem $rootEl',
      '      if ($expanded -or ($null -ne $menuItem)) { break }',
      '    }',
      '  }',
      '  if ((-not $expanded) -and ($null -eq $menuItem)) {',
      '    Clear-AgyChatInput',
      '    return @{ ok = $false; deferred = $true; reason = "DEFERRED_SLASH_MENU_NOT_OPEN"; message = "输入 /compact 后未检测到斜杠命令下拉菜单，已自动清空输入框避免以纯文本发给模型" }',
      '  }',
      '  $selectedViaUia = $false',
      '  if ($null -ne $menuItem) {',
      '    try {',
      '      $inv = $null',
      '      if ($menuItem.TryGetCurrentPattern([System.Windows.Automation.InvokePattern]::Pattern, [ref]$inv)) {',
      '        $inv.Invoke()',
      '        $selectedViaUia = $true',
      '      }',
      '    } catch {}',
      '    if (-not $selectedViaUia) {',
      '      try {',
      '        $sel = $null',
      '        if ($menuItem.TryGetCurrentPattern([System.Windows.Automation.SelectionItemPattern]::Pattern, [ref]$sel)) {',
      '          $sel.Select()',
      '          $selectedViaUia = $true',
      '        }',
      '      } catch {}',
      '    }',
      '  }',
      '  if (-not $selectedViaUia) {',
      '    [System.Windows.Forms.SendKeys]::SendWait("{ENTER}")',
      '  }',
      '  for ($j = 0; $j -lt 5; $j++) {',
      '    Start-Sleep -Milliseconds 100',
      '    if (-not (Test-AgyComboExpanded $chatEl)) { break }',
      '  }',
      '  Start-Sleep -Milliseconds 160',
      '  [System.Windows.Forms.SendKeys]::SendWait($submitKeySeq)',
      '  Start-Sleep -Milliseconds 150',
      '  return @{ ok = $true; selectedViaUia = $selectedViaUia }',
      '}',
    ];
    const sendKeysLines = [
      '$procs = @(Get-Process | Where-Object { $_.MainWindowHandle -ne 0 -and ($_.ProcessName -match "antigravity" -or $_.MainWindowTitle -match "Antigravity") })',
      'if ($procs.Count -eq 0) {',
      '  @{ ok = $false; reason = "NO_WINDOW_HANDLE"; message = "未检测到 Antigravity 桌面窗口句柄（请确认 Antigravity 窗口可见或改用 Hook 护航/硬拦截模式）" } | ConvertTo-Json -Compress',
      '  exit 0',
      '}',
      '$fg = [Win32]::GetForegroundWindow()',
      '$fgMatch = $procs | Where-Object { $_.MainWindowHandle -eq $fg } | Select-Object -First 1',
      '$fgNonDash = if ($null -ne $fgMatch -and $fgMatch.MainWindowTitle -notmatch "^Context & Cache") { $fgMatch } else { $null }',
      '$chatMatch = $procs | Where-Object { $_.MainWindowTitle -notmatch "^Context & Cache" } | Select-Object -First 1',
      ...(requireForeground
        ? [
            '$proc = if ($null -ne $fgMatch) { $fgMatch } elseif ($null -ne $chatMatch) { $chatMatch } else { $procs[0] }',
            '$fgPid = [uint32]0',
            '[Win32]::GetWindowThreadProcessId($fg, [ref]$fgPid) | Out-Null',
            '$fgProc = if ($fgPid -gt 0) { Get-Process -Id $fgPid -ErrorAction SilentlyContinue } else { $null }',
            '$isAgyForeground = ($null -ne $fgMatch) -or ($null -ne $fgProc -and ($fgProc.ProcessName -match "antigravity" -or $fgProc.MainWindowTitle -match "Antigravity"))',
            'if (-not $isAgyForeground) {',
            '  @{ ok = $false; deferred = $true; reason = "DEFERRED_NOT_FOREGROUND"; message = "Antigravity 当前不在前台，已静默挂起（不抢占其他窗口焦点）" } | ConvertTo-Json -Compress',
            '  exit 0',
            '}',
            'if ($proc.MainWindowTitle -match "^Context & Cache") {',
            '  @{ ok = $false; deferred = $true; reason = "DEFERRED_DASHBOARD_TAB"; message = "当前停留在 Context & Cache 全屏面板页，待切回聊天会话页后自动发送" } | ConvertTo-Json -Compress',
            '  exit 0',
            '}',
            '$fgTitle = [string]$proc.MainWindowTitle',
            "$noApp = ($fgTitle -replace '\\s*[-–—]\\s*Antigravity\\s*$', '').Trim()",
            '$fullConvPart = $noApp.ToLower()',
            "$strippedConvPart = ($noApp -replace '\\s+\\-\\s+[^-]+$', '').Trim().ToLower()",
            "$fullPrefix = ($fullConvPart -replace '(?:\\.{2,}|…)+$', '').Trim()",
            "$strippedPrefix = ($strippedConvPart -replace '(?:\\.{2,}|…)+$', '').Trim()",
            `$candJson = [System.Text.Encoding]::UTF8.GetString([Convert]::FromBase64String('${candJsonB64}'))`,
            `$otherJson = [System.Text.Encoding]::UTF8.GetString([Convert]::FromBase64String('${otherCandJsonB64}'))`,
            '$candsRaw = $candJson | ConvertFrom-Json',
            '$cands = if ($null -eq $candsRaw) { @() } elseif ($candsRaw -is [System.Array]) { $candsRaw } else { @($candsRaw) }',
            '$othersRaw = $otherJson | ConvertFrom-Json',
            '$others = if ($null -eq $othersRaw) { @() } elseif ($othersRaw -is [System.Array]) { $othersRaw } else { @($othersRaw) }',
            'function Score-AgyTitleCand($c) {',
            '  if ($null -eq $c) { return 0 }',
            '  $forms = @()',
            '  $tl = [string]$c.titleLower',
            '  $cl = [string]$c.cleanLower',
            '  if ($tl.Length -gt 0) { $forms += $tl }',
            '  if ($cl.Length -gt 0 -and $cl -ne $tl) { $forms += $cl }',
            '  $best = 0',
            '  foreach ($f in $forms) {',
            '    if ($f -eq $strippedConvPart -or $f -eq $fullConvPart) {',
            '      $sc = 1000 + $f.Length; if ($sc -gt $best) { $best = $sc }',
            '    } elseif (($strippedPrefix.Length -ge 2 -and $f.StartsWith($strippedPrefix)) -or ($fullPrefix.Length -ge 2 -and $f.StartsWith($fullPrefix)) -or ($f.Length -ge 2 -and $strippedConvPart.StartsWith($f))) {',
            '      $ml = [Math]::Min($f.Length, [Math]::Max($strippedPrefix.Length, $fullPrefix.Length))',
            '      $sc = 800 + $ml; if ($sc -gt $best) { $best = $sc }',
            '    } elseif ($f.Length -ge 2 -and ($fullConvPart.Contains($f) -or $strippedConvPart.Contains($f))) {',
            '      $sc = 500 + $f.Length; if ($sc -gt $best) { $best = $sc }',
            '    }',
            '  }',
            '  if ($best -eq 0 -and $null -ne $c.tokens) {',
            '    $ov = 0',
            '    foreach ($k in $c.tokens) { $ks = [string]$k; if ($ks -and $fullConvPart.Contains($ks)) { $ov++ } }',
            '    if ($ov -gt 0) { $best = $ov * 100 }',
            '  }',
            '  return $best',
            '}',
            '$matchedConvId = ""',
            '$matchedConvTitle = ""',
            '$bestScore = 0',
            '$bestOtherScore = 0',
            'foreach ($c in $cands) { $sc = Score-AgyTitleCand $c; if ($sc -gt $bestScore) { $bestScore = $sc; $matchedConvId = [string]$c.convId; $matchedConvTitle = [string]$c.title } }',
            'foreach ($o in $others) { $sc = Score-AgyTitleCand $o; if ($sc -gt $bestOtherScore) { $bestOtherScore = $sc } }',
            'if (($cands.Count -gt 0 -and $bestScore -le 0) -or ($bestOtherScore -gt $bestScore)) {',
            `  $dispName = if ($cands.Count -eq 1 -and $cands[0].title) { [string]$cands[0].title } elseif ($cands.Count -gt 1) { ("共 " + $cands.Count + " 个待压缩会话") } else { '${firstDispName}' }`,
            '  @{ ok = $false; deferred = $true; reason = "DEFERRED_WRONG_CONVERSATION"; fgTitle = $fgTitle; message = ("前台对话 [" + $fgTitle + "] 与超阈值会话 [" + $dispName + "] 不匹配，已静默挂起避免误发") } | ConvertTo-Json -Compress',
            '  exit 0',
            '}',
            '$inputIdleMs = [Win32]::GetInputIdleMs()',
            `if ($inputIdleMs -lt ${minInputIdleMs}) {`,
            '  @{ ok = $false; deferred = $true; reason = "DEFERRED_USER_ACTIVE"; message = ("检测到键鼠正在输入 (" + [int]($inputIdleMs / 1000) + "s)，已静默顺延") } | ConvertTo-Json -Compress',
            '  exit 0',
            '}',
            ...uiaHelpers,
            `$draftProtect = ${draftProtect ? '$true' : '$false'}`,
            '$chatEl = $null',
            'try {',
            '  $rootEl = [System.Windows.Automation.AutomationElement]::FromHandle($proc.MainWindowHandle)',
            '  $chatEl = Find-AgyChatInput $rootEl',
            '} catch {}',
            '$focusedEl = $null',
            '$focusedIsInput = $false',
            'try { $focusedEl = [System.Windows.Automation.AutomationElement]::FocusedElement } catch {}',
            'if ($null -ne $chatEl) {',
            '  if (Test-AgyComposerBusy $chatEl) {',
            '    @{ ok = $false; deferred = $true; reason = "DEFERRED_AGENT_RUNNING_UI"; message = "检测到当前聊天窗口正在生成回复（停止按钮可见），已静默挂起避免排队误发" } | ConvertTo-Json -Compress',
            '    exit 0',
            '  }',
            '  if ($draftProtect) {',
            '    $cTxt = Get-UiaText $chatEl',
            '    if ($cTxt.Length -gt 0 -and $cTxt -ne "/compact") {',
            '      @{ ok = $false; deferred = $true; reason = "DEFERRED_DRAFT_PRESENT"; message = "检测到聊天输入框有未发送草稿，已保护暂不发送 /compact" } | ConvertTo-Json -Compress',
            '      exit 0',
            '    }',
            '  }',
            '  $sameFocus = $false',
            '  if ($null -ne $focusedEl) { try { $sameFocus = [System.Windows.Automation.Automation]::Compare($focusedEl, $chatEl) } catch {} }',
            '  if (-not $sameFocus) { try { $chatEl.SetFocus(); Start-Sleep -Milliseconds 120 } catch {} }',
            '} else {',
            '  if ($null -ne $focusedEl) {',
            '    try {',
            '      $fct = $focusedEl.Current.ControlType',
            '      $fnm = [string]$focusedEl.Current.Name',
            '      $focusedIsInput = (($fct -eq [System.Windows.Automation.ControlType]::ComboBox) -or ($fct -eq [System.Windows.Automation.ControlType]::Edit)) -and ($fnm -notmatch "地址栏|Address|Search|搜索|Filter|筛选|Terminal|终端|Access token|Password")',
            '      if ($draftProtect -and $focusedIsInput) {',
            '        $fTxt = Get-UiaText $focusedEl',
            '        if ($fTxt.Length -gt 0 -and $fTxt -ne "/compact") {',
            '          @{ ok = $false; deferred = $true; reason = "DEFERRED_DRAFT_PRESENT"; message = "检测到当前输入框有未发送草稿，已保护暂不发送 /compact" } | ConvertTo-Json -Compress',
            '          exit 0',
            '        }',
            '      }',
            '    } catch {}',
            '  }',
            '  if (-not $focusedIsInput) {',
            '    @{ ok = $false; deferred = $true; reason = "DEFERRED_NO_CHAT_INPUT"; message = "未定位到空闲聊天输入框（焦点不在聊天区），已静默挂起避免误发" } | ConvertTo-Json -Compress',
            '    exit 0',
            '  }',
            '}',
            '$preSendIdleMs = [Win32]::GetInputIdleMs()',
            'if ($preSendIdleMs -lt 2000) {',
            '  @{ ok = $false; deferred = $true; reason = "DEFERRED_USER_ACTIVE"; message = ("发送前检测到键鼠活动 (" + [int]($preSendIdleMs / 1000) + "s)，已静默顺延") } | ConvertTo-Json -Compress',
            '  exit 0',
            '}',
          ]
        : [
            '$matchedConvId = ""',
            '$proc = if ($null -ne $fgNonDash) { $fgNonDash } elseif ($null -ne $chatMatch) { $chatMatch } elseif ($null -ne $fgMatch) { $fgMatch } else { $procs[0] }',
            '[Win32]::ShowWindow($proc.MainWindowHandle, 9) | Out-Null',
            '[Win32]::SetForegroundWindow($proc.MainWindowHandle) | Out-Null',
            'Start-Sleep -Milliseconds 180',
            ...uiaHelpers,
            '$chatEl = $null',
            'try {',
            '  $rootEl = [System.Windows.Automation.AutomationElement]::FromHandle($proc.MainWindowHandle)',
            '  $chatEl = Find-AgyChatInput $rootEl',
            '} catch {}',
            'if ($proc.MainWindowTitle -match "^Context & Cache" -and $null -eq $chatEl) {',
            ...(keepClipboard ? ['  try { [System.Windows.Forms.Clipboard]::SetText("/compact") } catch {}'] : []),
            '  @{ ok = $false; copiedOnly = $true; reason = "NO_CHAT_INPUT_ON_DASHBOARD"; message = "当前焦点在 Context & Cache 全屏面板页且无聊天输入框，请先切回聊天对话页再输入 /compact 并从下拉菜单选中命令" } | ConvertTo-Json -Compress',
            '  exit 0',
            '}',
            'if ($null -ne $chatEl) {',
            '  try {',
            '    $chatEl.SetFocus()',
            '    Start-Sleep -Milliseconds 120',
            '  } catch {}',
            '}',
          ]),
      '$targetInputEl = if ($null -ne $chatEl) { $chatEl } else { $focusedEl }',
      '$slashRootEl = if ($null -ne $rootEl) { $rootEl } else { [System.Windows.Automation.AutomationElement]::FromHandle($proc.MainWindowHandle) }',
      `$slashRes = Invoke-AgySlashCompact $slashRootEl $targetInputEl "${submitKeySeq}"`,
      'if (-not $slashRes.ok) {',
      ...(keepClipboard ? ['  try { [System.Windows.Forms.Clipboard]::SetText("/compact") } catch {}'] : []),
      '  $slashRes | ConvertTo-Json -Compress',
      '  exit 0',
      '}',
    ];

    let psScript;
    let timeoutMs = 20000;

    if (mode === 'toast_confirm') {
      timeoutMs = 35000;
      const tDict = BACKEND_I18N[resolveLang(autoCompactConfig)] || BACKEND_I18N.en;
      const safeTitle = String(toastMeta?.title || tDict.toastTitle).replace(/'/g, "''");
      const safeLine1 = String(toastMeta?.line1 || tDict.toastTitle).replace(/'/g, "''");
      const safeLine2 = String(toastMeta?.line2 || tDict.toastLine2).replace(/'/g, "''");
      const safeBtnOk = String(tDict.toastConfirm).replace(/'/g, "''");
      const safeBtnNo = String(tDict.toastLater).replace(/'/g, "''");
      psScript = [
        "$ProgressPreference = 'SilentlyContinue'",
        '[Console]::OutputEncoding = [System.Text.Encoding]::UTF8',
        'Add-Type -AssemblyName System.Windows.Forms',
        'Add-Type -AssemblyName System.Drawing',
        'Add-Type -ReferencedAssemblies System.Windows.Forms,System.Drawing @"',
        'using System;',
        'using System.Runtime.InteropServices;',
        'using System.Windows.Forms;',
        ...win32CSharpClassLines,
        'public class NoActivateToastForm : Form {',
        '  protected override bool ShowWithoutActivation { get { return true; } }',
        '  protected override CreateParams CreateParams {',
        '    get {',
        '      CreateParams cp = base.CreateParams;',
        '      cp.ExStyle |= 0x08000000 | 0x00000008 | 0x00000080;',
        '      return cp;',
        '    }',
        '  }',
        '}',
        '"@',
        '$script:confirmed = $false',
        '$script:dismissed = $false',
        '$form = New-Object NoActivateToastForm',
        '$form.FormBorderStyle = [System.Windows.Forms.FormBorderStyle]::None',
        '$form.StartPosition = [System.Windows.Forms.FormStartPosition]::Manual',
        '$form.Size = New-Object System.Drawing.Size(360, 128)',
        '$wa = [System.Windows.Forms.Screen]::PrimaryScreen.WorkingArea',
        '$form.Location = New-Object System.Drawing.Point(($wa.Right - 376), ($wa.Bottom - 144))',
        '$form.BackColor = [System.Drawing.Color]::White',
        '$form.TopMost = $true',
        '$form.Add_Paint({ param($s,$e) $pen = New-Object System.Drawing.Pen([System.Drawing.Color]::FromArgb(226,232,240), 1); $e.Graphics.DrawRectangle($pen, 0, 0, $s.Width - 1, $s.Height - 1) })',
        '$bar = New-Object System.Windows.Forms.Panel',
        '$bar.Dock = [System.Windows.Forms.DockStyle]::Top',
        '$bar.Height = 4',
        '$bar.BackColor = [System.Drawing.Color]::FromArgb(37,99,235)',
        '$form.Controls.Add($bar)',
        '$lblTitle = New-Object System.Windows.Forms.Label',
        `$lblTitle.Text = '${safeTitle}'`,
        '$lblTitle.Font = New-Object System.Drawing.Font("Microsoft YaHei UI", 9.5, [System.Drawing.FontStyle]::Bold)',
        '$lblTitle.ForeColor = [System.Drawing.Color]::FromArgb(15,23,42)',
        '$lblTitle.Location = New-Object System.Drawing.Point(14, 14)',
        '$lblTitle.Size = New-Object System.Drawing.Size(332, 20)',
        '$form.Controls.Add($lblTitle)',
        '$lbl1 = New-Object System.Windows.Forms.Label',
        `$lbl1.Text = '${safeLine1}'`,
        '$lbl1.Font = New-Object System.Drawing.Font("Microsoft YaHei UI", 8.5)',
        '$lbl1.ForeColor = [System.Drawing.Color]::FromArgb(51,65,85)',
        '$lbl1.Location = New-Object System.Drawing.Point(14, 38)',
        '$lbl1.Size = New-Object System.Drawing.Size(332, 18)',
        '$form.Controls.Add($lbl1)',
        '$lbl2 = New-Object System.Windows.Forms.Label',
        `$lbl2.Text = '${safeLine2}'`,
        '$lbl2.Font = New-Object System.Drawing.Font("Microsoft YaHei UI", 8)',
        '$lbl2.ForeColor = [System.Drawing.Color]::FromArgb(100,116,139)',
        '$lbl2.Location = New-Object System.Drawing.Point(14, 58)',
        '$lbl2.Size = New-Object System.Drawing.Size(332, 18)',
        '$form.Controls.Add($lbl2)',
        '$btnOk = New-Object System.Windows.Forms.Button',
        `$btnOk.Text = '${safeBtnOk}'`,
        '$btnOk.Font = New-Object System.Drawing.Font("Microsoft YaHei UI", 8.5, [System.Drawing.FontStyle]::Bold)',
        '$btnOk.BackColor = [System.Drawing.Color]::FromArgb(37,99,235)',
        '$btnOk.ForeColor = [System.Drawing.Color]::White',
        '$btnOk.FlatStyle = [System.Windows.Forms.FlatStyle]::Flat',
        '$btnOk.FlatAppearance.BorderSize = 0',
        '$btnOk.Location = New-Object System.Drawing.Point(14, 86)',
        '$btnOk.Size = New-Object System.Drawing.Size(166, 30)',
        '$btnOk.Add_Click({ $script:confirmed = $true; $form.Close() })',
        '$form.Controls.Add($btnOk)',
        '$btnNo = New-Object System.Windows.Forms.Button',
        `$btnNo.Text = '${safeBtnNo}'`,
        '$btnNo.Font = New-Object System.Drawing.Font("Microsoft YaHei UI", 8.5)',
        '$btnNo.BackColor = [System.Drawing.Color]::FromArgb(241,245,249)',
        '$btnNo.ForeColor = [System.Drawing.Color]::FromArgb(51,65,85)',
        '$btnNo.FlatStyle = [System.Windows.Forms.FlatStyle]::Flat',
        '$btnNo.FlatAppearance.BorderSize = 0',
        '$btnNo.Location = New-Object System.Drawing.Point(188, 86)',
        '$btnNo.Size = New-Object System.Drawing.Size(80, 30)',
        '$btnNo.Add_Click({ $script:dismissed = $true; $form.Close() })',
        '$form.Controls.Add($btnNo)',
        '$timer = New-Object System.Windows.Forms.Timer',
        '$timer.Interval = 25000',
        '$timer.Add_Tick({ $timer.Stop(); $form.Close() })',
        '$timer.Start()',
        '[System.Windows.Forms.Application]::Run($form)',
        '$timer.Dispose()',
        'if (-not $script:confirmed) {',
        '  if ($script:dismissed) {',
        '    @{ ok = $false; reason = "TOAST_DISMISSED"; message = "用户点击暂不，本轮已延后" } | ConvertTo-Json -Compress',
        '  } else {',
        '    @{ ok = $false; reason = "TOAST_TIMEOUT"; message = "Toast 提醒超时未点击，已自动关闭" } | ConvertTo-Json -Compress',
        '  }',
        '  exit 0',
        '}',
        ...sendKeysLines,
        '@{ ok = $true; reason = "TOAST_CONFIRMED_SENT"; matchedConvId = $matchedConvId; message = ("已点击 Toast 确认，向窗口 [" + $proc.MainWindowTitle + "] 发送 /compact") } | ConvertTo-Json -Compress',
      ].join('\r\n');
    } else {
      psScript = [
        "$ProgressPreference = 'SilentlyContinue'",
        '[Console]::OutputEncoding = [System.Text.Encoding]::UTF8',
        'Add-Type -AssemblyName System.Windows.Forms',
        'Add-Type @"',
        'using System;',
        'using System.Runtime.InteropServices;',
        ...win32CSharpClassLines,
        '"@',
        ...sendKeysLines,
        '@{ ok = $true; reason = "SENT_KEYS"; matchedConvId = $matchedConvId; message = ("已在前台空闲时静默向窗口 [" + $proc.MainWindowTitle + "] 发送 /compact") } | ConvertTo-Json -Compress',
      ].join('\r\n');
    }

    const execFn = options._execFile || execFile;
    const encodedCmd = Buffer.from(psScript, 'utf16le').toString('base64');
    let psArgs;
    let tmpPs1Path = null;
    if (encodedCmd.length <= 28000) {
      psArgs = ['-NoProfile', '-WindowStyle', 'Hidden', '-STA', '-EncodedCommand', encodedCmd];
    } else {
      tmpPs1Path = join(tmpdir(), `agy-compact-${process.pid}-${Date.now()}.ps1`);
      writeFileSync(tmpPs1Path, `\uFEFF${psScript}`, 'utf8');
      psArgs = ['-NoProfile', '-WindowStyle', 'Hidden', '-STA', '-ExecutionPolicy', 'Bypass', '-File', tmpPs1Path];
    }
    execFn(
      'powershell.exe',
      psArgs,
      { timeout: timeoutMs, encoding: 'utf8', windowsHide: true },
      (err, stdout, stderr) => {
        if (tmpPs1Path) {
          try { unlinkSync(tmpPs1Path); } catch {}
        }
        if (err) {
          resolve(formatPowerShellError(err, stderr));
          return;
        }
        const line = String(stdout || '').trim().split(/\r?\n/).pop() || '';
        try {
          resolve(JSON.parse(line));
        } catch {
          resolve({ ok: false, reason: 'PARSE_ERROR', message: line || '未知输出' });
        }
      }
    );
  });
}

function execFileWithInput(cmd, args, input = '', opts = {}) {
  return new Promise((resolve) => {
    const child = execFile(cmd, args, { encoding: 'utf8', windowsHide: true, ...opts }, (err, stdout, stderr) => {
      resolve({
        ok: !err,
        code: err && typeof err.code === 'number' ? err.code : (err ? 1 : 0),
        stdout: String(stdout || ''),
        stderr: String(stderr || ''),
        error: err ? String(err.message || err) : '',
      });
    });
    if (child.stdin) {
      child.stdin.on('error', () => {});
      child.stdin.end(String(input ?? ''));
    }
  });
}

function escapeAppleScriptString(str) {
  return String(str || '')
    .replace(/\\/g, '\\\\')
    .replace(/"/g, '\\"')
    .replace(/\r?\n/g, ' ');
}

export async function runMacOsCompact(mode, toastMeta = null, options = {}) {
  const execFn = options._execFileAsync || execFileAsync;
  const execInFn = options._execFileWithInput || execFileWithInput;
  const requireForeground = Boolean(options.requireForeground);
  const minInputIdleMs = Math.max(0, Number(options.minInputIdleMs) || 0);
  const keepClipboard = Boolean(options.keepClipboard);
  const sendKey = VALID_SEND_KEYS.has(options.sendKey)
    ? options.sendKey
    : (VALID_SEND_KEYS.has(autoCompactConfig.sendKey) ? autoCompactConfig.sendKey : 'enter');

  const sendKeystrokes = async ({ activateApp = false } = {}) => {
    const prevClipRes = await execFn('pbpaste', [], { timeout: 2000 });
    const prevClip = prevClipRes.ok ? prevClipRes.stdout : null;

    const copyRes = await execInFn('pbcopy', [], '/compact', { timeout: 2000 });
    if (!copyRes.ok) {
      return {
        ok: false,
        reason: 'CLIPBOARD_ERROR',
        message: (copyRes.stderr || copyRes.error || 'pbcopy failed').trim().slice(0, 200),
      };
    }

    const submitLine = sendKey === 'ctrl_enter'
      ? 'key code 36 using command down'
      : 'key code 36';
    const scriptLines = [];
    if (activateApp) {
      scriptLines.push('tell application "Antigravity" to activate');
      scriptLines.push('delay 0.25');
    }
    scriptLines.push(
      'tell application "System Events"',
      '  keystroke "/"',
      '  delay 0.25',
      '  keystroke "compact"',
      '  delay 0.35',
      '  key code 36',
      '  delay 0.26',
      `  ${submitLine}`,
      '  delay 0.15',
      'end tell',
    );
    const script = scriptLines.join('\n');

    const osaRes = await execFn('osascript', ['-e', script], { timeout: 10000 });
    if (!osaRes.ok) {
      const errText = `${osaRes.stderr || ''} ${osaRes.error || ''}`;
      if (/(-1719|1002|not allowed assistive access|assistive|accessibility)/i.test(errText)) {
        // Leave /compact in clipboard so the user can paste immediately
        return {
          ok: false,
          copiedOnly: true,
          reason: 'MACOS_ACCESSIBILITY_REQUIRED',
          message: '已复制 /compact 到剪贴板。macOS 辅助功能权限未开启，请在「系统设置 → 隐私与安全性 → 辅助功能」授权 Antigravity/Terminal，或切换为 hook_block（硬拦截暂停）模式。',
        };
      }
      if (!keepClipboard && prevClip !== null) {
        await execInFn('pbcopy', [], prevClip, { timeout: 2000 });
      }
      return {
        ok: false,
        copiedOnly: keepClipboard,
        reason: 'OSASCRIPT_ERROR',
        message: (osaRes.stderr || osaRes.error || 'osascript failed').trim().slice(0, 200),
      };
    }

    if (!keepClipboard && prevClip !== null) {
      await execInFn('pbcopy', [], prevClip, { timeout: 2000 });
    }
    return {
      ok: true,
      action: 'ui_send',
      reason: 'SENT_KEYS',
      message: '已通过 macOS System Events 发送 /compact',
    };
  };

  if (mode === 'toast_confirm') {
    const tDict = BACKEND_I18N[resolveLang(autoCompactConfig)] || BACKEND_I18N.en;
    const line1 = toastMeta?.line1 || tDict.toastTitle || 'Context threshold reached';
    const line2 = toastMeta?.line2 || tDict.toastLine2 || 'Click Compact to send /compact now';
    const msg = escapeAppleScriptString(`${line1} — ${line2}`);
    const dialogScript = `display dialog "${msg}" with title "Context & Cache Monitor" buttons {"+20K", "Later", "Compact"} default button "Compact" giving up after 25`;
    const dlgRes = await execFn('osascript', ['-e', dialogScript], { timeout: 35000 });
    if (!dlgRes.ok) {
      const errText = `${dlgRes.stderr || ''} ${dlgRes.error || ''}`;
      if (/-128|User canceled/i.test(errText)) {
        return { ok: false, reason: 'TOAST_DISMISSED', message: '用户已取消弹窗，本轮已延后' };
      }
      return {
        ok: false,
        reason: 'OSASCRIPT_ERROR',
        message: (dlgRes.stderr || dlgRes.error || 'macOS 确认弹窗执行失败').trim().slice(0, 200),
      };
    }
    if (/gave up:true/i.test(dlgRes.stdout)) {
      return { ok: false, reason: 'TOAST_TIMEOUT', message: 'macOS 确认弹窗超时未点击，已自动关闭' };
    }
    const btnMatch = dlgRes.stdout.match(/button returned:([^,\r\n]*)/i);
    const btn = (btnMatch?.[1] || '').trim();
    if (btn === '+20K') {
      return {
        ok: false,
        deferred: true,
        action: 'defer',
        bumpK: 20,
        reason: 'TOAST_DEFERRED_20K',
        message: '用户点击 +20K，已临时上调本次压缩阈值 +20K',
      };
    }
    if (btn === 'Compact') {
      const sendRes = await sendKeystrokes({ activateApp: true });
      if (sendRes.ok) {
        return {
          ...sendRes,
          reason: 'TOAST_CONFIRMED_SENT',
          message: '已在 macOS 弹窗确认并发送 /compact',
        };
      }
      return sendRes;
    }
    return { ok: false, reason: 'TOAST_DISMISSED', message: '用户点击暂不，本轮已延后' };
  }

  if (requireForeground) {
    const fgRes = await execFn(
      'osascript',
      ['-e', 'tell application "System Events" to get name of first application process whose frontmost is true'],
      { timeout: 3000 }
    );
    const frontApp = fgRes.ok ? String(fgRes.stdout || '').trim() : '';
    if (!/antigravity/i.test(frontApp)) {
      return {
        ok: false,
        reason: 'NOT_FOREGROUND',
        message: 'Antigravity 当前不在前台，已跳过自动发送 /compact',
      };
    }
  }

  if (minInputIdleMs > 0) {
    try {
      const hidRes = await execFn('ioreg', ['-c', 'IOHIDSystem'], { timeout: 2500 });
      if (hidRes.ok && hidRes.stdout) {
        const m = String(hidRes.stdout).match(/"HIDIdleTime"\s*=\s*(\d+)/);
        if (m) {
          const idleMs = Number(m[1]) / 1e6;
          if (Number.isFinite(idleMs) && idleMs < minInputIdleMs) {
            return {
              ok: false,
              reason: 'USER_ACTIVE',
              message: '检测到键鼠正在操作，已跳过本次自动发送 /compact',
            };
          }
        }
      }
    } catch {}
  }

  return sendKeystrokes();
}

export async function runLinuxCompact(mode, toastMeta = null, options = {}) {
  const execFn = options._execFileAsync || execFileAsync;
  const execInFn = options._execFileWithInput || execFileWithInput;

  const clipCandidates = [
    ['wl-copy', []],
    ['xclip', ['-selection', 'clipboard']],
    ['xsel', ['--clipboard', '--input']],
  ];
  let copied = false;
  for (const [cmd, args] of clipCandidates) {
    const r = await execInFn(cmd, args, '/compact', { timeout: 2000 });
    if (r.ok) {
      copied = true;
      break;
    }
  }

  const tDict = BACKEND_I18N[resolveLang(autoCompactConfig)] || BACKEND_I18N.en;
  const title = toastMeta?.title || tDict.toastTitle || 'Context & Cache Monitor';
  const body = toastMeta?.line1
    ? `${toastMeta.line1} — /compact ${copied ? 'copied to clipboard' : 'ready to run'}`
    : (copied ? 'Copied /compact to clipboard. Paste in chat to compact.' : 'Context threshold reached. Run /compact in chat.');
  await execFn('notify-send', [title, body], { timeout: 3000 });

  return {
    ok: false,
    action: 'notify',
    copiedOnly: copied,
    reason: 'LINUX_FALLBACK_NOTIFY',
    message: copied
      ? '已复制 /compact 到剪贴板。Linux 端不自动注入按键，请在聊天框粘贴执行，或推荐使用 hook_block 模式。'
      : 'Linux 端暂不支持自动按键发送（且未检测到 wl-copy/xclip/xsel），请手动输入 /compact，或推荐使用 hook_block 模式。',
  };
}

export function runPlatformCompact(mode, toastMeta = null, options = {}) {
  const platform = options.platform || process.platform;
  if (platform === 'win32') return runPowerShellCompact(mode, toastMeta, options);
  if (platform === 'darwin') return runMacOsCompact(mode, toastMeta, options);
  return runLinuxCompact(mode, toastMeta, options);
}

function loadHookState() {
  try {
    const p = join(PLUGIN_DATA_DIR, 'hook-state.json');
    if (existsSync(p)) return JSON.parse(readFileSync(p, 'utf-8'));
  } catch {}
  return {};
}

export function getActiveCandidateWatermarks(
  convs,
  hookState = {},
  convServiceMap = new Map(),
  now = Date.now(),
  maxIdleMs = 0
) {
  if (!Array.isArray(convs) || convs.length === 0) return [];
  const topLevel = [];
  for (const c of convs) {
    if (!c) continue;
    const lsMeta = convServiceMap && typeof convServiceMap.get === 'function' ? convServiceMap.get(c.id) : null;
    const isInteractive = Boolean(c.lsInteractive || lsMeta?.interactive);
    const isArchived = Boolean(c.lsArchived || lsMeta?.archived);
    const isSubagent = Boolean(
      c.lsIsSubagent ||
      lsMeta?.isSubagent ||
      (!isInteractive && (c.lsParentId || lsMeta?.parentConversationId))
    );
    if (isSubagent || isArchived) continue;
    topLevel.push(c);
    if (topLevel.length >= 20) break;
  }

  const candidates = [];
  for (const c of topLevel) {
    if (maxIdleMs > 0 && now - c.mtimeMs > maxIdleMs) continue;
    if (!c.events || c.events.length === 0) continue;
    const lastEv = c.events[c.events.length - 1];
    const lastCp = c.events.findLast((e) => e.type === 'CHECKPOINT');
    const hs = (hookState && hookState[c.id]) || {};
    const hookBusy = Boolean(
      hs.turnActive &&
      !hs.fullyIdle &&
      (hs.startedAt || 0) > (hs.stoppedAt || 0) &&
      now - (hs.startedAt || 0) < 10 * 60 * 1000
    );
    const lsMeta = convServiceMap && typeof convServiceMap.get === 'function' ? convServiceMap.get(c.id) : null;
    const lsState = c.lsRunState || lsMeta?.runState || '';
    const hasAuthRunState = lsState === 'RUN_STATE_RUNNING' || lsState === 'RUN_STATE_CANCELLING' || lsState === 'RUN_STATE_IDLE';
    const agentBusy = hasAuthRunState
      ? (lsState === 'RUN_STATE_RUNNING' || lsState === 'RUN_STATE_CANCELLING')
      : Boolean(c.transcriptBusy || hookBusy || c.dbNotFullyIdle);
    const liveTokens = lastEv.liveContextTokens ?? lastEv.contextTotal;
    candidates.push({
      convId: c.id,
      convTitle: c.title,
      model: lastEv.model || c.model || 'unknown',
      contextTotal: liveTokens,
      preCompactTokens: lastEv.type === 'CHECKPOINT' ? lastEv.contextTotal : 0,
      justCompacted: lastEv.type === 'CHECKPOINT',
      agentBusy,
      hitRate: lastEv.hitRate,
      lastEventTs: lastEv.ts,
      lastEventType: lastEv.type,
      lastCheckpointTs: lastCp?.ts || 0,
      mtimeMs: c.mtimeMs,
      workspaceNames: Array.isArray(c.workspaceNames) ? c.workspaceNames : [],
    });
  }
  return candidates;
}

export function selectActiveWatermark(
  convs,
  hookState = {},
  convServiceMap = new Map(),
  now = Date.now(),
  maxIdleMs = 0,
  options = {}
) {
  const candidates = getActiveCandidateWatermarks(convs, hookState, convServiceMap, now, maxIdleMs);
  if (candidates.length === 0) return null;
  const preferThresh = Number(options?.preferIdleOverThresholdTokens) || 0;
  if (preferThresh > 0) {
    const idleOver = candidates.find(
      (wm) => !wm.agentBusy && wm.lastEventType !== 'CHECKPOINT' && wm.contextTotal >= preferThresh
    );
    if (idleOver) return idleOver;
  }
  return candidates[0];
}

function getLatestActiveWatermark(maxIdleMs = 0, options = {}) {
  return selectActiveWatermark(getAllConversations(), loadHookState(), convServiceCache.map, Date.now(), maxIdleMs, options);
}

function computeAutoThresholdForModel(allEvs, model, now = Date.now()) {
  const cleanModel = model && model !== 'unknown' ? model : '';
  if (cleanModel) {
    const modelEvs = allEvs.filter((e) => (e.model || 'unknown') === cleanModel);
    if (modelEvs.length >= 10) {
      const adv = computeThresholdAdvice(modelEvs);
      const k = Math.max(80, Math.round(adv.recommendedCompact / 1000));
      return {
        autoK: k,
        basis: `自动按模型 ${cleanModel}（${modelEvs.length} 条记录）计算`,
        advice: adv,
      };
    }
  }
  const recentCutoff = now - 14 * 24 * 60 * 60 * 1000;
  const recentEvs = allEvs.filter((e) => e.ts >= recentCutoff);
  const sampleEvs = recentEvs.length >= 10 ? recentEvs : allEvs;
  const adv = computeThresholdAdvice(sampleEvs);
  const k = Math.max(80, Math.round(adv.recommendedCompact / 1000));
  return {
    autoK: k,
    basis: `自动按近期使用记录（${sampleEvs.length} 条）计算`,
    advice: adv,
  };
}

function computeAutoThresholdForTarget(target) {
  const allConvs = getAllConversations();
  const allEvs = [];
  for (const c of allConvs) {
    for (const e of c.events) allEvs.push(e);
  }
  return computeAutoThresholdForModel(allEvs, target?.model || '', Date.now());
}

function resolveEffectiveThreshold(target) {
  const autoInfo = computeAutoThresholdForTarget(target);
  let dirty = false;

  // If user set a one-time manual threshold for the next compaction and a CHECKPOINT happened since then, revert to auto
  if (
    autoCompactConfig.thresholdMode === 'manual_next' &&
    target &&
    target.lastCheckpointTs > (autoCompactConfig.manualSetAt || 0)
  ) {
    autoCompactConfig.thresholdMode = 'auto';
    dirty = true;
  }

  const tMode = VALID_THRESHOLD_MODES.has(autoCompactConfig.thresholdMode)
    ? autoCompactConfig.thresholdMode
    : 'auto';

  let effectiveK = autoInfo.autoK;
  let reason = autoInfo.basis;
  if (tMode === 'manual_next') {
    effectiveK = Math.max(50, Number(autoCompactConfig.thresholdK) || autoInfo.autoK);
    reason = `下次压缩手动值 ${effectiveK}K（压缩后恢复自动 ${autoInfo.autoK}K）`;
  } else if (tMode === 'manual_fixed') {
    effectiveK = Math.max(50, Number(autoCompactConfig.thresholdK) || autoInfo.autoK);
    reason = `手动锁定 ${effectiveK}K（自动参考 ${autoInfo.autoK}K）`;
  }

  if (
    autoCompactConfig.effectiveThresholdK !== effectiveK ||
    autoCompactConfig.effectiveThresholdReason !== reason
  ) {
    autoCompactConfig.effectiveThresholdK = effectiveK;
    autoCompactConfig.effectiveThresholdReason = reason;
    dirty = true;
  }

  if (dirty) {
    saveAutoCompactConfig(autoCompactConfig);
    try { autoCompactConfigMtime = statSync(AUTO_COMPACT_PATH).mtimeMs; } catch {}
  }

  return {
    thresholdMode: tMode,
    autoThresholdK: autoInfo.autoK,
    autoBasis: autoInfo.basis,
    effectiveK,
    effectiveTokens: effectiveK * 1000,
    effectiveReason: reason,
  };
}

function computeDynamicIdleGuard(effectiveThresholdK) {
  const allConvs = getAllConversations();
  const dropGapsSec = [];
  for (const c of allConvs) {
    let prevTs = 0;
    for (const e of c.events) {
      if (e.type === 'CHECKPOINT' || (e.input === 0 && e.cacheRead === 0)) {
        prevTs = 0;
        continue;
      }
      if (e.cacheDrop && !e.afterCompaction && prevTs > 0 && e.ts > prevTs) {
        const gapSec = Math.round((e.ts - prevTs) / 1000);
        // Focus on realistic idle-TTL expiry window (2m - 30m)
        if (gapSec >= 120 && gapSec <= 1800) {
          dropGapsSec.push(gapSec);
        }
      }
      prevTs = e.ts;
    }
  }
  dropGapsSec.sort((a, b) => a - b);

  // Derive reset minutes from the 25th percentile of observed drop idle gaps minus 1-min safety buffer
  let autoResetMin = 5;
  if (dropGapsSec.length >= 3) {
    const p25Idx = Math.floor(dropGapsSec.length * 0.25);
    const p25Min = Math.round(dropGapsSec[p25Idx] / 60);
    autoResetMin = Math.max(3, Math.min(12, p25Min - 1));
  }

  // Derive minimum context K from ~65% of effective threshold (rounded to nearest 10K)
  const rawMinK = Math.round((effectiveThresholdK * 0.65) / 10) * 10;
  const autoMinK = Math.max(80, Math.min(Math.max(90, effectiveThresholdK - 20), rawMinK));

  // Derive hourly limit dynamically from reset window
  const autoMaxPerHour = Math.max(2, Math.min(12, Math.floor(60 / Math.max(3, autoResetMin) / 2)));

  return {
    autoMinK,
    autoResetMin,
    autoMaxPerHour,
    sampleCount: dropGapsSec.length,
  };
}

function resolveEffectiveIdleGuard(effectiveThresholdK) {
  const dyn = computeDynamicIdleGuard(effectiveThresholdK);
  const mode = autoCompactConfig.idleGuardMode === 'manual' ? 'manual' : 'auto';
  const enabled = autoCompactConfig.idleGuardEnabled !== false;
  const minK = mode === 'manual'
    ? Math.max(50, Math.min(400, Number(autoCompactConfig.idleGuardMinK) || dyn.autoMinK))
    : dyn.autoMinK;
  const resetMin = mode === 'manual'
    ? Math.max(2, Math.min(30, Number(autoCompactConfig.idleGuardResetMin) || dyn.autoResetMin))
    : dyn.autoResetMin;
  const maxPerHour = mode === 'manual'
    ? Math.max(1, Math.min(30, Number(autoCompactConfig.idleGuardMaxPerHour) || dyn.autoMaxPerHour))
    : dyn.autoMaxPerHour;

  const hourAgo = Date.now() - 60 * 60 * 1000;
  const recentTriggersCount = (autoCompactConfig.history || []).filter(
    (h) => !h.isTest && h.ok && h.triggerReason === 'idle_ttl' && (h.ts || 0) >= hourAgo
  ).length;

  return {
    enabled,
    mode,
    minK,
    minTokens: minK * 1000,
    resetMin,
    resetMs: resetMin * 60 * 1000,
    maxPerHour,
    autoMinK: dyn.autoMinK,
    autoResetMin: dyn.autoResetMin,
    autoMaxPerHour: dyn.autoMaxPerHour,
    sampleCount: dyn.sampleCount,
    recentTriggersCount,
  };
}

function fmtKShort(n) {
  return n >= 1000 ? `${(n / 1000).toFixed(1)}K` : String(n);
}

export async function waitForCompactionOutcome(tPath, beforeSize, beforeMtime, maxWaitMs = 7000) {
  if (!tPath || !existsSync(tPath)) return { status: 'NO_CHANGE', verified: false };
  const start = Date.now();
  let sawPlannerAt = 0;
  let readOffset = Math.max(0, Number(beforeSize) || 0);
  while (Date.now() - start < maxWaitMs) {
    await new Promise((r) => setTimeout(r, 180));
    try {
      const st = statSync(tPath);
      if (st.size < readOffset) readOffset = 0;
      if (st.size > readOffset) {
        const len = st.size - readOffset;
        const buf = Buffer.alloc(len);
        const fd = openSync(tPath, 'r');
        try {
          readSync(fd, buf, 0, len, readOffset);
        } finally {
          closeSync(fd);
        }
        const text = buf.toString('utf8');
        const lastNl = text.lastIndexOf('\n');
        if (lastNl >= 0) {
          const complete = text.slice(0, lastNl);
          readOffset += Buffer.byteLength(complete + '\n', 'utf8');
          for (const raw of complete.split('\n')) {
            const line = raw.trim();
            if (!line || !line.startsWith('{')) continue;
            try {
              const obj = JSON.parse(line);
              if (obj.type === 'CHECKPOINT') {
                return { status: 'CHECKPOINT', verified: true };
              }
              if (obj.type === 'PLANNER_RESPONSE' && !sawPlannerAt) {
                sawPlannerAt = Date.now();
              }
            } catch {}
          }
        } else {
          // Handle single appended line without trailing newline
          const line = text.trim();
          if (line.startsWith('{') && line.endsWith('}')) {
            try {
              const obj = JSON.parse(line);
              if (obj.type === 'CHECKPOINT') {
                return { status: 'CHECKPOINT', verified: true };
              }
              if (obj.type === 'PLANNER_RESPONSE' && !sawPlannerAt) {
                sawPlannerAt = Date.now();
              }
            } catch {}
          }
        }
      }
      if (sawPlannerAt > 0 && Date.now() - sawPlannerAt >= 1200) {
        return { status: 'PLAIN_TEXT_MISTAKEN', verified: false };
      }
    } catch {}
  }
  if (sawPlannerAt > 0) {
    return { status: 'PLAIN_TEXT_MISTAKEN', verified: false };
  }
  return { status: 'NO_CHANGE', verified: false };
}

async function waitForTranscriptUpdate(tPath, beforeSize, beforeMtime, maxWaitMs = 1500) {
  const outcome = await waitForCompactionOutcome(tPath, beforeSize, beforeMtime, maxWaitMs);
  return outcome.verified;
}

async function triggerCompactNow(source = 'manual_toast') {
  syncAutoCompactConfigFromDisk();
  if (autoCompactRunning) return { skipped: true, reason: 'BUSY', message: '当前有触发任务正在执行中' };
  const target = getLatestActiveWatermark(0);
  const eff = resolveEffectiveThreshold(target);
  const now = Date.now();
  const tPath = target?.convId ? getTranscriptPath(target.convId) : null;
  let beforeSize = 0;
  let beforeMtime = 0;
  if (tPath && existsSync(tPath)) {
    try {
      const st = statSync(tPath);
      beforeSize = st.size;
      beforeMtime = st.mtimeMs;
    } catch {}
  }
  if (!acquireCrossProcessLock()) {
    return { skipped: true, reason: 'LOCKED_OTHER_PROCESS', message: '另一个进程正在执行压缩触发，已跳过重复发送' };
  }
  autoCompactRunning = true;
  try {
    syncAutoCompactConfigFromDisk(true);
    const nowLocked = Date.now();
    const cooldownMs = Math.max(15, Number(autoCompactConfig.cooldownSeconds) || 120) * 1000;
    if (
      target &&
      autoCompactConfig.lastTriggeredConvId === target.convId &&
      autoCompactConfig.lastTriggeredEventTs &&
      autoCompactConfig.lastTriggeredEventTs === target.lastEventTs
    ) {
      return { skipped: true, reason: 'ALREADY_TRIGGERED_FOR_TURN', message: '当前轮次已完成压缩触发，已跳过重复发送' };
    }
    if (nowLocked - (autoCompactConfig.lastTriggeredAt || 0) < cooldownMs) {
      return { skipped: true, reason: 'COOLDOWN', message: '仍在压缩冷却期内，已跳过重复发送' };
    }
    const res = await runPlatformCompact('ui_send', null, { keepClipboard: true });
    let verified = Boolean(res.ok);
    let copiedOnly = Boolean(res.copiedOnly);
    let finalMsg = res.message;
    let finalReason = res.reason;
    if (res.ok && tPath) {
      const outcome = await waitForCompactionOutcome(tPath, beforeSize, beforeMtime, 4000);
      verified = outcome.verified;
      if (!verified) {
        copiedOnly = true;
        if (outcome.status === 'PLAIN_TEXT_MISTAKEN') {
          finalReason = 'SENT_PLAIN_TEXT_DETECTED';
          finalMsg = '检测到 /compact 未触发 CHECKPOINT（可能被客户端当作纯文本发送），请在聊天框手动输入 /compact 并点选下拉菜单中的命令';
        } else {
          finalReason = 'COPIED_FOCUS_IN_PANEL';
          finalMsg = process.platform === 'darwin'
            ? '已复制 /compact 到剪贴板（点击面板按钮时焦点在右侧面板内，请点一下左侧聊天框手动输入 /compact 并点选下拉菜单中的命令）'
            : '已复制 /compact 到剪贴板（点击面板按钮时焦点在右侧面板内，请点一下左侧聊天框手动输入 /compact 并点选下拉菜单中的命令）';
        }
      }
    }
    const entry = {
      ts: now,
      convId: target?.convId || 'manual-now',
      convTitle: target?.convTitle || '当前会话',
      contextTotal: target?.contextTotal || 0,
      thresholdTokens: eff.effectiveTokens,
      mode: source,
      ok: verified,
      copiedOnly,
      reason: finalReason,
      message: finalMsg,
      isTest: false,
    };
    autoCompactConfig.lastTriggeredConvId = entry.convId;
    if (verified) {
      autoCompactConfig.lastTriggeredAt = now;
      if (target?.lastEventTs) autoCompactConfig.lastTriggeredEventTs = target.lastEventTs;
    }
    autoCompactConfig.snoozedUntil = 0;
    if (verified && autoCompactConfig.thresholdMode === 'manual_next') {
      autoCompactConfig.thresholdMode = 'auto';
    }
    autoCompactConfig.lastTriggeredStatus = `${verified ? '成功' : '已复制待粘贴'}: ${finalMsg}`;
    autoCompactConfig.history = [entry, ...(autoCompactConfig.history || [])].slice(0, 20);
    saveAutoCompactConfig(autoCompactConfig);
    try { autoCompactConfigMtime = statSync(AUTO_COMPACT_PATH).mtimeMs; } catch {}
    return entry;
  } finally {
    autoCompactRunning = false;
    releaseCrossProcessLock();
  }
}

async function evaluateAutoCompact(forceTest = false) {
  syncAutoCompactConfigFromDisk();
  if (autoCompactRunning) return { skipped: true, reason: 'BUSY' };
  await refreshConvServiceAsync();
  const now = Date.now();
  const maxIdleWindowMs = forceTest ? 0 : 2 * 60 * 60 * 1000;
  const allConvs = getAllConversations();
  const allEvs = [];
  for (const c of allConvs) {
    for (const e of c.events) allEvs.push(e);
  }
  const hookStateNow = loadHookState();
  const allCandidates = getActiveCandidateWatermarks(allConvs, hookStateNow, convServiceCache.map, now, maxIdleWindowMs);
  const candidatesMtimeSig = allCandidates.reduce((m, wm) => Math.max(m, Number(wm.mtimeMs) || 0), 0);
  if (candidatesMtimeSig !== runtimeDiagnostics.lastCandidatesMtimeSig) {
    runtimeDiagnostics.lastCandidatesMtimeSig = candidatesMtimeSig;
    runtimeDiagnostics.deferredUntil = 0;
  }

  const hintThresholdTokens = (Number(autoCompactConfig.effectiveThresholdK) || Number(autoCompactConfig.thresholdK) || 180) * 1000;
  let target = forceTest
    ? (allCandidates[0] || null)
    : (allCandidates.find((wm) => !wm.agentBusy && wm.lastEventType !== 'CHECKPOINT' && wm.contextTotal >= hintThresholdTokens) || allCandidates[0] || null);

  const eff = resolveEffectiveThreshold(target);
  const idleGuard = resolveEffectiveIdleGuard(eff.effectiveK);
  const thresholdTokens = eff.effectiveTokens;
  const idleMs = Math.max(2, Number(autoCompactConfig.idleSeconds) || 20) * 1000;
  const cooldownMs = Math.max(15, Number(autoCompactConfig.cooldownSeconds) || 60) * 1000;
  const inputIdleMs = Math.max(5, Math.min(60, Number(autoCompactConfig.inputIdleSeconds) || 12)) * 1000;
  const mode = VALID_MODES.has(autoCompactConfig.mode) ? autoCompactConfig.mode : 'auto_handoff';

  const modelThresholdCache = new Map();
  const getThresholdTokensForWm = (wm) => {
    const tMode = VALID_THRESHOLD_MODES.has(autoCompactConfig.thresholdMode)
      ? autoCompactConfig.thresholdMode
      : 'auto';
    if (tMode !== 'auto') {
      return Math.max(50, Number(autoCompactConfig.thresholdK) || eff.effectiveK) * 1000;
    }
    const modelKey = wm?.model && wm.model !== 'unknown' ? wm.model : '__default__';
    if (!modelThresholdCache.has(modelKey)) {
      const info = computeAutoThresholdForModel(allEvs, wm?.model || '', now);
      modelThresholdCache.set(modelKey, Math.max(50, info.autoK) * 1000);
    }
    return modelThresholdCache.get(modelKey);
  };

  const recordSkip = (reason, message = '', { persist = true } = {}) => {
    if (forceTest || !reason) return;
    runtimeDiagnostics.lastEvaluatedAt = now;
    runtimeDiagnostics.lastSkipReason = reason;
    runtimeDiagnostics.lastSkipAt = now;
    if (message) runtimeDiagnostics.lastSkipMessage = message;
    if (persist) {
      autoCompactConfig.lastSkipReason = reason;
      autoCompactConfig.lastSkipAt = now;
    }
  };
  const skipWith = (reason, message = '', opts = {}) => {
    recordSkip(reason, message, opts);
    return { skipped: true, reason, ...(message ? { message } : {}) };
  };

  let dispatchList = [];
  if (!forceTest) {
    if (!autoCompactConfig.enabled) return skipWith('DISABLED');
    if (mode === 'hook_block' || mode === 'auto_handoff') return skipWith('HANDLED_BY_HOOK');
    if (!target) return skipWith('NO_ACTIVE_SESSION');
    if (now < (autoCompactConfig.snoozedUntil || 0)) return skipWith('SNOOZED');
    if (now - (autoCompactConfig.lastTriggeredAt || 0) < cooldownMs) return skipWith('COOLDOWN');
    if (mode === 'ui_send' && now < (runtimeDiagnostics.deferredUntil || 0)) {
      return skipWith(
        runtimeDiagnostics.lastSkipReason || 'DEFERRED_BACKOFF',
        runtimeDiagnostics.lastSkipMessage || '',
        { persist: false }
      );
    }

    if (mode === 'ui_send') {
      for (const wm of allCandidates) {
        if (wm.lastEventType === 'CHECKPOINT') continue;
        if (
          autoCompactConfig.lastTriggeredConvId === wm.convId &&
          autoCompactConfig.lastTriggeredEventTs &&
          autoCompactConfig.lastTriggeredEventTs === wm.lastEventTs
        ) {
          continue;
        }
        if (now < (runtimeDiagnostics.unverifiedRetryUntil || 0) && wm.convId === runtimeDiagnostics.lastUnverifiedConvId) {
          continue;
        }
        const wmThresholdTokens = getThresholdTokensForWm(wm);
        const overThresh = wm.contextTotal >= wmThresholdTokens;
        const elapsed = now - wm.lastEventTs;
        const wmIdleMinTokens = Math.max(50, Math.min(400, Math.round(((wmThresholdTokens / 1000) * 0.65) / 10) * 10)) * 1000;
        const effectiveIdleMinTokens = idleGuard.mode === 'manual' ? idleGuard.minTokens : wmIdleMinTokens;
        const idleTtlReady = Boolean(
          !overThresh &&
          idleGuard.enabled &&
          wm.contextTotal >= effectiveIdleMinTokens &&
          elapsed >= idleGuard.resetMs &&
          idleGuard.recentTriggersCount < idleGuard.maxPerHour
        );
        if (!overThresh && !idleTtlReady) continue;
        if (wm.agentBusy || elapsed < idleMs) continue;
        dispatchList.push({
          wm,
          triggerReason: idleTtlReady ? 'idle_ttl' : 'threshold',
          thresholdTokens: idleTtlReady ? effectiveIdleMinTokens : wmThresholdTokens,
        });
      }
      if (dispatchList.length > 0) {
        target = dispatchList[0].wm;
      }
    }

    if (dispatchList.length === 0) {
      if (now < (runtimeDiagnostics.unverifiedRetryUntil || 0) && target.convId === runtimeDiagnostics.lastUnverifiedConvId) {
        return skipWith('RETRY_BACKOFF');
      }
      if (target.lastEventType === 'CHECKPOINT') return skipWith('ALREADY_COMPACTED');
      if (
        autoCompactConfig.lastTriggeredConvId === target.convId &&
        autoCompactConfig.lastTriggeredEventTs &&
        autoCompactConfig.lastTriggeredEventTs === target.lastEventTs
      ) {
        return skipWith('ALREADY_TRIGGERED_FOR_TURN');
      }
      const targetThresholdTokens = getThresholdTokensForWm(target);
      const isOverThreshold = target.contextTotal >= targetThresholdTokens;
      const idleElapsedMs = now - target.lastEventTs;
      const isIdleTtlReady = Boolean(
        !isOverThreshold &&
        idleGuard.enabled &&
        target.contextTotal >= idleGuard.minTokens &&
        idleElapsedMs >= idleGuard.resetMs
      );
      if (!isOverThreshold && !isIdleTtlReady) return skipWith('BELOW_THRESHOLD');
      if (isIdleTtlReady && idleGuard.recentTriggersCount >= idleGuard.maxPerHour) {
        return skipWith('IDLE_LIMIT_REACHED');
      }
      if (target.agentBusy) return skipWith('AGENT_WORKING');
      if (idleElapsedMs < idleMs) return skipWith('SESSION_BUSY');
      dispatchList = [{
        wm: target,
        triggerReason: isIdleTtlReady ? 'idle_ttl' : 'threshold',
        thresholdTokens: isIdleTtlReady ? idleGuard.minTokens : targetThresholdTokens,
      }];
    }
  } else {
    dispatchList = [{ wm: target, triggerReason: 'threshold', thresholdTokens }];
  }

  let lockAcquired = false;
  if (!forceTest) {
    lockAcquired = acquireCrossProcessLock();
    if (!lockAcquired) return skipWith('LOCKED_OTHER_PROCESS', '', { persist: false });
  }

  autoCompactRunning = true;
  try {
    if (!forceTest) {
      syncAutoCompactConfigFromDisk(true);
      const nowLocked = Date.now();
      if (nowLocked - (autoCompactConfig.lastTriggeredAt || 0) < cooldownMs) {
        return skipWith('COOLDOWN');
      }
      if (nowLocked < (autoCompactConfig.snoozedUntil || 0)) {
        return skipWith('SNOOZED');
      }
    }

    const tDict = BACKEND_I18N[resolveLang(autoCompactConfig)] || BACKEND_I18N.en;
    const recentConvsWindow = allConvs.slice(0, 20).filter((c) => now - c.mtimeMs < 2 * 60 * 60 * 1000);

    let chosen = dispatchList[0];
    let res = null;
    let tPath = null;
    let beforeSize = 0;
    let beforeMtime = 0;
    let otherSnapshots = [];

    if (mode === 'hook_block') {
      res = {
        ok: true,
        reason: 'HOOK_ACTIVE',
        message: `Hook 硬拦截已就绪：下次对话前若上下文占用 >= ${eff.effectiveK}K 将自动暂停等待 /compact`,
      };
    } else if (mode === 'auto_handoff') {
      res = {
        ok: true,
        reason: 'HANDOFF_READY',
        message: `无侵入自动接力已就绪：下次对话前若上下文占用 >= ${eff.effectiveK}K 将由 Agent 撰写交接简报并通过 ConversationService API 开启新会话`,
      };
    } else {
      const beforeSnapshots = new Map();
      const dispatchIds = new Set();
      for (const cand of dispatchList) {
        const wm = cand.wm;
        if (!wm?.convId) continue;
        dispatchIds.add(wm.convId);
        if (!forceTest) {
          const p = getTranscriptPath(wm.convId);
          if (p && existsSync(p)) {
            try {
              const st = statSync(p);
              beforeSnapshots.set(wm.convId, { path: p, size: st.size, mtimeMs: st.mtimeMs });
            } catch {}
          }
        }
      }

      const eligibleForPs = dispatchList
        .filter((cand) => {
          if (forceTest || !cand.wm) return true;
          return !(
            autoCompactConfig.lastTriggeredConvId === cand.wm.convId &&
            autoCompactConfig.lastTriggeredEventTs &&
            autoCompactConfig.lastTriggeredEventTs === cand.wm.lastEventTs
          );
        });

      if (eligibleForPs.length === 0) {
        return skipWith('ALREADY_TRIGGERED_FOR_TURN');
      }

      const firstWm = eligibleForPs[0].wm;
      const otherConvs = !forceTest
        ? recentConvsWindow.filter((c) => !dispatchIds.has(c.id)).slice(0, 12)
        : [];
      const anyOtherBusy = otherConvs.some((c) => {
        const lsState = c.lsRunState || convServiceCache.map.get(c.id)?.runState || '';
        if (lsState === 'RUN_STATE_RUNNING' || lsState === 'RUN_STATE_CANCELLING') return true;
        if (lsState === 'RUN_STATE_IDLE') return false;
        const hs = hookStateNow[c.id] || {};
        const hBusy = Boolean(hs.turnActive && !hs.fullyIdle && (hs.startedAt || 0) > (hs.stoppedAt || 0) && now - (hs.startedAt || 0) < 10 * 60 * 1000);
        return Boolean(c.transcriptBusy || hBusy || c.dbNotFullyIdle);
      });

      const psCandidates = eligibleForPs
        .filter((cand) => cand.wm)
        .map((cand) => ({
          convId: cand.wm.convId,
          title: cand.wm.convTitle || '',
          tokens: extractTitleTokens(cand.wm.convTitle || ''),
        }));
      const psOtherCandidates = otherConvs.map((c) => ({
        convId: c.id,
        title: c.title || '',
        tokens: extractTitleTokens(c.title || ''),
      }));

      const toastMeta = {
        title: tDict.toastTitle,
        line1: tDict.toastLine1(fmtKShort(firstWm?.contextTotal || thresholdTokens), eff.effectiveK, firstWm?.model || 'Active Model'),
        line2: (firstWm?.convTitle || tDict.toastLine2).slice(0, 32),
      };

      otherSnapshots = !forceTest && mode === 'ui_send'
        ? allConvs
            .slice(0, 16)
            .filter((c) => !dispatchIds.has(c.id))
            .map((c) => {
              const p = getTranscriptPath(c.id);
              if (!p || !existsSync(p)) return null;
              try {
                const st = statSync(p);
                return { id: c.id, path: p, size: st.size, mtimeMs: st.mtimeMs };
              } catch {
                return null;
              }
            })
            .filter(Boolean)
        : [];

      res = await runPlatformCompact(mode, toastMeta, {
        requireForeground: !forceTest && mode === 'ui_send',
        minInputIdleMs: !forceTest && mode === 'ui_send' ? inputIdleMs : 0,
        draftProtect: autoCompactConfig.draftProtect !== false,
        targetTitle: firstWm?.convTitle || '',
        targetConvId: firstWm?.convId || '',
        candidates: psCandidates,
        otherCandidates: psOtherCandidates,
        anyOtherBusy,
      });

      if (res && res.matchedConvId) {
        const hit = eligibleForPs.find((cand) => cand.wm?.convId === res.matchedConvId);
        if (hit) chosen = hit;
      } else {
        chosen = eligibleForPs[0];
      }

      const snap = chosen?.wm?.convId ? beforeSnapshots.get(chosen.wm.convId) : null;
      if (snap) {
        tPath = snap.path;
        beforeSize = snap.size;
        beforeMtime = snap.mtimeMs;
      }
      if (!res) {
        return skipWith('ALREADY_TRIGGERED_FOR_TURN');
      }
    }

    const activeWm = chosen?.wm || target;
    const triggerReason = chosen?.triggerReason || 'threshold';
    const activeThresholdTokens = chosen?.thresholdTokens || thresholdTokens;

    if (!forceTest && res.deferred) {
      if (res.bumpK) {
        snoozeAutoCompact({ bumpK: res.bumpK });
      }
      if (
        res.reason === 'DEFERRED_NOT_FOREGROUND' ||
        res.reason === 'DEFERRED_WRONG_CONVERSATION' ||
        res.reason === 'DEFERRED_DASHBOARD_TAB' ||
        res.reason === 'DEFERRED_AGENT_RUNNING_UI' ||
        res.reason === 'DEFERRED_SLASH_MENU_NOT_OPEN'
      ) {
        runtimeDiagnostics.deferredUntil = Date.now() + 5000;
      }
      autoCompactConfig.lastTriggeredStatus = `静默挂起: ${res.message}`;
      recordSkip(res.reason || 'DEFERRED', res.message || '');
      return { skipped: true, deferred: true, reason: res.reason, message: res.message };
    }

    let sendOk = Boolean(res.ok);
    let finalReason = res.reason;
    let finalMessage = res.message;
    let lockTurnOnFail = false;
    const turnKey = `${activeWm?.convId || ''}:${activeWm?.lastEventTs || 0}`;
    if (!forceTest && mode === 'ui_send' && sendOk && autoCompactConfig.verifyCompactSend !== false && tPath) {
      const outcome = await waitForCompactionOutcome(tPath, beforeSize, beforeMtime, 7000);
      if (outcome.verified) {
        finalReason = 'SENT_KEYS_VERIFIED';
        runtimeDiagnostics.unverifiedRetryUntil = 0;
        runtimeDiagnostics.lastUnverifiedConvId = '';
        delete runtimeDiagnostics.unverifiedAttempts[turnKey];
      } else if (outcome.status === 'PLAIN_TEXT_MISTAKEN') {
        sendOk = false;
        lockTurnOnFail = true;
        finalReason = 'SENT_PLAIN_TEXT_DETECTED';
        finalMessage = '检测到 /compact 未触发 CHECKPOINT（可能被客户端当作纯文本发送），已锁定本轮停止重试';
        runtimeDiagnostics.unverifiedRetryUntil = 0;
        runtimeDiagnostics.lastUnverifiedConvId = '';
      } else {
        sendOk = false;
        const misfiredOther = otherSnapshots.find((s) => {
          try {
            const st = statSync(s.path);
            if (st.size <= s.size && st.mtimeMs <= s.mtimeMs) return false;
            const tail = readFileSync(s.path, 'utf-8').slice(-4096);
            return tail.includes('"CHECKPOINT"');
          } catch {
            return false;
          }
        });
        if (misfiredOther) {
          lockTurnOnFail = true;
          finalReason = 'MISFIRED_OTHER_CONV';
          finalMessage = `检测到按键落入其他会话 (${misfiredOther.id.slice(0, 8)})，已立即锁定本轮并停止重试`;
          runtimeDiagnostics.unverifiedRetryUntil = 0;
          runtimeDiagnostics.lastUnverifiedConvId = '';
        } else {
          const attempts = (runtimeDiagnostics.unverifiedAttempts[turnKey] || 0) + 1;
          runtimeDiagnostics.unverifiedAttempts[turnKey] = attempts;
          if (attempts >= 2) {
            lockTurnOnFail = true;
            finalReason = 'SENT_UNVERIFIED_LOCKED';
            finalMessage = '连续 2 次未检测到压缩生效，已锁定本轮防止重复发送';
            runtimeDiagnostics.unverifiedRetryUntil = 0;
            runtimeDiagnostics.lastUnverifiedConvId = '';
          } else {
            finalReason = 'SENT_UNVERIFIED';
            finalMessage = '已发送按键但 7s 内未检测到 CHECKPOINT，90s 后最多重试 1 次';
            runtimeDiagnostics.unverifiedRetryUntil = Date.now() + 90000;
            runtimeDiagnostics.lastUnverifiedConvId = activeWm?.convId || '';
          }
        }
      }
    }

    const entry = {
      ts: now,
      convId: activeWm?.convId || 'manual-test',
      convTitle: activeWm?.convTitle || '手动测试',
      contextTotal: activeWm?.contextTotal || 0,
      thresholdTokens: activeThresholdTokens,
      mode,
      triggerReason,
      ok: sendOk,
      reason: finalReason,
      message: triggerReason === 'idle_ttl' ? `[闲置防过期] ${finalMessage}` : finalMessage,
      isTest: forceTest,
    };
    if (!forceTest) {
      autoCompactConfig.lastTriggeredAt = now;
      autoCompactConfig.lastTriggeredConvId = entry.convId;
      autoCompactConfig.lastSkipReason = '';
      runtimeDiagnostics.lastSkipReason = '';
      runtimeDiagnostics.lastSkipMessage = '';
      if (sendOk) {
        delete runtimeDiagnostics.unverifiedAttempts[turnKey];
      }
      if ((sendOk || lockTurnOnFail) && activeWm?.lastEventTs) {
        autoCompactConfig.lastTriggeredEventTs = activeWm.lastEventTs;
      }
      if (finalReason === 'TOAST_DISMISSED' || finalReason === 'TOAST_TIMEOUT') {
        autoCompactConfig.snoozedUntil = now + cooldownMs;
      }
      if (sendOk && autoCompactConfig.thresholdMode === 'manual_next') {
        autoCompactConfig.thresholdMode = 'auto';
      }
    }
    autoCompactConfig.lastTriggeredStatus = `${sendOk ? '成功' : '未触发'}: ${finalMessage}`;
    autoCompactConfig.history = [entry, ...(autoCompactConfig.history || [])].slice(0, 30);
    saveAutoCompactConfig(autoCompactConfig);
    return entry;
  } finally {
    autoCompactRunning = false;
    if (lockAcquired) releaseCrossProcessLock();
  }
}

let handoffAuditCache = { mtimeMs: 0, size: 0, items: [] };
function readHandoffAuditHistory(limit = 12) {
  try {
    if (!existsSync(HANDOFF_AUDIT_PATH)) return [];
    const st = statSync(HANDOFF_AUDIT_PATH);
    if (st.mtimeMs === handoffAuditCache.mtimeMs && st.size === handoffAuditCache.size) {
      return handoffAuditCache.items.slice(0, limit);
    }
    const raw = readFileSync(HANDOFF_AUDIT_PATH, 'utf-8');
    const items = [];
    for (const line of raw.split('\n')) {
      const t = line.trim();
      if (!t) continue;
      try {
        const r = JSON.parse(t);
        const tsNum = typeof r.ts === 'number' ? r.ts : Date.parse(r.ts || '');
        items.push({
          ts: Number.isFinite(tsNum) ? tsNum : 0,
          title: String(r.title || '').slice(0, 60) || String(r.sourceConvId || '').slice(0, 8),
          hopCount: Number(r.hopCount) || 1,
          sourceConvId: String(r.sourceConvId || ''),
          newConvId: String(r.newConvId || ''),
          model: String(r.model || ''),
          sourceTokens: Number(r.sourceTokens) || 0,
          briefChars: Number(r.briefChars) || 0,
          promptChars: Number(r.promptChars) || 0,
          handoffSummaryArtifact: Boolean(r.handoffSummaryArtifact),
          recentErrorsCount: Number(r.recentErrorsCount) || 0,
          runtimeModuleErrCount: Number(r.runtimeModuleErrCount) || 0,
          projectDocsCount: Number(r.projectDocsCount) || 0,
          copiedArtifactsCount: Number(r.copiedArtifactsCount) || 0,
        });
      } catch {}
    }
    items.reverse();
    handoffAuditCache = { mtimeMs: st.mtimeMs, size: st.size, items };
    return items.slice(0, limit);
  } catch {
    return [];
  }
}

function buildLiveDiagnosis(cfg, target, eff, idleGuard, diag, now = Date.now()) {
  const mode = VALID_MODES.has(cfg.mode) ? cfg.mode : 'auto_handoff';
  const modeLabels = {
    ui_send: ['前台自动发送 /compact', 'Foreground Auto-Send /compact'],
    toast_confirm: ['弹窗确认压缩', 'Toast Confirm'],
    hook_block: ['硬拦截暂停', 'Hard Block'],
    auto_handoff: ['无侵入自动接力', 'Non-Intrusive Auto-Handoff'],
  };
  const [modeLabelZh, modeLabelEn] = modeLabels[mode] || modeLabels.auto_handoff;
  const idleSec = Math.max(2, Number(cfg.idleSeconds) || 20);
  const cooldownSec = Math.max(15, Number(cfg.cooldownSeconds) || 60);

  const mk = (code, severity, titleZh, titleEn, detailZh, detailEn, nextEligibleInSec = 0) => ({
    code,
    severity,
    titleZh,
    titleEn,
    detailZh,
    detailEn,
    nextEligibleInSec: Math.max(0, Math.round(nextEligibleInSec)),
    mode,
    modeLabelZh,
    modeLabelEn,
  });

  if (!cfg.enabled) {
    return mk('DISABLED', 'info', '自动压缩已关闭', 'Auto-Compact Disabled', '开关处于关闭状态，仅作监控统计。', 'Toggle is off; monitoring only.');
  }
  if (mode === 'auto_handoff' || mode === 'hook_block') {
    const thK = eff.effectiveK;
    return mk(
      'HANDLED_BY_HOOK',
      'info',
      mode === 'auto_handoff' ? `Hook 自动接力就绪 (≥${thK}K)` : `Hook 硬拦截就绪 (≥${thK}K)`,
      mode === 'auto_handoff' ? `Hook Auto-Handoff Ready (≥${thK}K)` : `Hook Hard-Block Ready (≥${thK}K)`,
      mode === 'auto_handoff'
        ? `仅在下一轮调用且上下文 ≥ ${thK}K 时由 PreInvocation Hook 接管。`
        : `仅在下一轮调用且上下文 ≥ ${thK}K 时暂停并提示发送 /compact。`,
      mode === 'auto_handoff'
        ? `PreInvocation hook triggers handoff on next turn once context ≥ ${thK}K.`
        : `PreInvocation hook blocks next turn once context ≥ ${thK}K.`
    );
  }
  if (!target) {
    return mk('NO_ACTIVE_SESSION', 'info', '暂无活跃会话', 'No Active Session', '最近暂无可监控的对话记录。', 'No recent conversation events detected.');
  }
  if (target.lastEventType === 'CHECKPOINT') {
    return mk('ALREADY_COMPACTED', 'ok', '刚完成压缩', 'Just Compacted', `会话 [${target.convTitle}] 刚执行 CHECKPOINT，等待后续对话。`, `Session "${target.convTitle}" just completed a CHECKPOINT.`);
  }
  const snoozeLeft = Math.max(0, Math.ceil(((cfg.snoozedUntil || 0) - now) / 1000));
  if (snoozeLeft > 0) {
    return mk('SNOOZED', 'warn', `暂延冷却 (${snoozeLeft}s)`, `Snoozed (${snoozeLeft}s)`, `已手动延后触发，剩余 ${snoozeLeft} 秒。`, `Manually snoozed; ${snoozeLeft}s remaining.`, snoozeLeft);
  }
  const cdLeft = Math.max(0, Math.ceil(((cfg.lastTriggeredAt || 0) + cooldownSec * 1000 - now) / 1000));
  if (cdLeft > 0) {
    return mk('COOLDOWN', 'info', `冷却保护中 (${cdLeft}s)`, `Cooldown (${cdLeft}s)`, `距上次触发不足 ${cooldownSec}s，${cdLeft} 秒后解除冷却。`, `Cooling down (${cdLeft}s remaining of ${cooldownSec}s).`, cdLeft);
  }
  const curK = fmtKShort(target.contextTotal);
  const thK = `${eff.effectiveK}K`;
  const overThreshold = target.contextTotal >= eff.effectiveTokens;
  const elapsedSec = Math.max(0, Math.floor((now - (target.lastEventTs || now)) / 1000));
  const idleTtlReady = Boolean(!overThreshold && idleGuard.enabled && target.contextTotal >= idleGuard.minTokens && elapsedSec >= idleGuard.resetMin * 60);

  if (!overThreshold && !idleTtlReady) {
    return mk(
      'BELOW_THRESHOLD',
      'ok',
      `未达阈值 (${curK} / ${thK})`,
      `Below Threshold (${curK} / ${thK})`,
      `当前占用 ${curK}，距触发阈值 ${thK} 还差 ${fmtKShort(eff.effectiveTokens - target.contextTotal)}。`,
      `Currently ${curK} / ${thK}; ${fmtKShort(eff.effectiveTokens - target.contextTotal)} remaining.`
    );
  }
  if (target.agentBusy) {
    return mk(
      'AGENT_WORKING',
      'warn',
      '模型回复中，等待空闲',
      'Agent Working',
      `已达阈值 (${curK} / ${thK})，等当前回合彻底结束后自动处理。`,
      `Threshold reached (${curK} / ${thK}); waiting for current turn to finish.`
    );
  }
  if (elapsedSec < idleSec) {
    const leftSec = Math.max(1, idleSec - elapsedSec);
    return mk(
      'WAITING_IDLE',
      'warn',
      `等待空闲倒计时 ${leftSec}s`,
      `Idle Countdown ${leftSec}s`,
      `已达阈值 (${curK} / ${thK})，已静默 ${elapsedSec}s / 需满 ${idleSec}s，预计 ${leftSec} 秒后发送。`,
      `Threshold reached (${curK} / ${thK}); idle ${elapsedSec}s / ${idleSec}s required (${leftSec}s left).`,
      leftSec
    );
  }
  if (now < (diag.unverifiedRetryUntil || 0) && target.convId === diag.lastUnverifiedConvId) {
    const retryLeft = Math.max(1, Math.ceil((diag.unverifiedRetryUntil - now) / 1000));
    return mk('RETRY_BACKOFF', 'warn', `待重试 (${retryLeft}s)`, `Retry Backoff (${retryLeft}s)`, `上次按键后未检测到压缩生效，将在 ${retryLeft} 秒后重新尝试。`, `Previous send was unverified; retrying in ${retryLeft}s.`, retryLeft);
  }

  const skipRecent = diag.lastSkipAt && now - diag.lastSkipAt < 15000 ? diag.lastSkipReason : '';
  const deferredMap = {
    DEFERRED_NOT_FOREGROUND: ['挂起：窗口不在前台', 'Deferred: Not Foreground', 'Antigravity 不在当前前台窗口，切回后立即发送。', 'Antigravity is not the foreground window; will send once focused.'],
    DEFERRED_DASHBOARD_TAB: ['挂起：停留在面板页', 'Deferred: Dashboard Active', '请切回左侧或主对话窗口后自动发送。', 'Dashboard tab is focused; switch back to chat to send.'],
    DEFERRED_OTHER_WINDOW: ['挂起：前台为其他会话', 'Deferred: Other Session Focused', '前台窗口对应其他会话，避免误发已暂缓。', 'Another session is focused; deferred to avoid wrong window.'],
    DEFERRED_WRONG_CONVERSATION: ['挂起：当前在前台的是其他对话', 'Deferred: Different Conversation Active', '前台打开的并非超阈值会话，切回对应会话后再自动压缩。', 'Foreground window is on another conversation; will send once you switch back.'],
    DEFERRED_USER_ACTIVE: ['顺延：检测到键鼠输入', 'Deferred: User Typing/Active', `距上次键鼠操作不足 ${cfg.inputIdleSeconds || 12}s，停手后自动发送。`, `Waiting for ${cfg.inputIdleSeconds || 12}s keyboard/mouse idle before sending.`],
    DEFERRED_DRAFT_PRESENT: ['草稿保护：输入框有未发送内容', 'Draft Protected: Input Non-Empty', '检测到聊天输入框有未发送文字，清空或发送后再自动压缩。', 'Chat input contains unsent text; deferred so your draft is never overwritten.'],
    DEFERRED_NO_CHAT_INPUT: ['挂起：焦点不在聊天输入框', 'Deferred: Focus Not in Chat', '未定位到空闲聊天输入框（焦点可能在编辑器或终端）。', 'Could not safely focus chat input; deferred to prevent misdirected keys.'],
    DEFERRED_AGENT_RUNNING_UI: ['挂起：检测到回复生成中', 'Deferred: Agent Generating', '检测到停止按钮可见（当前窗口仍在输出），待回合彻底结束后自动发送。', 'Stop button is visible in the composer; waiting for generation to finish.'],
    DEFERRED_SLASH_MENU_NOT_OPEN: ['挂起：未检测到斜杠命令菜单', 'Deferred: Slash Menu Not Open', '输入 /compact 后斜杠下拉菜单未弹出，已清空输入框避免误作纯文本发送。', 'Slash command menu did not open after typing /compact; input cleared to avoid plain-text submission.'],
  };
  if (skipRecent && deferredMap[skipRecent]) {
    const [tz, te, dz, de] = deferredMap[skipRecent];
    return mk(skipRecent, 'warn', tz, te, diag.lastSkipMessage || dz, de);
  }

  return mk(
    'READY_TO_TRIGGER',
    'warn',
    `就绪：即将执行 (${curK} / ${thK})`,
    `Ready to Trigger (${curK} / ${thK})`,
    `已满足所有前置条件，后台轮询将在几秒内自动执行。`,
    `All preconditions satisfied; triggering on next poll.`
  );
}

function getAutoCompactStatus() {
  syncAutoCompactConfigFromDisk();
  const now = Date.now();
  const allConvs = getAllConversations();
  const hookStateNow = loadHookState();
  const allCandidates = getActiveCandidateWatermarks(allConvs, hookStateNow, convServiceCache.map, now, 2 * 60 * 60 * 1000);
  const target = allCandidates[0] || null;
  const eff = resolveEffectiveThreshold(target);
  const idleGuard = resolveEffectiveIdleGuard(eff.effectiveK);
  const thresholdTokens = eff.effectiveTokens;
  const cooldownMs = Math.max(15, Number(autoCompactConfig.cooldownSeconds) || 60) * 1000;
  const cooldownLeftSec = Math.max(0, Math.ceil(((autoCompactConfig.lastTriggeredAt || 0) + cooldownMs - now) / 1000));
  const snoozeLeftSec = Math.max(0, Math.ceil(((autoCompactConfig.snoozedUntil || 0) - now) / 1000));
  const allEvs = [];
  for (const c of allConvs) {
    for (const e of c.events) allEvs.push(e);
  }
  const tMode = VALID_THRESHOLD_MODES.has(autoCompactConfig.thresholdMode)
    ? autoCompactConfig.thresholdMode
    : 'auto';
  const modelThreshCache = new Map();
  const pendingOverThreshold = [];
  for (const wm of allCandidates) {
    if (wm.agentBusy || wm.lastEventType === 'CHECKPOINT') continue;
    let wmTh = thresholdTokens;
    if (tMode === 'auto') {
      const mKey = wm.model && wm.model !== 'unknown' ? wm.model : '__default__';
      if (!modelThreshCache.has(mKey)) {
        modelThreshCache.set(mKey, Math.max(50, computeAutoThresholdForModel(allEvs, wm.model || '', now).autoK) * 1000);
      }
      wmTh = modelThreshCache.get(mKey);
    }
    if (wm.contextTotal >= wmTh) {
      pendingOverThreshold.push({
        convId: wm.convId,
        convTitle: wm.convTitle,
        contextTotal: wm.contextTotal,
        thresholdTokens: wmTh,
      });
    }
  }
  const overThreshold = Boolean(
    autoCompactConfig.enabled &&
    target &&
    target.lastEventType !== 'CHECKPOINT' &&
    target.contextTotal >= thresholdTokens
  );
  const liveDiagnosis = buildLiveDiagnosis(autoCompactConfig, target, eff, idleGuard, runtimeDiagnostics, now);
  return {
    config: autoCompactConfig,
    thresholdTokens,
    effectiveThresholdK: eff.effectiveK,
    effectiveReason: eff.effectiveReason,
    autoThresholdK: eff.autoThresholdK,
    autoBasis: eff.autoBasis,
    thresholdMode: eff.thresholdMode,
    idleGuard,
    cooldownLeftSec,
    snoozeLeftSec,
    activeTarget: target,
    pendingOverThreshold,
    liveDiagnosis,
    runtimeDiagnostics: { ...runtimeDiagnostics },
    handoffAudit: readHandoffAuditHistory(12),
    needsManualAlert: overThreshold,
    showToastPrompt: Boolean(overThreshold && !target?.agentBusy && snoozeLeftSec === 0 && autoCompactConfig.mode === 'toast_confirm'),
  };
}

function readJsonBody(req) {
  return new Promise((resolve) => {
    let body = '';
    req.on('data', (chunk) => {
      body += chunk;
      if (body.length > 64 * 1024) body = body.slice(0, 64 * 1024);
    });
    req.on('end', () => {
      try {
        resolve(body ? JSON.parse(body) : {});
      } catch {
        resolve({});
      }
    });
  });
}

const INDEX_HTML_PATH = join(__dirname, 'index.html');
let cachedHtml = '';
let cachedHtmlMtime = 0;
function getIndexHtml() {
  try {
    const st = statSync(INDEX_HTML_PATH);
    if (st.mtimeMs !== cachedHtmlMtime) {
      cachedHtml = readFileSync(INDEX_HTML_PATH, 'utf-8');
      cachedHtmlMtime = st.mtimeMs;
    }
  } catch {}
  return cachedHtml;
}

const RTK_PLUGIN_PATH = join(homedir(), '.gemini', 'config', 'plugins', 'rtk', 'plugin.json');
const RTK_CACHE_TTL_MS = 30 * 1000;
const RTK_MISS_TTL_MS = 60 * 1000;
const rtkCache = {
  checkedAt: 0,
  inFlight: false,
  installed: false,
  pluginInstalled: false,
  summary: null,
  daily: {},
  lastUpdatedAt: 0,
};
let rtkAutoInitAttempted = false;

const rtkInstallState = {
  running: false,
  status: 'idle', // 'idle' | 'installing' | 'ok' | 'error'
  method: '',
  message: '',
  installedPath: '',
  startedAt: 0,
  finishedAt: 0,
};

function findKnownRtkBinary() {
  const customBin = String(autoCompactConfig.rtkPath || '').trim();
  if (customBin && existsSync(customBin)) return customBin;
  const isWin = process.platform === 'win32';
  const candidates = isWin
    ? [
        join(process.env.LOCALAPPDATA || join(homedir(), 'AppData', 'Local'), 'Microsoft', 'WinGet', 'Links', 'rtk.exe'),
        join(homedir(), '.cargo', 'bin', 'rtk.exe'),
        join(homedir(), 'scoop', 'shims', 'rtk.exe'),
      ]
    : [
        '/opt/homebrew/bin/rtk',
        '/usr/local/bin/rtk',
        join(homedir(), '.cargo', 'bin', 'rtk'),
        join(homedir(), '.local', 'bin', 'rtk'),
      ];
  for (const p of candidates) {
    if (existsSync(p)) return p;
  }
  return '';
}

function execFileAsync(cmd, args, opts = {}) {
  return new Promise((resolve) => {
    execFile(cmd, args, { encoding: 'utf8', windowsHide: true, ...opts }, (err, stdout, stderr) => {
      resolve({
        ok: !err,
        code: err && typeof err.code === 'number' ? err.code : (err ? 1 : 0),
        stdout: String(stdout || ''),
        stderr: String(stderr || ''),
        error: err ? String(err.message || err) : '',
      });
    });
  });
}

function refreshRtkStatsAsync(force = false) {
  const now = Date.now();
  const ttl = rtkCache.installed ? RTK_CACHE_TTL_MS : RTK_MISS_TTL_MS;
  if (rtkCache.inFlight || (!force && rtkCache.checkedAt > 0 && now - rtkCache.checkedAt < ttl)) return;
  rtkCache.inFlight = true;
  rtkCache.pluginInstalled = existsSync(RTK_PLUGIN_PATH);
  const customBin = String(autoCompactConfig.rtkPath || '').trim();
  const rtkBin = customBin || findKnownRtkBinary() || 'rtk';
  execFile(
    rtkBin,
    ['gain', '--daily', '--format', 'json'],
    { timeout: 2500, encoding: 'utf8', windowsHide: true },
    async (err, stdout) => {
      try {
        if (!err && stdout) {
          const parsed = JSON.parse(String(stdout).trim());
          const s = parsed?.summary;
          if (s && typeof s === 'object') {
            const dailyMap = {};
            if (Array.isArray(parsed.daily)) {
              for (const d of parsed.daily) {
                if (!d?.date) continue;
                dailyMap[d.date] = {
                  date: d.date,
                  commands: Number(d.commands) || 0,
                  inputTokens: Number(d.input_tokens) || 0,
                  outputTokens: Number(d.output_tokens) || 0,
                  savedTokens: Number(d.saved_tokens) || 0,
                  savingsPct: Number((Number(d.savings_pct) || 0).toFixed(1)),
                };
              }
            }
            rtkCache.installed = true;
            rtkCache.summary = {
              totalCommands: Number(s.total_commands) || 0,
              totalInput: Number(s.total_input) || 0,
              totalOutput: Number(s.total_output) || 0,
              totalSaved: Number(s.total_saved) || 0,
              avgSavingsPct: Number((Number(s.avg_savings_pct) || 0).toFixed(1)),
            };
            rtkCache.daily = dailyMap;
            rtkCache.lastUpdatedAt = Date.now();
            return;
          }
        }
        // Fallback: freshly installed RTK may have no gain DB yet — verify with `rtk --version`
        const ver = await execFileAsync(rtkBin, ['--version'], { timeout: 2000 });
        if (ver.ok && /rtk/i.test(ver.stdout + ver.stderr)) {
          rtkCache.installed = true;
          rtkCache.summary = { totalCommands: 0, totalInput: 0, totalOutput: 0, totalSaved: 0, avgSavingsPct: 0 };
          rtkCache.daily = {};
          rtkCache.lastUpdatedAt = Date.now();
          return;
        }
        rtkCache.installed = false;
        rtkCache.summary = null;
        rtkCache.daily = {};
      } catch {
        rtkCache.installed = false;
        rtkCache.summary = null;
        rtkCache.daily = {};
      } finally {
        rtkCache.inFlight = false;
        rtkCache.checkedAt = Date.now();
        if (rtkCache.installed && !rtkCache.pluginInstalled && !rtkAutoInitAttempted) {
          rtkAutoInitAttempted = true;
          initRtkAntigravityPlugin(rtkBin).catch(() => {});
        }
      }
    }
  );
}

export async function initRtkAntigravityPlugin(rtkBin = '') {
  if (existsSync(RTK_PLUGIN_PATH)) {
    rtkCache.pluginInstalled = true;
    return {
      ok: true,
      alreadyInitialized: true,
      initialized: true,
      message: 'Antigravity RTK plugin already configured',
    };
  }
  const bin = String(rtkBin || '').trim() || findKnownRtkBinary() || 'rtk';
  const res = await execFileAsync(
    bin,
    ['init', '-g', '--agent', 'antigravity', '--auto-patch'],
    { timeout: 20000 }
  );
  const initialized = existsSync(RTK_PLUGIN_PATH);
  rtkCache.pluginInstalled = initialized;
  if (initialized) {
    return {
      ok: true,
      alreadyInitialized: false,
      initialized: true,
      message: 'Initialized Antigravity RTK plugin',
    };
  }
  const errSnippet = (res.stderr || res.stdout || res.error || 'rtk init failed')
    .trim()
    .split(/\r?\n/)
    .filter(Boolean)
    .slice(-2)
    .join(' ')
    .slice(0, 180);
  return {
    ok: false,
    alreadyInitialized: false,
    initialized: false,
    message: errSnippet || 'Failed to initialize Antigravity RTK plugin',
  };
}

export async function installRtkCli() {
  if (rtkInstallState.running) {
    return { ok: false, running: true, state: { ...rtkInstallState }, message: 'RTK installation is already running' };
  }
  const existing = findKnownRtkBinary();
  if (existing) {
    const ver = await execFileAsync(existing, ['--version'], { timeout: 2000 });
    if (ver.ok) {
      if (!autoCompactConfig.rtkPath) {
        syncAutoCompactConfigFromDisk();
        autoCompactConfig.rtkPath = existing;
        saveAutoCompactConfig(autoCompactConfig);
        try { autoCompactConfigMtime = statSync(AUTO_COMPACT_PATH).mtimeMs; } catch {}
      }
      const initRes = existsSync(RTK_PLUGIN_PATH)
        ? { ok: true, alreadyInitialized: true, initialized: true }
        : await initRtkAntigravityPlugin(existing);
      const pluginInitialized = Boolean(initRes?.initialized || initRes?.alreadyInitialized);
      rtkCache.checkedAt = 0;
      refreshRtkStatsAsync(true);
      rtkInstallState.status = 'ok';
      rtkInstallState.method = 'detected';
      rtkInstallState.installedPath = existing;
      rtkInstallState.message = initRes?.initialized && !initRes?.alreadyInitialized
        ? `Detected existing RTK at ${existing} + initialized Antigravity RTK plugin`
        : `Detected existing RTK at ${existing}`;
      rtkInstallState.finishedAt = Date.now();
      return { ok: true, pluginInitialized, state: { ...rtkInstallState }, message: rtkInstallState.message };
    }
  }

  rtkInstallState.running = true;
  rtkInstallState.status = 'installing';
  rtkInstallState.method = '';
  rtkInstallState.message = '';
  rtkInstallState.installedPath = '';
  rtkInstallState.startedAt = Date.now();
  rtkInstallState.finishedAt = 0;

  try {
    const isWin = process.platform === 'win32';
    const isMac = process.platform === 'darwin';
    const plan = isWin
      ? [
          {
            method: 'winget',
            cmd: 'winget',
            args: ['install', '--id', 'rtk-ai.rtk', '-e', '--accept-package-agreements', '--accept-source-agreements'],
          },
          {
            method: 'cargo',
            cmd: 'cargo',
            args: ['install', '--git', 'https://github.com/rtk-ai/rtk', '--branch', 'master', 'rtk'],
          },
        ]
      : isMac
      ? [
          { method: 'brew', cmd: 'brew', args: ['install', 'rtk'] },
          {
            method: 'install.sh',
            cmd: 'sh',
            args: ['-c', 'curl -fsSL https://raw.githubusercontent.com/rtk-ai/rtk/refs/heads/master/install.sh | sh'],
            probeCmd: 'curl',
          },
          {
            method: 'cargo',
            cmd: 'cargo',
            args: ['install', '--git', 'https://github.com/rtk-ai/rtk', '--branch', 'master', 'rtk'],
          },
        ]
      : [
          { method: 'brew', cmd: 'brew', args: ['install', 'rtk'] },
          {
            method: 'install.sh',
            cmd: 'sh',
            args: ['-c', 'curl -fsSL https://raw.githubusercontent.com/rtk-ai/rtk/refs/heads/master/install.sh | sh'],
            probeCmd: 'curl',
          },
          {
            method: 'cargo',
            cmd: 'cargo',
            args: ['install', '--git', 'https://github.com/rtk-ai/rtk', '--branch', 'master', 'rtk'],
          },
        ];

    const attempts = [];
    let succeeded = null;
    for (const step of plan) {
      rtkInstallState.method = step.method;
      const probe = await execFileAsync(step.probeCmd || step.cmd, ['--version'], { timeout: 3000 });
      if (!probe.ok) {
        attempts.push(`${step.method}: not found`);
        continue;
      }
      const res = await execFileAsync(step.cmd, step.args, { timeout: 180000 });
      if (res.ok) {
        succeeded = step.method;
        break;
      }
      const errSnippet = (res.stderr || res.stdout || res.error || 'failed').trim().split(/\r?\n/).slice(-2).join(' ').slice(0, 180);
      attempts.push(`${step.method}: ${errSnippet}`);
    }

    if (!succeeded) {
      rtkInstallState.status = 'error';
      rtkInstallState.message = attempts.length > 0
        ? `Auto-install failed (${attempts.join(' | ')})`
        : 'No supported package manager (winget / brew / cargo) found';
      rtkInstallState.finishedAt = Date.now();
      return { ok: false, state: { ...rtkInstallState }, message: rtkInstallState.message };
    }

    const detected = findKnownRtkBinary();
    if (detected) {
      syncAutoCompactConfigFromDisk();
      autoCompactConfig.rtkPath = detected;
      saveAutoCompactConfig(autoCompactConfig);
      try { autoCompactConfigMtime = statSync(AUTO_COMPACT_PATH).mtimeMs; } catch {}
    }
    const initRes = existsSync(RTK_PLUGIN_PATH)
      ? { ok: true, alreadyInitialized: true, initialized: true }
      : await initRtkAntigravityPlugin(detected || 'rtk');
    const pluginInitialized = Boolean(initRes?.initialized || initRes?.alreadyInitialized);
    rtkCache.checkedAt = 0;
    refreshRtkStatsAsync(true);

    rtkInstallState.status = 'ok';
    rtkInstallState.method = succeeded;
    rtkInstallState.installedPath = detected || 'rtk';
    const pluginSuffix = initRes?.initialized && !initRes?.alreadyInitialized
      ? ' + initialized Antigravity RTK plugin'
      : '';
    rtkInstallState.message = detected
      ? `Installed via ${succeeded} (${detected})${pluginSuffix}`
      : `Installed via ${succeeded}${pluginSuffix}`;
    rtkInstallState.finishedAt = Date.now();
    return { ok: true, pluginInitialized, state: { ...rtkInstallState }, message: rtkInstallState.message };
  } finally {
    rtkInstallState.running = false;
  }
}

function getRtkStatsSnapshot(targetDay = '') {
  refreshRtkStatsAsync();
  const dayEntry = targetDay && rtkCache.daily[targetDay] ? rtkCache.daily[targetDay] : null;
  const recentDays = Object.values(rtkCache.daily).slice(-7);
  return {
    installed: rtkCache.installed,
    pluginInstalled: rtkCache.pluginInstalled,
    checked: rtkCache.checkedAt > 0,
    customPath: String(autoCompactConfig.rtkPath || '').trim(),
    summary: rtkCache.summary,
    day: dayEntry,
    recentDays,
    lastUpdatedAt: rtkCache.lastUpdatedAt,
    installState: { ...rtkInstallState },
  };
}

// Kick off initial non-blocking RTK probe on startup
refreshRtkStatsAsync();

function getPluginInfo() {
  let version = '0.0.0';
  try {
    const manifest = JSON.parse(readFileSync(join(PLUGIN_ROOT, 'plugin.json'), 'utf-8'));
    if (manifest && typeof manifest.version === 'string' && manifest.version.trim()) {
      version = manifest.version.trim();
    }
  } catch {}
  const isGitRepo = existsSync(join(PLUGIN_ROOT, '.git'));
  return {
    version,
    isGitRepo,
    repoUrl: PLUGIN_REPO_URL,
    releasesUrl: PLUGIN_RELEASES_URL,
  };
}

function parseSemver(raw) {
  const m = String(raw || '').trim().match(/^v?(\d+)\.(\d+)\.(\d+)(?:[-+].*)?$/i);
  if (!m) return null;
  return [Number(m[1]), Number(m[2]), Number(m[3])];
}

function compareSemver(a, b) {
  const pa = parseSemver(a);
  const pb = parseSemver(b);
  if (!pa || !pb) return 0;
  for (let i = 0; i < 3; i++) {
    if (pa[i] !== pb[i]) return pa[i] > pb[i] ? 1 : -1;
  }
  return 0;
}

function normalizeSemver(raw) {
  const parsed = parseSemver(raw);
  return parsed ? `${parsed[0]}.${parsed[1]}.${parsed[2]}` : '';
}

function cleanUpdateErr(err, timeoutLabel = 'timed out') {
  if (err && (err.name === 'TimeoutError' || err.name === 'AbortError')) return timeoutLabel;
  const raw = String(err?.message || err || 'network error');
  const line = raw.split(/\r?\n/).map((s) => s.trim()).find(Boolean) || 'network error';
  return line.slice(0, 120);
}

let pluginUpdateInFlight = false;

async function execGit(args, opts = {}) {
  let res = await execFileAsync('git', args, opts);
  if (
    !res.ok &&
    process.platform === 'win32' &&
    /SEC_E_UNTRUSTED_ROOT|schannel|certificate/i.test(`${res.stderr} ${res.error}`)
  ) {
    res = await execFileAsync('git', ['-c', 'http.sslBackend=openssl', ...args], opts);
  }
  return res;
}

export async function checkPluginUpdate() {
  const info = getPluginInfo();
  const errors = [];
  let latestVersion = '';
  let source = '';

  // Tier 1 (Primary): GitHub Raw CDN — zero API rate limit
  try {
    const res = await fetch(`${PLUGIN_RAW_MANIFEST_URL}?t=${Date.now()}`, {
      method: 'GET',
      headers: {
        'User-Agent': 'antigravity-context-monitor',
        Accept: 'application/json',
      },
      signal: AbortSignal.timeout(8000),
    });
    if (res.ok) {
      const manifest = await res.json();
      const ver = normalizeSemver(manifest?.version);
      if (ver) {
        latestVersion = ver;
        source = 'raw-github';
      } else {
        errors.push('raw-github: invalid version in plugin.json');
      }
    } else {
      errors.push(`raw-github: HTTP ${res.status}`);
    }
  } catch (err) {
    errors.push(`raw-github: ${cleanUpdateErr(err, 'timed out (8s)')}`);
  }

  // Tier 2 (Fallback): git ls-remote — zero API rate limit & inherits local git proxy/credentials
  if (!source) {
    const gitArgs = info.isGitRepo
      ? ['-C', PLUGIN_ROOT, 'ls-remote', '--tags', '--refs', 'origin']
      : ['ls-remote', '--tags', '--refs', PLUGIN_GIT_URL];
    const gitRes = await execGit(gitArgs, { timeout: 10000 });
    if (gitRes.ok) {
      let best = '';
      for (const rawLine of gitRes.stdout.split(/\r?\n/)) {
        const line = rawLine.trim();
        if (!line) continue;
        const m = line.match(/refs\/tags\/([^\s]+)$/);
        if (!m) continue;
        const ver = normalizeSemver(m[1]);
        if (!ver) continue;
        if (!best || compareSemver(ver, best) > 0) {
          best = ver;
        }
      }
      if (best) {
        latestVersion = best;
        source = 'git-ls-remote';
      } else {
        errors.push('git-ls-remote: no valid semver tags');
      }
    } else {
      const snippet = (gitRes.stderr || gitRes.error || 'failed')
        .split(/\r?\n/)
        .map((s) => s.trim())
        .find(Boolean) || 'failed';
      errors.push(`git-ls-remote: ${snippet.slice(0, 120)}`);
    }
  }

  // Tier 3 (Last resort): GitHub Tags API
  if (!source) {
    try {
      const res = await fetch(PLUGIN_TAGS_API, {
        method: 'GET',
        headers: {
          'User-Agent': 'antigravity-context-monitor',
          Accept: 'application/vnd.github+json',
        },
        signal: AbortSignal.timeout(8000),
      });
      if (res.ok) {
        const tags = await res.json();
        let best = '';
        if (Array.isArray(tags)) {
          for (const item of tags) {
            const ver = normalizeSemver(item?.name);
            if (!ver) continue;
            if (!best || compareSemver(ver, best) > 0) {
              best = ver;
            }
          }
        }
        if (best) {
          latestVersion = best;
          source = 'github-api';
        } else {
          errors.push('github-api: no valid semver tags');
        }
      } else {
        errors.push(`github-api: HTTP ${res.status}`);
      }
    } catch (err) {
      errors.push(`github-api: ${cleanUpdateErr(err, 'timed out (8s)')}`);
    }
  }

  if (source && latestVersion) {
    const hasUpdate = compareSemver(latestVersion, info.version) > 0;
    return {
      ok: true,
      currentVersion: info.version,
      latestVersion,
      hasUpdate,
      source,
      isGitRepo: info.isGitRepo,
      releasesUrl: info.releasesUrl,
      checkedAt: Date.now(),
      message: hasUpdate
        ? `Update available: v${info.version} → v${latestVersion}`
        : `Already up to date (v${info.version})`,
    };
  }

  return {
    ok: false,
    currentVersion: info.version,
    isGitRepo: info.isGitRepo,
    releasesUrl: info.releasesUrl,
    checkedAt: Date.now(),
    message: `Update check failed (${errors.join('; ')})`,
  };
}

export async function applyPluginUpdate() {
  if (pluginUpdateInFlight) {
    const info = getPluginInfo();
    return {
      ok: false,
      inFlight: true,
      isGitRepo: info.isGitRepo,
      releasesUrl: info.releasesUrl,
      message: 'Plugin update is already in progress.',
    };
  }
  const info = getPluginInfo();
  if (!info.isGitRepo) {
    return {
      ok: false,
      isGitRepo: false,
      releasesUrl: info.releasesUrl,
      message: 'Manual/ZIP install detected — download the latest release from GitHub.',
    };
  }

  pluginUpdateInFlight = true;
  try {
    const previousVersion = info.version;
    const mcpDir = join(PLUGIN_ROOT, 'mcp');
    const mcpPkgPath = join(mcpDir, 'package.json');
    const beforePkg = existsSync(mcpPkgPath) ? readFileSync(mcpPkgPath, 'utf-8') : '';

    const pullRes = await execGit(
      ['-C', PLUGIN_ROOT, 'pull', '--ff-only', 'origin', 'main'],
      { timeout: 45000 }
    );
    if (!pullRes.ok) {
      const errSnippet = (pullRes.stderr || pullRes.stdout || pullRes.error || 'git pull failed')
        .trim()
        .split(/\r?\n/)
        .filter(Boolean)
        .slice(-3)
        .join(' ')
        .slice(0, 220);
      return {
        ok: false,
        previousVersion,
        isGitRepo: true,
        releasesUrl: info.releasesUrl,
        message: errSnippet || 'git pull --ff-only origin main failed',
      };
    }

    const afterPkg = existsSync(mcpPkgPath) ? readFileSync(mcpPkgPath, 'utf-8') : '';
    const needNpmInstall = afterPkg !== beforePkg || !existsSync(join(mcpDir, 'node_modules'));
    let npmInstalled = false;
    if (needNpmInstall && existsSync(mcpPkgPath)) {
      const isWin = process.platform === 'win32';
      const npmRes = isWin
        ? await execFileAsync('cmd.exe', ['/c', 'npm.cmd', 'install', '--omit=dev'], { cwd: mcpDir, timeout: 120000 })
        : await execFileAsync('npm', ['install', '--omit=dev'], { cwd: mcpDir, timeout: 120000 });
      if (!npmRes.ok) {
        const npmErr = (npmRes.stderr || npmRes.stdout || npmRes.error || 'npm install failed')
          .trim()
          .split(/\r?\n/)
          .filter(Boolean)
          .slice(-2)
          .join(' ')
          .slice(0, 200);
        return {
          ok: false,
          previousVersion,
          newVersion: getPluginInfo().version,
          npmInstalled: false,
          isGitRepo: true,
          releasesUrl: info.releasesUrl,
          message: `git pull succeeded, but MCP npm install failed: ${npmErr}`,
        };
      }
      npmInstalled = true;
    }

    const newVersion = getPluginInfo().version;
    return {
      ok: true,
      previousVersion,
      newVersion,
      npmInstalled,
      needsReload: true,
      message: newVersion !== previousVersion
        ? `Updated v${previousVersion} → v${newVersion}${npmInstalled ? ' (MCP deps updated)' : ''}. Reload plugin to apply.`
        : `Already up to date (v${newVersion})${npmInstalled ? ' (MCP deps refreshed)' : ''}.`,
    };
  } finally {
    pluginUpdateInFlight = false;
  }
}

const ALLOWED_EXTERNAL_URL_RE = /^https:\/\/github\.com\/(?:rtk-ai\/rtk|hhh111h\/antigravity-context-monitor|FableFatale\/antigravity-context-monitor)(?:\/[A-Za-z0-9._~/-]*)?$/;

export function validateAllowedExternalUrl(rawUrl) {
  const raw = String(rawUrl || '').trim();
  if (!raw) return '';
  let parsed;
  try {
    parsed = new URL(raw);
  } catch {
    return '';
  }
  if (parsed.protocol !== 'https:' || parsed.hostname.toLowerCase() !== 'github.com') return '';
  if (parsed.username || parsed.password || parsed.port || parsed.search || parsed.hash) return '';
  const normalized = `https://github.com${parsed.pathname.replace(/\/+$/, '')}`;
  if (!ALLOWED_EXTERNAL_URL_RE.test(normalized)) return '';
  return normalized;
}

export async function openExternalUrl(rawUrl) {
  const safeUrl = validateAllowedExternalUrl(rawUrl);
  if (!safeUrl) {
    return {
      ok: false,
      url: String(rawUrl || ''),
      reason: 'URL_NOT_ALLOWED',
      message: 'Blocked: URL is not in the allowed repository allowlist.',
    };
  }
  let res;
  if (process.platform === 'win32') {
    res = await execFileAsync(
      'powershell.exe',
      ['-NoProfile', '-NonInteractive', '-Command', 'Start-Process', safeUrl],
      { timeout: 8000 }
    );
  } else if (process.platform === 'darwin') {
    res = await execFileAsync('open', [safeUrl], { timeout: 8000 });
  } else {
    res = await execFileAsync('xdg-open', [safeUrl], { timeout: 8000 });
  }
  return {
    ok: res.ok,
    url: safeUrl,
    message: res.ok
      ? `Opened ${safeUrl}`
      : (res.stderr || res.error || 'Failed to launch default browser').trim().slice(0, 160),
  };
}

export function getFullOverview({ id = 'all', day = '', model = 'all', hour = '' } = {}) {
  const data = buildOverview(id, day, model, hour);
  const acStatus = getAutoCompactStatus();
  data.autoCompact = acStatus;
  data.rtkStats = getRtkStatsSnapshot(data.targetDay);
  data.pluginInfo = getPluginInfo();
  data.convService = {
    available: convServiceCache.available,
    count: convServiceCache.map.size,
    lastUpdatedAt: convServiceCache.lastUpdatedAt,
  };
  if (data.latestWatermark && acStatus.thresholdTokens) {
    data.latestWatermark.threshold = acStatus.thresholdTokens;
    data.latestWatermark.pct = Math.min(100, Math.round((data.latestWatermark.contextTokens / acStatus.thresholdTokens) * 100));
  }
  return data;
}

export function updateAutoCompactConfig(body = {}) {
  syncAutoCompactConfigFromDisk();
  if (typeof body.enabled === 'boolean') autoCompactConfig.enabled = body.enabled;
  if (body.lang && VALID_LANGS.has(body.lang)) autoCompactConfig.lang = body.lang;
  if (body.resolvedLang && VALID_LANGS.has(body.resolvedLang)) autoCompactConfig.resolvedLang = body.resolvedLang;
  if (VALID_THRESHOLD_MODES.has(body.thresholdMode)) {
    autoCompactConfig.thresholdMode = body.thresholdMode;
    if (body.thresholdMode === 'manual_next') autoCompactConfig.manualSetAt = Date.now();
  }
  if (body.thresholdK !== undefined) {
    autoCompactConfig.thresholdK = Math.max(50, Math.min(500, Number(body.thresholdK) || 180));
    if (autoCompactConfig.thresholdMode === 'manual_next') autoCompactConfig.manualSetAt = Date.now();
  }
  if (body.idleSeconds !== undefined) autoCompactConfig.idleSeconds = Math.max(2, Math.min(600, Number(body.idleSeconds) || 20));
  if (body.cooldownSeconds !== undefined) autoCompactConfig.cooldownSeconds = Math.max(15, Math.min(3600, Number(body.cooldownSeconds) || 60));
  if (body.inputIdleSeconds !== undefined) autoCompactConfig.inputIdleSeconds = Math.max(5, Math.min(60, Number(body.inputIdleSeconds) || 12));
  if (VALID_MODES.has(body.mode)) autoCompactConfig.mode = body.mode;
  if (VALID_SEND_KEYS.has(body.sendKey)) autoCompactConfig.sendKey = body.sendKey;
  if (typeof body.draftProtect === 'boolean') autoCompactConfig.draftProtect = body.draftProtect;
  if (typeof body.verifyCompactSend === 'boolean') autoCompactConfig.verifyCompactSend = body.verifyCompactSend;
  if (typeof body.subagentOffload === 'boolean') autoCompactConfig.subagentOffload = body.subagentOffload;
  if (typeof body.postCompactLedger === 'boolean') autoCompactConfig.postCompactLedger = body.postCompactLedger;
  if (typeof body.handoffArchiveOld === 'boolean') autoCompactConfig.handoffArchiveOld = body.handoffArchiveOld;
  if (typeof body.idleGuardEnabled === 'boolean') autoCompactConfig.idleGuardEnabled = body.idleGuardEnabled;
  if (body.idleGuardMode === 'auto' || body.idleGuardMode === 'manual') {
    autoCompactConfig.idleGuardMode = body.idleGuardMode;
  }
  if (body.idleGuardMinK !== undefined) {
    autoCompactConfig.idleGuardMinK = Math.max(50, Math.min(400, Number(body.idleGuardMinK) || 120));
  }
  if (body.idleGuardResetMin !== undefined) {
    autoCompactConfig.idleGuardResetMin = Math.max(2, Math.min(30, Number(body.idleGuardResetMin) || 5));
  }
  if (body.idleGuardMaxPerHour !== undefined) {
    autoCompactConfig.idleGuardMaxPerHour = Math.max(1, Math.min(30, Number(body.idleGuardMaxPerHour) || 6));
  }
  if (typeof body.rtkPath === 'string') {
    const nextPath = body.rtkPath.trim().replace(/^["']|["']$/g, '').slice(0, 260);
    if (nextPath !== autoCompactConfig.rtkPath) {
      autoCompactConfig.rtkPath = nextPath;
      if (nextPath) rtkAutoInitAttempted = false;
      rtkCache.checkedAt = 0;
      refreshRtkStatsAsync(true);
    }
  }
  autoCompactConfig.snoozedUntil = 0;
  runtimeDiagnostics.unverifiedRetryUntil = 0;
  runtimeDiagnostics.lastUnverifiedConvId = '';
  runtimeDiagnostics.deferredUntil = 0;
  saveAutoCompactConfig(autoCompactConfig, { forceUserWrite: true });
  return getAutoCompactStatus();
}

export function snoozeAutoCompact(body = {}) {
  syncAutoCompactConfigFromDisk();
  const sec = Math.max(30, Math.min(3600, Number(body.seconds) || Number(autoCompactConfig.cooldownSeconds) || 120));
  autoCompactConfig.snoozedUntil = Date.now() + sec * 1000;
  if (body.bumpK) {
    const target = getLatestActiveWatermark();
    const curK = Math.ceil((target?.contextTotal || autoCompactConfig.effectiveThresholdK * 1000) / 1000);
    autoCompactConfig.thresholdMode = 'manual_next';
    autoCompactConfig.thresholdK = Math.min(500, Math.max(curK + Number(body.bumpK), (autoCompactConfig.effectiveThresholdK || 180) + Number(body.bumpK)));
    autoCompactConfig.manualSetAt = Date.now();
    autoCompactConfig.snoozedUntil = 0;
  }
  saveAutoCompactConfig(autoCompactConfig);
  try { autoCompactConfigMtime = statSync(AUTO_COMPACT_PATH).mtimeMs; } catch {}
  return getAutoCompactStatus();
}

export { getAutoCompactStatus, triggerCompactNow, evaluateAutoCompact, getIndexHtml };

const server = createServer(async (req, res) => {
  const url = new URL(req.url || '/', 'http://127.0.0.1');

  if (url.pathname === '/' || url.pathname === '/index.html') {
    res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store' });
    res.end(getIndexHtml());
    return;
  }

  if (url.pathname === '/api/overview') {
    const data = getFullOverview({
      id: url.searchParams.get('id') || 'all',
      day: url.searchParams.get('day') || '',
      model: url.searchParams.get('model') || 'all',
      hour: url.searchParams.get('hour') ?? '',
    });
    res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' });
    res.end(JSON.stringify(data));
    return;
  }

  if (url.pathname === '/api/auto-compact' && req.method === 'GET') {
    res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' });
    res.end(JSON.stringify(getAutoCompactStatus()));
    return;
  }

  if (url.pathname === '/api/auto-compact' && req.method === 'POST') {
    const body = await readJsonBody(req);
    res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' });
    res.end(JSON.stringify(updateAutoCompactConfig(body)));
    return;
  }

  if (url.pathname === '/api/auto-compact/trigger-now' && req.method === 'POST') {
    const result = await triggerCompactNow('web_toast_confirm');
    res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' });
    res.end(JSON.stringify({ result, status: getAutoCompactStatus() }));
    return;
  }

  if (url.pathname === '/api/auto-compact/snooze' && req.method === 'POST') {
    const body = await readJsonBody(req);
    res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' });
    res.end(JSON.stringify(snoozeAutoCompact(body)));
    return;
  }

  if (url.pathname === '/api/auto-compact/test' && req.method === 'POST') {
    const result = await evaluateAutoCompact(true);
    res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' });
    res.end(JSON.stringify({ result, status: getAutoCompactStatus() }));
    return;
  }

  if (url.pathname === '/api/rtk/install' && req.method === 'POST') {
    const result = await installRtkCli();
    res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' });
    res.end(JSON.stringify(result));
    return;
  }

  if (url.pathname === '/api/rtk/init' && req.method === 'POST') {
    const result = await initRtkAntigravityPlugin();
    res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' });
    res.end(JSON.stringify(result));
    return;
  }

  if (url.pathname === '/api/plugin/check-update' && req.method === 'POST') {
    const result = await checkPluginUpdate();
    res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' });
    res.end(JSON.stringify(result));
    return;
  }

  if (url.pathname === '/api/plugin/apply-update' && req.method === 'POST') {
    const result = await applyPluginUpdate();
    res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' });
    res.end(JSON.stringify(result));
    return;
  }

  if (url.pathname === '/api/open-url' && req.method === 'POST') {
    const body = await readJsonBody(req);
    const result = await openExternalUrl(body.url);
    res.writeHead(result.ok ? 200 : 400, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' });
    res.end(JSON.stringify(result));
    return;
  }

  res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' });
  res.end('Not found');
});

const isDirectRun = process.argv[1] && fileURLToPath(import.meta.url).toLowerCase() === resolve(process.argv[1]).toLowerCase();
if (isDirectRun) {
  writeSidecarHeartbeat();
  const heartbeatTimer = setInterval(() => {
    writeSidecarHeartbeat();
  }, 5000);
  if (typeof heartbeatTimer.unref === 'function') heartbeatTimer.unref();

  const onShutdown = () => {
    clearSidecarHeartbeat();
  };
  process.once('exit', onShutdown);
  process.once('SIGINT', () => { onShutdown(); process.exit(0); });
  process.once('SIGTERM', () => { onShutdown(); process.exit(0); });

  setInterval(() => {
    evaluateAutoCompact(false).catch(() => {});
  }, 3000);

  server.listen(PORT, '127.0.0.1', () => {
    const addr = server.address();
    console.log(`Context & Cache Monitor listening on http://127.0.0.1:${addr.port}`);
  });
}
