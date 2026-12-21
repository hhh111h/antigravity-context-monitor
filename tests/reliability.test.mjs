import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { readJsonSafe, writeJsonAtomic } from '../lib/atomic-json.mjs';
import {
  getActiveCandidateWatermarks,
  runPowerShellCompact,
  selectActiveWatermark,
} from '../sidecars/context-monitor/server.mjs';

const PLUGIN_ROOT = resolve(fileURLToPath(new URL('..', import.meta.url)));

test('writeJsonAtomic + readJsonSafe survive rapid writes and reads without partial JSON', () => {
  const dir = mkdtempSync(join(tmpdir(), 'cm-atomic-'));
  try {
    const target = join(dir, 'auto-compact.json');
    for (let i = 0; i < 50; i++) {
      const w = writeJsonAtomic(target, { seq: i, mode: 'ui_send', history: [{ i }] });
      assert.equal(w.ok, true);
      const r1 = readJsonSafe(target);
      const r2 = readJsonSafe(target);
      assert.equal(r1.ok, true);
      assert.equal(r1.exists, true);
      assert.equal(r1.data.seq, i);
      assert.equal(r2.ok, true);
      assert.equal(r2.data.mode, 'ui_send');
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('readJsonSafe distinguishes unreadable existing file from missing file', () => {
  const dir = mkdtempSync(join(tmpdir(), 'cm-corrupt-'));
  try {
    const missing = join(dir, 'missing.json');
    const missRes = readJsonSafe(missing, { retries: 1, retryDelayMs: 5 });
    assert.equal(missRes.ok, true);
    assert.equal(missRes.exists, false);

    const broken = join(dir, 'auto-compact.json');
    writeFileSync(broken, '{ "mode": "ui_send", ', 'utf-8');
    const brokenRes = readJsonSafe(broken, { retries: 1, retryDelayMs: 5 });
    assert.equal(brokenRes.ok, false);
    assert.equal(brokenRes.exists, true);

    const empty = join(dir, 'empty.json');
    writeFileSync(empty, '', 'utf-8');
    const emptyRes = readJsonSafe(empty, { retries: 1, retryDelayMs: 5 });
    assert.equal(emptyRes.ok, false);
    assert.equal(emptyRes.exists, true);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('context-guard.mjs never triggers Auto-Handoff under ui_send or corrupted config', () => {
  const root = mkdtempSync(join(tmpdir(), 'cm-guard-'));
  try {
    const appData = join(root, 'antigravity');
    const pluginData = join(root, 'plugin_data');
    const convId = '11111111-2222-3333-4444-555555555555';
    const logsDir = join(appData, 'brain', convId, '.system_generated', 'logs');
    mkdirSync(logsDir, { recursive: true });
    mkdirSync(pluginData, { recursive: true });

    const transcriptPath = join(logsDir, 'transcript.jsonl');
    writeFileSync(
      transcriptPath,
      JSON.stringify({
        type: 'PLANNER_RESPONSE',
        step_index: 12,
        input_tokens: 185000,
        cache_read_tokens: 50000,
      }) + '\n',
      'utf-8'
    );

    const cfgPath = join(pluginData, 'auto-compact.json');
    writeJsonAtomic(cfgPath, {
      enabled: true,
      mode: 'ui_send',
      thresholdMode: 'manual_fixed',
      thresholdK: 150,
      effectiveThresholdK: 150,
      subagentOffload: true,
      postCompactLedger: false,
    });

    const payload = JSON.stringify({
      hookEventName: 'PreInvocation',
      conversationId: convId,
      transcriptPath,
      lastUserInput: 'continue',
    });

    const outUiSend = execFileSync('node', [join(PLUGIN_ROOT, 'hooks', 'context-guard.mjs')], {
      input: payload,
      encoding: 'utf-8',
      env: { ...process.env, ANTIGRAVITY_APP_DATA_DIR: appData, PLUGIN_DATA: pluginData },
    });
    assert.equal(outUiSend.includes('Auto-Handoff'), false);
    assert.equal(outUiSend.includes('handoff.mjs'), false);
    assert.equal(outUiSend.includes('Threshold Reached'), true);

    // Now corrupt auto-compact.json (e.g. 0-byte or partial write) and verify fail-safe no-op
    writeFileSync(cfgPath, '', 'utf-8');
    const outCorrupt = execFileSync('node', [join(PLUGIN_ROOT, 'hooks', 'context-guard.mjs')], {
      input: payload,
      encoding: 'utf-8',
      env: { ...process.env, ANTIGRAVITY_APP_DATA_DIR: appData, PLUGIN_DATA: pluginData },
    });
    assert.equal(outCorrupt.trim(), '{}');
    assert.equal(readFileSync(cfgPath, 'utf-8'), '');
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('runPowerShellCompact uses -EncodedCommand and includes UIA draft protection', async () => {
  let capturedCmd = '';
  let capturedArgs = [];
  const res = await runPowerShellCompact('ui_send', null, {
    platform: 'win32',
    requireForeground: true,
    draftProtect: true,
    minInputIdleMs: 12000,
    _execFile: (cmd, args, opts, cb) => {
      capturedCmd = cmd;
      capturedArgs = args;
      cb(null, JSON.stringify({ ok: false, deferred: true, reason: 'DEFERRED_DRAFT_PRESENT', message: 'draft kept' }), '');
    },
  });

  assert.equal(capturedCmd, 'powershell.exe');
  const encIdx = capturedArgs.indexOf('-EncodedCommand');
  assert.notEqual(encIdx, -1);
  const decoded = Buffer.from(capturedArgs[encIdx + 1], 'base64').toString('utf16le');
  assert.equal(decoded.includes('Get-UiaText'), true);
  assert.equal(decoded.includes('Find-AgyChatInput'), true);
  assert.equal(decoded.includes('ControlType]::ComboBox'), true);
  assert.equal(decoded.includes('消息输入框'), true);
  assert.equal(decoded.includes('地址栏'), true);
  assert.equal(decoded.includes('ControlType]::Document'), false);
  assert.equal(decoded.includes('DEFERRED_DRAFT_PRESENT'), true);
  assert.equal(decoded.includes('DEFERRED_NO_CHAT_INPUT'), true);
  assert.equal(decoded.includes('12000'), true);
  assert.equal(res.deferred, true);
  assert.equal(res.reason, 'DEFERRED_DRAFT_PRESENT');
});

test('getActiveCandidateWatermarks and selectActiveWatermark scan >8 conversations cleanly', () => {
  const now = Date.now();
  const convs = [];
  for (let i = 0; i < 12; i++) {
    convs.push({
      id: `00000000-0000-0000-0000-0000000000${String(i).padStart(2, '0')}`,
      title: `Session ${i}`,
      mtimeMs: now - i * 10000,
      events: [
        {
          type: 'PLANNER_RESPONSE',
          ts: now - i * 10000 - 30000,
          contextTotal: i === 10 ? 195000 : 80000,
          hitRate: 90,
          model: 'gemini-4',
        },
      ],
    });
  }
  const list = getActiveCandidateWatermarks(convs, {}, new Map(), now, 60 * 60 * 1000);
  assert.equal(list.length, 12);
  const picked = selectActiveWatermark(convs, {}, new Map(), now, 60 * 60 * 1000, {
    preferIdleOverThresholdTokens: 150000,
  });
  assert.equal(picked?.convTitle, 'Session 10');
});

test('single-window title check blocks wrong conversation and matches exact conversation', async () => {
  let capturedArgs = [];
  await runPowerShellCompact('ui_send', null, {
    platform: 'win32',
    requireForeground: true,
    targetTitle: 'Demo Chat',
    targetTokens: ['demo chat'],
    otherTokens: ['other chat', 'other'],
    _execFile: (cmd, args, opts, cb) => {
      capturedArgs = args;
      cb(null, JSON.stringify({ ok: true }), '');
    },
  });
  const encIdx = capturedArgs.indexOf('-EncodedCommand');
  assert.notEqual(encIdx, -1);
  const decoded = Buffer.from(capturedArgs[encIdx + 1], 'base64').toString('utf16le');
  assert.equal(decoded.includes('if ($procs.Count -gt 1)'), false);
  assert.equal(decoded.includes('DEFERRED_WRONG_CONVERSATION'), true);
  assert.equal(decoded.includes('$winConvPart'), true);
  assert.equal(decoded.includes("'demo chat'"), true);

  // Extract the exact title-matching snippet and run a dry evaluation in PowerShell
  const start = decoded.indexOf('$fgTitle = [string]$proc.MainWindowTitle');
  const end = decoded.indexOf('$inputIdleMs = [Win32]::GetInputIdleMs()');
  assert.notEqual(start, -1);
  assert.notEqual(end, -1);
  const snippet = decoded.slice(start, end);

  const runMatch = (fgTitle) => {
    const ps = [
      '[Console]::OutputEncoding = [System.Text.Encoding]::UTF8',
      `$proc = [PSCustomObject]@{ MainWindowTitle = '${fgTitle.replace(/'/g, "''")}' }`,
      '$procs = @($proc)',
      snippet,
      '@{ ok = $true; reason = "MATCHED" } | ConvertTo-Json -Compress',
    ].join('\r\n');
    const b64 = Buffer.from(ps, 'utf16le').toString('base64');
    const out = execFileSync('powershell.exe', ['-NoProfile', '-EncodedCommand', b64], { encoding: 'utf8' });
    return JSON.parse(out.trim().split(/\r?\n/).pop());
  };

  const mismatch = runMatch('Other Chat - 1 - Antigravity');
  assert.equal(mismatch.deferred, true);
  assert.equal(mismatch.reason, 'DEFERRED_WRONG_CONVERSATION');

  const exact = runMatch('Demo Chat - 1 - Antigravity');
  assert.equal(exact.ok, true);
  assert.equal(exact.reason, 'MATCHED');
});

test('repository contains no hardcoded personal paths or secrets', () => {
  const skippedDirs = new Set(['.git', 'node_modules']);
  const skippedFiles = new Set(['package-lock.json']);
  const textExts = new Set(['.mjs', '.js', '.json', '.md', '.html', '.txt']);
  const patterns = [
    /[A-Za-z]:\\Users\\(?!<user>|user|your|example|alice|bob|test)[^\\<%\s"'`]+\\/i,
    /[D-Z]:\\[^\\<%\s"'`]+\\nodejs\\node\.exe/i,
    /\b(?:gho_|ghp_|ghu_|github_pat_)[A-Za-z0-9_]+\b/,
    /BEGIN (?:RSA |EC |OPENSSH )?PRIVATE KEY/,
  ];
  const violations = [];

  function walk(dir) {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      if (skippedDirs.has(entry.name)) continue;
      const fullPath = join(dir, entry.name);
      if (entry.isDirectory()) {
        walk(fullPath);
      } else {
        if (skippedFiles.has(entry.name)) continue;
        const dot = entry.name.lastIndexOf('.');
        const ext = dot >= 0 ? entry.name.slice(dot).toLowerCase() : '';
        if (!textExts.has(ext)) continue;
        const content = readFileSync(fullPath, 'utf8');
        for (const pattern of patterns) {
          if (pattern.test(content)) {
            violations.push(`${fullPath.slice(PLUGIN_ROOT.length + 1)} matched ${pattern}`);
          }
        }
      }
    }
  }

  walk(PLUGIN_ROOT);
  assert.deepEqual(violations, []);
});
