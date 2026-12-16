import { execFileSync, execSync } from 'node:child_process';
import { appendFileSync, copyFileSync, existsSync, mkdirSync, readdirSync, readFileSync, statSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { readJsonSafe, writeJsonAtomic } from '../lib/atomic-json.mjs';

const APP_DATA = process.env.ANTIGRAVITY_APP_DATA_DIR || join(homedir(), '.gemini', 'antigravity');
const PLUGIN_DATA_DIR = join(APP_DATA, 'plugin_data', 'context-monitor');
const AUTO_COMPACT_PATH = join(PLUGIN_DATA_DIR, 'auto-compact.json');
const AUDIT_LOG_PATH = join(PLUGIN_DATA_DIR, 'handoff-audit.jsonl');

function getPostHandoffCommand() {
  const res = readJsonSafe(AUTO_COMPACT_PATH, { retries: 3, retryDelayMs: 20 });
  if (!res.ok || !res.exists || !res.data) return '';
  return typeof res.data?.postHandoffCommand === 'string' ? res.data.postHandoffCommand.trim() : '';
}

function runPostHandoffAudit(record) {
  const result = {
    auditLogged: false,
    auditLogPath: AUDIT_LOG_PATH,
    hookExecuted: false,
    hookOk: null,
  };
  try {
    mkdirSync(PLUGIN_DATA_DIR, { recursive: true });
    appendFileSync(AUDIT_LOG_PATH, `${JSON.stringify(record)}\n`, 'utf-8');
    result.auditLogged = true;
  } catch (err) {
    result.auditError = String(err?.message || err).slice(0, 200);
  }

  const cmd = getPostHandoffCommand();
  if (!cmd) return result;

  result.hookExecuted = true;
  try {
    const stdout = execSync(cmd, {
      encoding: 'utf-8',
      timeout: 15000,
      stdio: ['ignore', 'pipe', 'pipe'],
      env: {
        ...process.env,
        HANDOFF_SOURCE_CONV_ID: String(record.sourceConvId || ''),
        HANDOFF_NEW_CONV_ID: String(record.newConvId || ''),
        HANDOFF_TITLE: String(record.title || ''),
        HANDOFF_BRIEF_CHARS: String(record.briefChars || 0),
        HANDOFF_PROMPT_CHARS: String(record.promptChars || 0),
        HANDOFF_AUDIT_LOG: AUDIT_LOG_PATH,
        HANDOFF_AUDIT_JSON: JSON.stringify(record),
      },
    });
    result.hookOk = true;
    const trimmed = String(stdout || '').trim();
    if (trimmed) result.hookOutputPreview = trimmed.slice(0, 240);
  } catch (err) {
    result.hookOk = false;
    result.hookError = String(err?.stderr || err?.message || err).replace(/\s+/g, ' ').trim().slice(0, 240);
  }
  return result;
}

function recordAutoHandoffHistory({ convId, convTitle, contextTotal, newConvId, archiveOld, ok, reason, message }) {
  try {
    const res = readJsonSafe(AUTO_COMPACT_PATH, { retries: 4, retryDelayMs: 25 });
    if (!res.ok || !res.exists || !res.data || typeof res.data !== 'object') return false;
    const cfg = res.data;
    const now = Date.now();
    const effectiveK = cfg.thresholdMode === 'auto'
      ? (Number(cfg.effectiveThresholdK) || Number(cfg.thresholdK) || 180)
      : (Number(cfg.thresholdK) || Number(cfg.effectiveThresholdK) || 180);
    const thresholdTokens = Math.max(50, effectiveK) * 1000;
    const entry = {
      ts: now,
      convId,
      convTitle,
      contextTotal: Number(contextTotal) || 0,
      thresholdTokens,
      mode: 'auto_handoff',
      triggerReason: 'threshold',
      ok: Boolean(ok),
      reason: reason || (ok ? 'AUTO_HANDOFF' : 'HANDOFF_ERROR'),
      message,
      newConvId: newConvId || '',
      archivedOld: Boolean(archiveOld),
      isTest: false,
    };
    cfg.lastTriggeredAt = now;
    cfg.lastTriggeredConvId = convId;
    cfg.lastTriggeredStatus = `${ok ? '成功' : '未触发'}: ${message}`;
    if (ok && cfg.thresholdMode === 'manual_next') {
      cfg.thresholdMode = 'auto';
    }
    cfg.history = [entry, ...(Array.isArray(cfg.history) ? cfg.history : [])].slice(0, 30);
    return writeJsonAtomic(AUTO_COMPACT_PATH, cfg, { retries: 5, retryDelayMs: 25 }).ok;
  } catch {
    return false;
  }
}

async function callConversationApi(addr, csrf, method, body) {
  const res = await fetch(`http://${addr}/product.v1.ConversationService/${method}`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      'Connect-Protocol-Version': '1',
      'x-antigravity-csrf-token': csrf,
    },
    body: JSON.stringify(body),
  });
  const text = await res.text();
  let data;
  try {
    data = JSON.parse(text);
  } catch {
    data = { raw: text };
  }
  if (!res.ok) {
    throw new Error(`${method} failed (HTTP ${res.status}): ${text.slice(0, 300)}`);
  }
  return data;
}

function unquoteArg(val) {
  if (val === undefined || val === null) return '';
  const s = String(val).trim();
  if (s.startsWith('"') && s.endsWith('"')) {
    try {
      return JSON.parse(s);
    } catch {
      return s.slice(1, -1);
    }
  }
  return s;
}

function fmtSize(bytes) {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

function runGit(cwd, args) {
  try {
    return execFileSync('git', ['-C', cwd, ...args], {
      encoding: 'utf-8',
      timeout: 2000,
      stdio: ['ignore', 'pipe', 'ignore'],
    }).trim();
  } catch {
    return '';
  }
}

function collectGitSnapshots(editedPaths) {
  const homeNorm = resolve(homedir()).toLowerCase();
  const candidateDirs = [];
  for (const p of editedPaths) {
    const d = dirname(p);
    if (d && existsSync(d)) candidateDirs.push(d);
  }
  if (process.cwd() && existsSync(process.cwd()) && resolve(process.cwd()).toLowerCase() !== homeNorm) {
    candidateDirs.push(process.cwd());
  }

  const seenRoots = new Set();
  const snapshots = [];

  for (const dir of candidateDirs) {
    if (snapshots.length >= 2) break;
    const root = runGit(dir, ['rev-parse', '--show-toplevel']);
    if (!root) continue;
    const normKey = resolve(root).toLowerCase();
    if (normKey === homeNorm || seenRoots.has(normKey)) continue;
    seenRoots.add(normKey);

    const branch = runGit(root, ['rev-parse', '--abbrev-ref', 'HEAD']) || 'detached';
    const rawStatus = runGit(root, ['status', '--short']);
    const statusLines = rawStatus ? rawStatus.split(/\r?\n/).filter(Boolean).slice(0, 15) : [];
    const rawLog = runGit(root, ['log', '-n', '3', '--oneline']);
    const recentCommits = rawLog ? rawLog.split(/\r?\n/).filter(Boolean) : [];

    snapshots.push({
      root: resolve(root),
      branch,
      statusLines,
      recentCommits,
    });
  }

  return snapshots;
}

function collectProjectDocs(editedPaths) {
  const DOC_NAMES = ['AGENTS.md', 'HANDOFF_MEMORY.md', 'CLAUDE.md', 'SPEC.md'];
  const homeNorm = resolve(homedir()).toLowerCase();
  const dirMap = new Map();

  const addDir = (dir) => {
    if (!dir) return;
    try {
      if (!existsSync(dir)) return;
      const abs = resolve(dir);
      const norm = abs.toLowerCase();
      if (norm === homeNorm || dirMap.has(norm)) return;
      dirMap.set(norm, abs);
    } catch {}
  };

  // Prioritize detected git/project roots first
  const seedDirs = [];
  for (const p of editedPaths || []) {
    const d = dirname(p);
    if (d && existsSync(d)) seedDirs.push(d);
  }
  if (process.cwd() && existsSync(process.cwd()) && resolve(process.cwd()).toLowerCase() !== homeNorm) {
    seedDirs.push(process.cwd());
  }

  for (const dir of seedDirs) {
    const root = runGit(dir, ['rev-parse', '--show-toplevel']);
    if (root) addDir(root);
  }

  // Walk parent directories of edited files (stop at home directory or filesystem root)
  for (const p of editedPaths || []) {
    let cur = dirname(p);
    for (let depth = 0; depth < 6 && cur; depth++) {
      const abs = resolve(cur);
      const norm = abs.toLowerCase();
      if (norm === homeNorm) break;
      addDir(abs);
      const parent = dirname(abs);
      if (!parent || parent === abs) break;
      cur = parent;
    }
  }

  if (process.cwd() && resolve(process.cwd()).toLowerCase() !== homeNorm) {
    addDir(process.cwd());
  }

  const seenFiles = new Set();
  const found = [];
  for (const dir of dirMap.values()) {
    for (const name of DOC_NAMES) {
      const full = join(dir, name);
      try {
        if (!existsSync(full) || !statSync(full).isFile()) continue;
        const abs = resolve(full);
        const norm = abs.toLowerCase();
        if (seenFiles.has(norm)) continue;
        seenFiles.add(norm);
        found.push(abs);
        if (found.length >= 6) return found;
      } catch {}
    }
  }

  return found;
}

function extractMarkdownSection(md, headingRegex) {
  const lines = String(md || '').split(/\r?\n/);
  let start = -1;
  for (let i = 0; i < lines.length; i++) {
    if (headingRegex.test(lines[i])) {
      start = i + 1;
      break;
    }
  }
  if (start === -1) return '';
  const body = [];
  for (let i = start; i < lines.length; i++) {
    if (/^##\s+/.test(lines[i])) break;
    body.push(lines[i]);
  }
  return body.join('\n').trim();
}

function extractMarkdownSubSection(md, headingRegex) {
  const lines = String(md || '').split(/\r?\n/);
  let start = -1;
  for (let i = 0; i < lines.length; i++) {
    if (headingRegex.test(lines[i])) {
      start = i + 1;
      break;
    }
  }
  if (start === -1) return '';
  const body = [];
  for (let i = start; i < lines.length; i++) {
    if (/^#{2,3}\s+/.test(lines[i])) break;
    body.push(lines[i]);
  }
  return body.join('\n').trim();
}

function truncateClean(text, maxLen = 240) {
  const s = String(text || '').trim();
  if (s.length <= maxLen) return s;
  const slice = s.slice(0, maxLen);
  const minCut = Math.floor(maxLen * 0.6);
  let cut = -1;
  for (let i = slice.length - 1; i >= minCut; i--) {
    if (/[\s，。；,;)\]`]/.test(slice[i])) {
      cut = i;
      break;
    }
  }
  const head = (cut >= minCut ? slice.slice(0, cut) : slice).replace(/[\s,;，；]+$/, '');
  return `${head}...`;
}

function extractMissingUpstreamBoundaries(upstreamBrief, currentBrief, upstreamId) {
  const up = String(upstreamBrief || '');
  const cur = String(currentBrief || '');
  if (!up || !cur) return [];
  const curDates = new Set(cur.match(/\b20\d{2}[-/]\d{2}[-/]\d{2}\b/g) || []);
  const boundaryLineRe = /(?:--start=|--end=|<=|>=|~|至|截止|cutoff|boundary|date\s*range|window|口径|周期|严禁超过|不得超过|do not exceed)/i;
  const isoDateRe = /\b20\d{2}[-/]\d{2}[-/]\d{2}\b/g;

  let sectionPriority = 1;
  const candidates = [];
  const lines = up.split(/\r?\n/);
  for (let idx = 0; idx < lines.length; idx++) {
    const line = lines[idx].trim();
    if (!line) continue;
    if (/^###\s+(?:\(c\)\s*)?Active Data Scope\b/i.test(line)) {
      sectionPriority = 4;
      continue;
    }
    if (/^##\s+Persistent Invariants\b/i.test(line)) {
      sectionPriority = 3;
      continue;
    }
    if (/^##\s+(?:\d+\.\s*)?(?:Pending Proposals|Next Pending Steps)\b/i.test(line)) {
      sectionPriority = 2;
      continue;
    }
    if (/^##\s+/.test(line)) {
      sectionPriority = 1;
      continue;
    }
    if (!boundaryLineRe.test(line)) continue;
    const dates = line.match(isoDateRe);
    if (!dates || dates.length === 0) continue;
    const missingDates = [...new Set(dates)].filter((d) => !curDates.has(d));
    if (missingDates.length === 0) continue;
    candidates.push({
      priority: sectionPriority,
      missingDates,
      compact: truncateClean(line.replace(/^[-*]\s*/, ''), 240),
      idx,
    });
  }

  candidates.sort((a, b) =>
    b.priority - a.priority ||
    b.missingDates.length - a.missingDates.length ||
    a.idx - b.idx
  );

  const alerts = [];
  const coveredDates = new Set();
  const seenText = new Set();
  const shortUp = String(upstreamId || '').slice(0, 8);
  for (const c of candidates) {
    const newDates = c.missingDates.filter((d) => !coveredDates.has(d));
    if (newDates.length === 0) continue;
    const textKey = c.compact.slice(0, 80);
    if (seenText.has(textKey)) continue;
    seenText.add(textKey);
    for (const d of c.missingDates) coveredDates.add(d);
    alerts.push(`- [Upstream hop ${shortUp} — verify if still active, missing ${newDates.join(', ')}]: ${c.compact}`);
    if (alerts.length >= 6) break;
  }
  return alerts;
}

function extractCarriedInvariants(handoffChain, currentBriefText) {
  const cur = String(currentBriefText || '').trim();
  const hasPersistent = /^##\s+Persistent Invariants\b/mi.test(cur);
  const curDataScope = extractMarkdownSubSection(cur, /^###\s+(?:\(c\)\s*)?Active Data Scope\b/i);
  if (!Array.isArray(handoffChain) || handoffChain.length === 0) {
    return { carriedInvariants: '', carriedDataScope: '' };
  }

  const capText = (text, maxChars = 2000) => {
    const trimmed = String(text || '').trim();
    if (trimmed.length <= maxChars) return trimmed;
    return `${trimmed.slice(0, maxChars).trimEnd()}\n...(truncated)`;
  };

  let carriedInvariants = '';
  let carriedScopeSection = '';
  let missingBoundaryAlerts = [];
  let checkedLatestUpstream = false;

  for (let i = handoffChain.length - 1; i >= 0; i--) {
    const id = handoffChain[i];
    if (!id) continue;
    const briefFile = join(APP_DATA, 'brain', id, 'scratch', 'handoff-brief.md');
    if (!existsSync(briefFile)) continue;
    let content = '';
    try {
      content = readFileSync(briefFile, 'utf-8').trim();
    } catch {
      continue;
    }
    if (!content || (cur && content === cur)) continue;

    if (!checkedLatestUpstream) {
      checkedLatestUpstream = true;
      if (cur) {
        missingBoundaryAlerts = extractMissingUpstreamBoundaries(content, cur, id);
      }
    }

    if (!hasPersistent && !carriedInvariants) {
      const persistent = extractMarkdownSection(content, /^##\s+Persistent Invariants\b/i);
      if (persistent) {
        carriedInvariants = capText(persistent, 2000);
      } else {
        const constraints = extractMarkdownSection(content, /^##\s+Active User Constraints\b/i);
        const runtime = extractMarkdownSection(content, /^##\s+Runtime\s*&\s*Dependencies\b/i);
        if (constraints || runtime) {
          const parts = [];
          if (runtime) parts.push(`### Runtime & Dependencies\n${runtime}`);
          if (constraints) parts.push(`### Active User Constraints\n${constraints}`);
          carriedInvariants = capText(parts.join('\n\n'), 2000);
        }
      }
    }

    if (!curDataScope && !carriedScopeSection) {
      const upScope = extractMarkdownSubSection(content, /^###\s+(?:\(c\)\s*)?Active Data Scope\b/i);
      if (upScope) {
        carriedScopeSection = capText(upScope, 1500);
      }
    }

    if ((hasPersistent || carriedInvariants) && (curDataScope || carriedScopeSection) && checkedLatestUpstream) {
      break;
    }
  }

  const scopeParts = [];
  if (carriedScopeSection) scopeParts.push(carriedScopeSection);
  if (missingBoundaryAlerts.length > 0) scopeParts.push(missingBoundaryAlerts.join('\n'));
  const carriedDataScope = capText(scopeParts.join('\n\n'), 1800);

  return { carriedInvariants, carriedDataScope };
}

function collectChainConfirmedDecisions(handoffChain, currentDecisions, currentConvId) {
  const merged = [];
  const seen = new Set();
  const pushUnique = (item) => {
    const clean = String(item || '').replace(/\s+/g, ' ').trim();
    if (!clean) return;
    const key = clean.toLowerCase().slice(0, 140);
    if (seen.has(key)) return;
    seen.add(key);
    merged.push(clean);
  };

  if (Array.isArray(handoffChain)) {
    const upstreamIds = handoffChain.filter((id) => id && id !== currentConvId).slice(-5);
    for (const id of upstreamIds) {
      const logPath = join(APP_DATA, 'brain', id, '.system_generated', 'logs', 'transcript.jsonl');
      if (!existsSync(logPath)) continue;
      try {
        const lines = readFileSync(logPath, 'utf-8').split('\n').filter(Boolean);
        let pendingQ = '';
        for (const line of lines) {
          let o;
          try { o = JSON.parse(line); } catch { continue; }
          if (o.type === 'GENERIC' && typeof o.content === 'string' && pendingQ && /\bA1:\s*/.test(o.content)) {
            const answers = o.content
              .split(/\r?\n/)
              .filter((l) => /^A\d+:\s*/.test(l.trim()))
              .map((l) => l.trim());
            if (answers.length > 0) {
              pushUnique(`Q: ${pendingQ.slice(0, 100)} => ${answers.join(' | ').slice(0, 160)}`);
            }
            pendingQ = '';
          }
          if (Array.isArray(o.tool_calls)) {
            for (const tc of o.tool_calls) {
              if (tc.name === 'ask_question' && tc.args?.questions) {
                try {
                  const rawQ = unquoteArg(tc.args.questions);
                  const parsedQ = typeof rawQ === 'string' ? JSON.parse(rawQ) : rawQ;
                  if (Array.isArray(parsedQ) && parsedQ.length > 0) {
                    pendingQ = parsedQ.map((item) => item.question || '').filter(Boolean).join(' ; ');
                  }
                } catch {}
              }
            }
          }
        }
      } catch {}
    }
  }

  for (const d of currentDecisions || []) pushUnique(d);
  return merged.slice(-8);
}

function collectBrainArtifacts(convId, briefPath) {
  const brainDir = join(APP_DATA, 'brain', convId);
  if (!existsSync(brainDir)) return [];

  const normBrief = briefPath ? resolve(briefPath).toLowerCase() : '';
  const items = [];

  const scanDir = (dir) => {
    let entries = [];
    try {
      entries = readdirSync(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const ent of entries) {
      if (ent.name.startsWith('.')) continue;
      const fullPath = join(dir, ent.name);
      if (ent.isDirectory()) {
        if (ent.name === 'scratch' || ent.name === 'browser_sandbox') {
          scanDir(fullPath);
        }
        continue;
      }
      if (normBrief && resolve(fullPath).toLowerCase() === normBrief) continue;
      try {
        const st = statSync(fullPath);
        items.push(`${fullPath} (${fmtSize(st.size)})`);
      } catch {
        items.push(fullPath);
      }
    }
  };

  scanDir(brainDir);
  return items.slice(0, 12);
}

function copyBrainArtifacts(sourceConvId, targetConvId) {
  if (!sourceConvId || !targetConvId || sourceConvId === targetConvId) return [];
  const srcDir = join(APP_DATA, 'brain', sourceConvId);
  if (!existsSync(srcDir)) return [];
  const dstDir = join(APP_DATA, 'brain', targetConvId);
  const copied = [];
  let entries = [];
  try {
    entries = readdirSync(srcDir, { withFileTypes: true });
  } catch {
    return [];
  }
  try {
    mkdirSync(dstDir, { recursive: true });
  } catch {
    return [];
  }
  for (const ent of entries) {
    if (!ent.isFile() || ent.name.startsWith('.')) continue;
    if (ent.name === 'handoff-summary.md' || ent.name === 'handoff-summary.md.metadata.json') continue;
    const srcPath = join(srcDir, ent.name);
    const dstPath = join(dstDir, ent.name);
    if (existsSync(dstPath)) continue;
    try {
      copyFileSync(srcPath, dstPath);
      copied.push(ent.name);
    } catch {}
  }
  return copied;
}

function writeHandoffSummaryArtifact(targetConvId, info) {
  if (!targetConvId) return false;
  const dstDir = join(APP_DATA, 'brain', targetConvId);
  try {
    mkdirSync(dstDir, { recursive: true });
    const nowIso = new Date().toISOString();
    const srcShort = String(info.sourceConvId || '').slice(0, 8);
    const lines = [
      `# Handoff Summary — ${info.cleanTitle} (Hop #${info.hopCount})`,
      '',
      `- **Source Conversation**: [${srcShort}](conversation://${info.sourceConvId}) (\`~${Math.round((info.sourceTokens || 0) / 1000)}K\` tokens, \`${info.userTurns || 0}\` user turns)`,
      `- **Model**: \`${info.model || 'unknown'}\``,
      `- **Handoff Time**: \`${nowIso}\``,
      `- **Source Transcript**: \`${info.sourceTranscriptPath || ''}\``,
    ];
    if (Array.isArray(info.handoffChain) && info.handoffChain.length > 0) {
      const chainLinks = info.handoffChain
        .map((id, idx) => `[Hop ${idx + 1}: ${String(id).slice(0, 8)}](conversation://${id})`)
        .join(' → ');
      lines.push(`- **Handoff Chain**: ${chainLinks}`);
    }
    if (info.semanticBrief) {
      lines.push('', '---', '', info.semanticBrief);
    }
    if (info.lastAssistantConclusion) {
      const lineTag = info.lastAssistantLine ? ` (Transcript L${info.lastAssistantLine})` : '';
      lines.push('', `## Last Substantive Assistant Reply${lineTag}`, '', info.lastAssistantConclusion);
    }
    if (info.carriedInvariants) {
      lines.push('', '## Persistent Invariants (Carried Forward Verbatim)', '', info.carriedInvariants);
    }
    if (info.carriedDataScope) {
      lines.push('', '## Inherited Data Scope & Hard Boundaries (Auto-Carried)', '', info.carriedDataScope);
    }
    if (Array.isArray(info.projectDocs) && info.projectDocs.length > 0) {
      lines.push('', '## Project Memory & Anchor Docs', ...info.projectDocs.map((p) => `- \`${p}\``));
    }
    if (Array.isArray(info.editedFiles) && info.editedFiles.length > 0) {
      lines.push('', '## Recent Modified Files', ...info.editedFiles.map((f) => `- \`${f}\``));
    }
    const mdPath = join(dstDir, 'handoff-summary.md');
    const metaPath = join(dstDir, 'handoff-summary.md.metadata.json');
    writeFileSync(mdPath, `${lines.join('\n')}\n`, 'utf-8');
    writeFileSync(
      metaPath,
      JSON.stringify({
        summary: `Auto-Handoff Summary (Hop #${info.hopCount}) from ${srcShort}: semantic brief, clickable handoff chain, anchor docs, and persistent invariants.`,
        updatedAt: nowIso,
        userFacing: true,
      }, null, 2),
      'utf-8'
    );
    return true;
  } catch {
    return false;
  }
}

function parseTranscript(convId) {
  const logPath = join(APP_DATA, 'brain', convId, '.system_generated', 'logs', 'transcript.jsonl');
  if (!existsSync(logPath)) {
    throw new Error(`Transcript not found: ${logPath}`);
  }
  const lines = readFileSync(logPath, 'utf-8').split('\n').filter(Boolean);
  let lastModel = '';
  let lastTokens = 0;
  let userTurns = 0;
  let lastFocus = '';
  let lastSteps = null;
  let lastAssistantConclusion = '';
  let lastAssistantLine = 0;
  let lastAssistantOrigChars = 0;
  let lastAssistantTruncated = false;
  const MAX_ASSISTANT_REPLY_CHARS = 3500;
  const handoffChain = [];
  const recentUserTurns = [];
  const editedFiles = new Map();
  const readFiles = new Map();
  const recentCommands = [];
  const recentErrors = [];
  let runtimeModuleErrCount = 0;
  const webSearches = new Set();
  const confirmedDecisions = [];
  let pendingAskQuestions = null;

  for (let lineIdx = 0; lineIdx < lines.length; lineIdx++) {
    const line = lines[lineIdx];
    let o;
    try {
      o = JSON.parse(line);
    } catch {
      continue;
    }

    if (o.type === 'GENERIC' && typeof o.content === 'string') {
      if (pendingAskQuestions && /\bA1:\s*/.test(o.content)) {
        const answers = o.content
          .split(/\r?\n/)
          .filter((l) => /^A\d+:\s*/.test(l.trim()))
          .map((l) => l.trim());
        if (answers.length > 0) {
          const qSummary = pendingAskQuestions.slice(0, 100);
          const aSummary = answers.join(' | ').slice(0, 160);
          confirmedDecisions.push(`Q: ${qSummary} => ${aSummary}`);
        }
        pendingAskQuestions = null;
      } else {
        const exitMatch = o.content.match(/Command exited with code (\d+)/);
        if (exitMatch && Number(exitMatch[1]) !== 0) {
          const outPart = o.content.split(/Command output:\s*/i)[1] || o.content;
          if (lineIdx > 0 && outPart.includes('Cannot find module')) {
            runtimeModuleErrCount++;
          }
          const cleanErr = outPart.replace(/\s+/g, ' ').trim().slice(0, 180);
          if (cleanErr) recentErrors.push({ lineIdx, text: `[exit ${exitMatch[1]}] ${cleanErr}` });
        }
      }
    }

    if (o.type === 'USER_INPUT') {
      userTurns++;
      const m = String(o.content || '').match(/<USER_REQUEST>\s*([\s\S]*?)\s*<\/USER_REQUEST>/);
      if (m && m[1]) {
        const reqText = m[1].trim();
        if (reqText.startsWith('[Auto-Handoff Summary from conversation ')) {
          const chainMatch = reqText.match(/^- Handoff chain:\s*(.+)$/m);
          if (chainMatch && chainMatch[1]) {
            for (const id of chainMatch[1].split('->').map((s) => s.trim()).filter(Boolean)) {
              if (!handoffChain.includes(id)) handoffChain.push(id);
            }
          } else {
            const prevMatch = reqText.match(/^\[Auto-Handoff Summary from conversation ([^\]]+)\]/);
            if (prevMatch && prevMatch[1] && !handoffChain.includes(prevMatch[1].trim())) {
              handoffChain.push(prevMatch[1].trim());
            }
          }
        } else {
          const compactReq = reqText.replace(/\s+/g, ' ').slice(0, 200);
          if (compactReq) recentUserTurns.push(compactReq);
        }
      }
    }

    if (o.type === 'PLANNER_RESPONSE') {
      if (o.model) lastModel = o.model;
      if (typeof o.input_tokens === 'number' || typeof o.cache_read_tokens === 'number') {
        lastTokens = (o.input_tokens || 0) + (o.cache_read_tokens || 0);
      }
      if (typeof o.content === 'string' && o.content.trim()) {
        const normalized = o.content.trim().replace(/\r?\n{3,}/g, '\n\n');
        // Keep the latest substantive reply; do not let a tiny acknowledgment overwrite a rich proposal list
        if (normalized.length >= 120 || !lastAssistantConclusion || lastAssistantOrigChars < 200) {
          lastAssistantLine = lineIdx + 1;
          lastAssistantOrigChars = normalized.length;
          if (normalized.length <= MAX_ASSISTANT_REPLY_CHARS) {
            lastAssistantConclusion = normalized;
            lastAssistantTruncated = false;
          } else {
            let cut = normalized.slice(0, MAX_ASSISTANT_REPLY_CHARS);
            const lastNl = cut.lastIndexOf('\n');
            if (lastNl > MAX_ASSISTANT_REPLY_CHARS * 0.6) cut = cut.slice(0, lastNl);
            lastAssistantConclusion = `${cut}\n...[truncated at ${cut.length}/${normalized.length} chars; read line ${lineIdx + 1} of ${logPath} for full text]`;
            lastAssistantTruncated = true;
          }
        }
      }
    }

    if (o.type === 'ERROR_MESSAGE' && o.error) {
      const errText = String(o.error).replace(/\s+/g, ' ').trim().slice(0, 180);
      if (errText && !/^API error \(attempt \d+\):/i.test(errText)) {
        recentErrors.push({ lineIdx, text: errText });
      }
    }

    if (Array.isArray(o.tool_calls)) {
      for (const tc of o.tool_calls) {
        const name = tc.name || '';
        const args = tc.args || {};
        if ((name === 'write_file' || name === 'edit_file') && args.Path) {
          const p = unquoteArg(args.Path);
          editedFiles.delete(p);
          editedFiles.set(p, name === 'write_file' ? 'write' : 'edit');
        } else if (name === 'read_file' && args.Path) {
          const p = unquoteArg(args.Path);
          const sLine = unquoteArg(args.StartLine);
          const eLine = unquoteArg(args.EndLine);
          const range = sLine || eLine ? `L${sLine || 1}-${eLine || 'end'}` : 'full';
          readFiles.delete(p);
          readFiles.set(p, range);
        } else if (name === 'run_command') {
          const sum = unquoteArg(args.toolSummary) || unquoteArg(args.CommandLine).split(/\r?\n/)[0].slice(0, 72);
          if (sum) recentCommands.push(sum);
        } else if (name === 'search_web' && args.query) {
          const q = unquoteArg(args.query).replace(/\s+/g, ' ').trim().slice(0, 120);
          if (q) webSearches.add(q);
        } else if (name === 'ask_question' && args.questions) {
          try {
            const rawQ = unquoteArg(args.questions);
            const parsedQ = typeof rawQ === 'string' ? JSON.parse(rawQ) : rawQ;
            if (Array.isArray(parsedQ) && parsedQ.length > 0) {
              pendingAskQuestions = parsedQ.map((item) => item.question || '').filter(Boolean).join(' ; ');
            }
          } catch {}
        } else if (name === 'update_steps' && args.steps) {
          const rawSteps = unquoteArg(args.steps);
          try {
            const parsed = typeof rawSteps === 'string' ? JSON.parse(rawSteps) : rawSteps;
            if (Array.isArray(parsed) && parsed.length > 0) lastSteps = parsed;
          } catch {}
        } else if (name === 'update_focus' && args.focus) {
          const f = unquoteArg(args.focus);
          if (f) lastFocus = f;
        }
      }
    }
  }

  if (!handoffChain.includes(convId)) handoffChain.push(convId);

  const errorTailCutoff = Math.max(0, lines.length - 20);
  const tailErrors = recentErrors
    .filter((e) => e.lineIdx >= errorTailCutoff)
    .slice(-3)
    .map((e) => e.text);

  const rawEditedPaths = [...editedFiles.keys()];
  return {
    logPath,
    lastModel,
    lastTokens,
    userTurns,
    handoffChain,
    recentUserTurns: recentUserTurns.slice(-4),
    lastAssistantConclusion,
    lastAssistantLine,
    lastAssistantOrigChars,
    lastAssistantTruncated,
    lastFocus,
    lastSteps,
    rawEditedPaths,
    editedFiles: [...editedFiles.entries()].slice(-12).map(([p, op]) => `${p} (${op})`),
    readFiles: [...readFiles.entries()].slice(-10).map(([p, r]) => `${p} [${r}]`),
    recentCommands: recentCommands.slice(-8),
    recentErrors: tailErrors,
    runtimeModuleErrCount,
    webSearches: [...webSearches].slice(-5),
    confirmedDecisions: confirmedDecisions.slice(-4),
  };
}

async function main() {
  const args = process.argv.slice(2);
  const dryRun = args.includes('--dry-run');
  const printPrompt = args.includes('--print-prompt');
  const archiveOld = args.includes('--archive-old');
  const noteIdx = args.indexOf('--note');
  const extraNote = noteIdx >= 0 && args[noteIdx + 1] ? args[noteIdx + 1] : '';
  const briefIdx = args.indexOf('--brief-file');
  const briefPath = briefIdx >= 0 && args[briefIdx + 1] ? args[briefIdx + 1] : '';
  const convIdx = args.indexOf('--conv-id');
  const overrideConvId = convIdx >= 0 && args[convIdx + 1] ? args[convIdx + 1] : '';

  let semanticBrief = '';
  if (briefPath) {
    if (!existsSync(briefPath)) {
      throw new Error(`Brief file not found: ${briefPath}`);
    }
    semanticBrief = readFileSync(briefPath, 'utf-8').trim();
  }

  const addr = process.env.ANTIGRAVITY_LS_ADDRESS;
  const csrf = process.env.ANTIGRAVITY_CSRF_TOKEN;
  const convId = overrideConvId || process.env.ANTIGRAVITY_CONVERSATION_ID;
  const envProjectId = process.env.ANTIGRAVITY_PROJECT_ID || '';

  if (!addr || !csrf || !convId) {
    throw new Error('Missing ANTIGRAVITY_LS_ADDRESS, ANTIGRAVITY_CSRF_TOKEN, or ANTIGRAVITY_CONVERSATION_ID. Must be executed from Agent run_command.');
  }

  // GetConversation returns top-level { id, metadata, annotations, state }
  const currentConv = await callConversationApi(addr, csrf, 'GetConversation', { conversationId: convId });
  const meta = currentConv.metadata || {};
  const ann = currentConv.annotations || {};
  const oldTitle = ann.title || currentConv.state?.summary || convId.slice(0, 8);
  const rawProjectId = envProjectId || meta.projectId || '';
  const projectId = rawProjectId && rawProjectId !== 'outside-of-project' ? rawProjectId : '';

  const summary = parseTranscript(convId);
  const gitSnapshots = collectGitSnapshots(summary.rawEditedPaths);
  const projectDocs = collectProjectDocs(summary.rawEditedPaths);
  const { carriedInvariants, carriedDataScope } = extractCarriedInvariants(summary.handoffChain, semanticBrief);
  const chainConfirmedDecisions = collectChainConfirmedDecisions(summary.handoffChain, summary.confirmedDecisions, convId);
  const brainArtifacts = collectBrainArtifacts(convId, briefPath);

  const targetModel = summary.lastModel || 'flash';
  const cleanTitle = oldTitle.replace(/^(\[(接力|已接力)\]\s*)+/, '').trim();
  const newTitle = `[接力] ${cleanTitle}`;

  const promptLines = [
    `[Auto-Handoff Summary from conversation ${convId}]`,
    `- Source context size: ~${Math.round(summary.lastTokens / 1000)}K tokens (${summary.userTurns} user turns)`,
    `- Source model: ${targetModel}`,
    `- Full source transcript (for on-demand lookup via read_file if any detail is missing): ${summary.logPath}`,
  ];
  if (summary.handoffChain.length > 1) {
    promptLines.push(`- Handoff chain: ${summary.handoffChain.join(' -> ')}`);
  }
  if (summary.lastFocus) promptLines.push(`- Last active focus: ${summary.lastFocus}`);
  if (summary.lastSteps && summary.lastSteps.length > 0) {
    const stepsText = summary.lastSteps
      .map((s) => `[${s.status === 'done' ? 'x' : s.status === 'in_progress' ? '/' : ' '}] ${s.title}`)
      .join(' | ');
    promptLines.push(`- Task checklist: ${stepsText}`);
  }
  if (summary.recentUserTurns.length > 0) {
    promptLines.push(
      `- Recent user turns (last ${summary.recentUserTurns.length}):`,
      ...summary.recentUserTurns.map((t, i) => `  ${i + 1}. ${t}`)
    );
  }
  if (chainConfirmedDecisions.length > 0) {
    promptLines.push(
      `- Confirmed user decisions (${chainConfirmedDecisions.length}):`,
      ...chainConfirmedDecisions.map((d) => `  - ${d}`)
    );
  }
  if (summary.lastAssistantConclusion) {
    const lineTag = summary.lastAssistantLine ? ` (Source Transcript L${summary.lastAssistantLine})` : '';
    promptLines.push('', `## Last Substantive Assistant Reply${lineTag}`, summary.lastAssistantConclusion);
  }
  if (semanticBrief) {
    promptLines.push('', '## Semantic Handoff Brief (Decisions, Constraints & Next Steps)', semanticBrief);
  }
  if (carriedInvariants) {
    promptLines.push('', '## Persistent Invariants (Carried Forward Verbatim)', carriedInvariants);
  }
  if (carriedDataScope) {
    promptLines.push('', '## Inherited Data Scope & Hard Boundaries (Auto-Carried)', carriedDataScope);
  }
  if (projectDocs.length > 0) {
    promptLines.push('', '## Project Memory & Anchor Docs (Read Before Editing)', ...projectDocs.map((p) => `- ${p}`));
  }
  if (extraNote) promptLines.push('', `- Additional handoff note: ${extraNote}`);

  if (gitSnapshots.length > 0) {
    promptLines.push('', '## Git Repository State');
    for (const g of gitSnapshots) {
      promptLines.push(`- Repo: ${g.root} (branch: ${g.branch})`);
      if (g.recentCommits.length > 0) {
        promptLines.push(`  Recent commits: ${g.recentCommits.join(' | ')}`);
      }
      if (g.statusLines.length > 0) {
        promptLines.push(`  Working tree (${g.statusLines.length} changed):\n    ${g.statusLines.join('\n    ')}`);
      } else {
        promptLines.push('  Working tree: clean');
      }
    }
  }

  if (brainArtifacts.length > 0) {
    promptLines.push('', `- Source session artifacts & scratch files (${brainArtifacts.length}):\n  ${brainArtifacts.join('\n  ')}`);
  }
  if (summary.editedFiles.length > 0) {
    promptLines.push('', `- Modified files (${summary.editedFiles.length}):\n  ${summary.editedFiles.join('\n  ')}`);
  }
  if (summary.readFiles.length > 0) {
    promptLines.push(`- Inspected files (${summary.readFiles.length}):\n  ${summary.readFiles.join('\n  ')}`);
  }
  if (summary.recentCommands.length > 0) {
    promptLines.push(`- Recent commands: ${summary.recentCommands.join(' | ')}`);
  }
  if (summary.webSearches.length > 0) {
    promptLines.push(`- Recent web searches: ${summary.webSearches.join(' | ')}`);
  }
  if (summary.recentErrors.length > 0) {
    promptLines.push(`- Recent errors / blockers (${summary.recentErrors.length}):\n  ${summary.recentErrors.join('\n  ')}`);
  }

  promptLines.push(
    '',
    'IMPORTANT: Re-read any modified/inspected file via read_file before quoting exact line numbers or applying edits. When the user refers to previous suggestions/proposals ("上一轮建议", "all items", etc.), check EVERY item in "## Last Substantive Assistant Reply" (and read the cited transcript line if truncated) rather than relying only on the short brief.',
    'Acknowledge receipt of this handoff briefly and wait for the user to continue.'
  );

  const createBody = {
    title: newTitle,
    model: targetModel,
    tags: ['auto-handoff'],
    prompt: [{ text: promptLines.join('\n') }],
  };
  if (projectId) createBody.projectId = projectId;

  if (dryRun) {
    console.log(JSON.stringify({
      dryRun: true,
      convId,
      projectId: projectId || 'outside-of-project',
      targetModel,
      newTitle,
      archiveOld,
      handoffChain: summary.handoffChain,
      recentUserTurnsCount: summary.recentUserTurns.length,
      hasAssistantConclusion: Boolean(summary.lastAssistantConclusion),
      lastAssistantChars: summary.lastAssistantConclusion.length,
      lastAssistantOrigChars: summary.lastAssistantOrigChars,
      lastAssistantTruncated: summary.lastAssistantTruncated,
      lastAssistantLine: summary.lastAssistantLine,
      hasSemanticBrief: Boolean(semanticBrief),
      briefChars: semanticBrief.length,
      projectDocsCount: projectDocs.length,
      hasCarriedInvariants: Boolean(carriedInvariants),
      hasSteps: Boolean(summary.lastSteps?.length),
      hasFocus: Boolean(summary.lastFocus),
      gitReposCount: gitSnapshots.length,
      gitRepos: gitSnapshots.map((g) => ({ root: g.root, branch: g.branch, dirtyCount: g.statusLines.length })),
      brainArtifactsCount: brainArtifacts.length,
      webSearchesCount: summary.webSearches.length,
      confirmedDecisionsCount: chainConfirmedDecisions.length,
      hasCarriedDataScope: Boolean(carriedDataScope),
      recentErrorsCount: summary.recentErrors.length,
      runtimeModuleErrCount: summary.runtimeModuleErrCount,
      postHandoffCommandConfigured: Boolean(getPostHandoffCommand()),
      auditLogPath: AUDIT_LOG_PATH,
      sourceTranscriptPath: summary.logPath,
      promptChars: createBody.prompt[0].text.length,
    }, null, 2));
    if (printPrompt) {
      console.log('\n--- PROMPT PREVIEW ---\n' + createBody.prompt[0].text);
    }
    return;
  }

  const created = await callConversationApi(addr, csrf, 'CreateConversation', createBody);
  const newConvId = created.conversation?.id;
  if (!newConvId) {
    throw new Error(`CreateConversation did not return conversation.id: ${JSON.stringify(created)}`);
  }

  // Carry over top-level artifacts (and their .metadata.json) into the new conversation's brain dir
  const copiedArtifacts = copyBrainArtifacts(convId, newConvId);

  // Write a fresh user-facing handoff-summary.md artifact so the new session's right-side panel is never empty
  const handoffSummaryArtifact = writeHandoffSummaryArtifact(newConvId, {
    sourceConvId: convId,
    cleanTitle,
    hopCount: summary.handoffChain.length + 1,
    sourceTokens: summary.lastTokens,
    userTurns: summary.userTurns,
    model: targetModel,
    sourceTranscriptPath: summary.logPath,
    handoffChain: summary.handoffChain,
    semanticBrief,
    lastAssistantConclusion: summary.lastAssistantConclusion,
    lastAssistantLine: summary.lastAssistantLine,
    carriedInvariants,
    carriedDataScope,
    projectDocs,
    editedFiles: summary.editedFiles,
  });

  // UpdateConversation returns top-level Conversation object (only after newConvId is confirmed)
  const oldAnnotations = {
    title: oldTitle.startsWith('[已接力]') ? oldTitle : `[已接力] ${cleanTitle}`,
    tags: ['handoff-done'],
  };
  if (archiveOld) oldAnnotations.archived = true;

  const updatedOld = await callConversationApi(addr, csrf, 'UpdateConversation', {
    conversationId: convId,
    annotations: oldAnnotations,
  });

  // Record completion marker so context-guard will not trigger duplicate handoffs for this conversation
  try {
    const scratchDir = join(APP_DATA, 'brain', convId, 'scratch');
    mkdirSync(scratchDir, { recursive: true });
    writeFileSync(
      join(scratchDir, '.handoff-done.json'),
      JSON.stringify({
        sourceConvId: convId,
        newConvId,
        archived: Boolean(archiveOld),
        completedAt: new Date().toISOString(),
      }, null, 2),
      'utf-8'
    );
  } catch {}

  const handoffMsg = archiveOld
    ? `已无侵入接力至新会话 ${newConvId.slice(0, 8)}，并已自动归档旧会话`
    : `已无侵入接力至新会话 ${newConvId.slice(0, 8)}`;
  const historyRecorded = recordAutoHandoffHistory({
    convId,
    convTitle: cleanTitle,
    contextTotal: summary.lastTokens,
    newConvId,
    archiveOld,
    ok: true,
    reason: 'AUTO_HANDOFF',
    message: handoffMsg,
  });

  const auditResult = runPostHandoffAudit({
    ts: new Date().toISOString(),
    sourceConvId: convId,
    newConvId,
    title: cleanTitle,
    model: targetModel,
    projectId: projectId || 'outside-of-project',
    hopCount: summary.handoffChain.length + 1,
    sourceTokens: summary.lastTokens,
    userTurns: summary.userTurns,
    archivedOld: Boolean(archiveOld),
    briefChars: semanticBrief.length,
    promptChars: createBody.prompt[0].text.length,
    hasPersistentInvariants: /^##\s+Persistent Invariants\b/mi.test(semanticBrief) || Boolean(carriedInvariants),
    hasCarriedInvariants: Boolean(carriedInvariants),
    hasInheritedScope: Boolean(carriedDataScope),
    confirmedDecisionsCount: summary.confirmedDecisions.length,
    projectDocsCount: projectDocs.length,
    copiedArtifactsCount: copiedArtifacts.length,
    handoffSummaryArtifact,
    recentErrorsCount: summary.recentErrors.length,
    runtimeModuleErrCount: summary.runtimeModuleErrCount,
  });

  console.log(JSON.stringify({
    ok: true,
    sourceConvId: convId,
    newConvId,
    model: targetModel,
    projectId: projectId || 'outside-of-project',
    archivedOld: Boolean(archiveOld),
    copiedArtifactsCount: copiedArtifacts.length,
    handoffSummaryArtifact,
    briefChars: semanticBrief.length,
    promptChars: createBody.prompt[0].text.length,
    projectDocsCount: projectDocs.length,
    hasCarriedInvariants: Boolean(carriedInvariants),
    runtimeModuleErrCount: summary.runtimeModuleErrCount,
    historyRecorded,
    postHandoffAudit: auditResult,
    oldAnnotations: updatedOld.annotations || {},
  }, null, 2));
}

main().catch((err) => {
  console.error(JSON.stringify({ ok: false, error: err.message }));
  process.exit(1);
});
