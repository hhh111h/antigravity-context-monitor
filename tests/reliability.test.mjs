import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { appendFileSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { readJsonSafe, writeJsonAtomic } from '../lib/atomic-json.mjs';
import {
  extractTitleTokens,
  getActiveCandidateWatermarks,
  isSidecarPollerAlive,
  loadConvSummariesFromDb,
  matchForegroundTitleToCandidates,
  runMacOsCompact,
  runPowerShellCompact,
  selectActiveWatermark,
  waitForCompactionOutcome,
  writeSidecarHeartbeat,
} from '../sidecars/context-monitor/server.mjs';

const PLUGIN_ROOT = resolve(fileURLToPath(new URL('..', import.meta.url)));

function extractPsScript(args) {
  const encIdx = args.indexOf('-EncodedCommand');
  if (encIdx !== -1) {
    return Buffer.from(args[encIdx + 1], 'base64').toString('utf16le');
  }
  const fileIdx = args.indexOf('-File');
  if (fileIdx !== -1) {
    return readFileSync(args[fileIdx + 1], 'utf8').replace(/^\uFEFF/, '');
  }
  throw new Error(`Expected -EncodedCommand or -File in PowerShell args: ${JSON.stringify(args)}`);
}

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

test('runPowerShellCompact uses -EncodedCommand or UTF-8 BOM -File and includes UIA draft protection', async () => {
  let capturedCmd = '';
  let capturedArgs = [];
  let decoded = '';
  const res = await runPowerShellCompact('ui_send', null, {
    platform: 'win32',
    requireForeground: true,
    draftProtect: true,
    minInputIdleMs: 12000,
    _execFile: (cmd, args, opts, cb) => {
      capturedCmd = cmd;
      capturedArgs = args;
      decoded = extractPsScript(args);
      cb(null, JSON.stringify({ ok: false, deferred: true, reason: 'DEFERRED_DRAFT_PRESENT', message: 'draft kept' }), '');
    },
  });

  assert.equal(capturedCmd, 'powershell.exe');
  assert.equal(capturedArgs.includes('-EncodedCommand') || capturedArgs.includes('-File'), true);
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
  let decoded = '';
  await runPowerShellCompact('ui_send', null, {
    platform: 'win32',
    requireForeground: true,
    targetTitle: 'Demo Chat',
    targetTokens: ['demo chat'],
    otherTokens: ['other chat', 'other'],
    _execFile: (cmd, args, opts, cb) => {
      decoded = extractPsScript(args);
      cb(null, JSON.stringify({ ok: true }), '');
    },
  });
  assert.equal(decoded.includes('if ($procs.Count -gt 1)'), false);
  assert.equal(decoded.includes('DEFERRED_WRONG_CONVERSATION'), true);
  assert.equal(decoded.includes('$strippedConvPart'), true);
  assert.equal(decoded.includes('ConvertFrom-Json'), true);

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
      '@{ ok = $true; reason = "MATCHED"; matchedConvId = $matchedConvId } | ConvertTo-Json -Compress',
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

test('loadConvSummariesFromDb resolves titles, subagents, idle flags, and workspace names', () => {
  const dir = mkdtempSync(join(tmpdir(), 'cm-db-'));
  try {
    const dbPath = join(dir, 'conversation_summaries.db');
    const db = new DatabaseSync(dbPath);
    db.exec(`
      CREATE TABLE conversation_summaries (
        conversation_id TEXT PRIMARY KEY,
        title TEXT,
        parent_conversation_id TEXT,
        not_fully_idle INTEGER,
        killed INTEGER,
        workspace_uris TEXT
      );
    `);
    const ins = db.prepare(
      'INSERT INTO conversation_summaries (conversation_id, title, parent_conversation_id, not_fully_idle, killed, workspace_uris) VALUES (?, ?, ?, ?, ?, ?)'
    );
    ins.run('conv-1', 'Renamed Demo Session', '', 0, 0, JSON.stringify(['file:///e%3A/projects/alpha']));
    ins.run('conv-2', '[Auto-Handoff Summary]', '', 1, 0, JSON.stringify(['file:///e%3A/projects/beta/']));
    ins.run('sub-1', 'Subagent Worker', 'conv-1', 0, 0, '[]');
    db.close();

    const map = loadConvSummariesFromDb(dbPath, { force: true });
    assert.equal(map.size, 3);
    assert.equal(map.get('conv-1')?.title, 'Renamed Demo Session');
    assert.equal(map.get('conv-1')?.isSubagent, false);
    assert.equal(map.get('conv-1')?.notFullyIdle, false);
    assert.deepEqual(map.get('conv-1')?.workspaceNames, ['alpha']);
    assert.equal(map.get('conv-2')?.notFullyIdle, true);
    assert.deepEqual(map.get('conv-2')?.workspaceNames, ['beta']);
    assert.equal(map.get('sub-1')?.isSubagent, true);
    assert.equal(map.get('sub-1')?.parentConversationId, 'conv-1');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('multi-candidate foreground matching handles non-numeric workspaces, ellipsis truncation, and handoff prefixes', async () => {
  const candidates = [
    { convId: 'c1', title: 'First Session', tokens: extractTitleTokens('First Session') },
    { convId: 'c2', title: 'Chapter Two Modeling', tokens: extractTitleTokens('Chapter Two Modeling') },
    { convId: 'c3', title: 'Third Session', tokens: extractTitleTokens('Third Session') },
    { convId: 'c4', title: 'Fourth Session', tokens: extractTitleTokens('Fourth Session') },
    { convId: 'c5', title: '[接力] 晨报生成任务', tokens: extractTitleTokens('[接力] 晨报生成任务') },
    { convId: 'c6', title: 'Sixth Session', tokens: extractTitleTokens('Sixth Session') },
  ];
  const otherCandidates = [
    { convId: 'o1', title: 'Active Small Chat', tokens: extractTitleTokens('Active Small Chat') },
    { convId: 'o2', title: '[接力] 另一个完全不同的任务', tokens: extractTitleTokens('[接力] 另一个完全不同的任务') },
  ];

  assert.equal(matchForegroundTitleToCandidates('Chapter Two Modeling - study-ws - Antigravity', candidates, otherCandidates).matched?.convId, 'c2');
  assert.equal(matchForegroundTitleToCandidates('Chapter Two Model... - study-ws - Antigravity', candidates, otherCandidates).matched?.convId, 'c2');
  assert.equal(matchForegroundTitleToCandidates('Sixth Session - work - Antigravity', candidates, otherCandidates).matched?.convId, 'c6');
  assert.equal(matchForegroundTitleToCandidates('Active Small Chat - work - Antigravity', candidates, otherCandidates).reason, 'DEFERRED_WRONG_CONVERSATION');
  assert.equal(matchForegroundTitleToCandidates('[接力] 另一个完全不同的任务 - work - Antigravity', candidates, otherCandidates).reason, 'DEFERRED_WRONG_CONVERSATION');
  assert.equal(extractTitleTokens('[接力] 晨报生成任务').includes('接力'), false);

  let decoded = '';
  await runPowerShellCompact('ui_send', null, {
    platform: 'win32',
    requireForeground: true,
    candidates,
    otherCandidates,
    _execFile: (cmd, args, opts, cb) => {
      decoded = extractPsScript(args);
      cb(null, JSON.stringify({ ok: true, matchedConvId: 'c6' }), '');
    },
  });
  const start = decoded.indexOf('$fgTitle = [string]$proc.MainWindowTitle');
  const end = decoded.indexOf('$inputIdleMs = [Win32]::GetInputIdleMs()');
  const snippet = decoded.slice(start, end);

  const runPs = (fgTitle) => {
    const ps = [
      '[Console]::OutputEncoding = [System.Text.Encoding]::UTF8',
      `$proc = [PSCustomObject]@{ MainWindowTitle = '${fgTitle.replace(/'/g, "''")}' }`,
      '$procs = @($proc)',
      snippet,
      '@{ ok = $true; reason = "MATCHED"; matchedConvId = $matchedConvId } | ConvertTo-Json -Compress',
    ].join('\r\n');
    const b64 = Buffer.from(ps, 'utf16le').toString('base64');
    const out = execFileSync('powershell.exe', ['-NoProfile', '-EncodedCommand', b64], { encoding: 'utf8' });
    return JSON.parse(out.trim().split(/\r?\n/).pop());
  };

  assert.equal(runPs('Chapter Two Model... - study-ws - Antigravity').matchedConvId, 'c2');
  assert.equal(runPs('Sixth Session - work - Antigravity').matchedConvId, 'c6');
  assert.equal(runPs('Active Small Chat - work - Antigravity').reason, 'DEFERRED_WRONG_CONVERSATION');
  assert.equal(runPs('[接力] 另一个完全不同的任务 - work - Antigravity').reason, 'DEFERRED_WRONG_CONVERSATION');
});

test('UIA draft check locates chat input first and test mode guards dashboard tab', async () => {
  let fgDecoded = '';
  await runPowerShellCompact('ui_send', null, {
    platform: 'win32',
    requireForeground: true,
    draftProtect: true,
    candidates: [{ convId: 'c1', title: 'Demo Chat', tokens: ['demo'] }],
    _execFile: (cmd, args, opts, cb) => {
      fgDecoded = extractPsScript(args);
      cb(null, JSON.stringify({ ok: true }), '');
    },
  });
  const findIdx = fgDecoded.indexOf('$chatEl = Find-AgyChatInput $rootEl');
  const focusedDraftIdx = fgDecoded.indexOf('$fTxt = Get-UiaText $focusedEl');
  assert.notEqual(findIdx, -1);
  assert.notEqual(focusedDraftIdx, -1);
  assert.equal(findIdx < focusedDraftIdx, true);

  let testDecoded = '';
  await runPowerShellCompact('ui_send', null, {
    platform: 'win32',
    requireForeground: false,
    _execFile: (cmd, args, opts, cb) => {
      testDecoded = extractPsScript(args);
      cb(null, JSON.stringify({ ok: true }), '');
    },
  });
  assert.equal(testDecoded.includes('NO_CHAT_INPUT_ON_DASHBOARD'), true);
  assert.equal(testDecoded.includes('$fgNonDash'), true);
});

test('sidecar heartbeat detects alive vs stale/dead/self poller', () => {
  const dir = mkdtempSync(join(tmpdir(), 'cm-hb-'));
  try {
    const hbPath = join(dir, 'sidecar-heartbeat.json');
    assert.equal(isSidecarPollerAlive(15000, hbPath), false);

    // Self PID should return false (never yield to self)
    writeSidecarHeartbeat(hbPath, process.pid);
    assert.equal(isSidecarPollerAlive(15000, hbPath), false);

    // Dead PID should return false
    writeJsonAtomic(hbPath, { pid: 99999999, ts: Date.now() });
    assert.equal(isSidecarPollerAlive(15000, hbPath), false);

    // Stale timestamp with live parent PID should return false
    writeJsonAtomic(hbPath, { pid: process.ppid, ts: Date.now() - 60000 });
    assert.equal(isSidecarPollerAlive(15000, hbPath), false);

    // Fresh timestamp with live parent PID should return true
    if (process.ppid > 0 && process.ppid !== process.pid) {
      writeJsonAtomic(hbPath, { pid: process.ppid, ts: Date.now() });
      assert.equal(isSidecarPollerAlive(15000, hbPath), true);
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('v1.9.4 PowerShell script uses SendInput Unicode slash-menu flow and never blind Ctrl+V', async () => {
  let decoded = '';
  await runPowerShellCompact('ui_send', null, {
    platform: 'win32',
    requireForeground: true,
    draftProtect: true,
    candidates: [{ convId: 'c1', title: 'Demo Chat', tokens: ['demo'] }],
    _execFile: (cmd, args, opts, cb) => {
      decoded = extractPsScript(args);
      cb(null, JSON.stringify({ ok: true }), '');
    },
  });

  // Must use SendInput Unicode + UIA slash-menu & busy checks
  assert.equal(decoded.includes('SendInput'), true);
  assert.equal(decoded.includes('KEYEVENTF_UNICODE'), true);
  assert.equal(decoded.includes('0x0004'), true);
  assert.equal(decoded.includes('SendUnicodeChar'), true);
  assert.equal(decoded.includes('Test-AgyComposerBusy'), true);
  assert.equal(decoded.includes('agy-stop-button'), true);
  assert.equal(decoded.includes('Test-AgyComboExpanded'), true);
  assert.equal(decoded.includes('ExpandCollapsePattern'), true);
  assert.equal(decoded.includes('Find-AgyCompactMenuItem'), true);
  assert.equal(decoded.includes('DEFERRED_AGENT_RUNNING_UI'), true);
  assert.equal(decoded.includes('DEFERRED_SLASH_MENU_NOT_OPEN'), true);
  // Must NOT blind-paste /compact via Ctrl+V
  assert.equal(decoded.includes('SendKeys]::SendWait("^v")'), false);
  // Must NOT contain undefined variable scope bug in Find-AgyCompactMenuItem callback
  const menuFnStart = decoded.indexOf('function Find-AgyCompactMenuItem');
  const menuFnEnd = decoded.indexOf('function Type-AgyUnicode');
  assert.notEqual(menuFnStart, -1);
  assert.notEqual(menuFnEnd, -1);
  const menuFnBody = decoded.slice(menuFnStart, menuFnEnd);
  assert.equal(menuFnBody.includes('$sc -gt $bestScore'), false);
  assert.equal(menuFnBody.includes('$sc -gt $script:compactMenuBestScore'), true);
  assert.equal(menuFnBody.includes('ControlType]::Option'), false);

  // Compile Win32 C# struct in real PowerShell 5.1 & verify x64/x86 INPUT size
  const addTypeStart = decoded.indexOf('Add-Type @"');
  const addTypeEnd = decoded.indexOf('"@', addTypeStart + 10);
  assert.notEqual(addTypeStart, -1);
  assert.notEqual(addTypeEnd, -1);
  const addTypeBlock = decoded.slice(addTypeStart, addTypeEnd + 2);

  // Also load UIA helpers in the same PowerShell session to verify zero syntax errors
  const uiaStart = decoded.indexOf('Add-Type -AssemblyName UIAutomationClient');
  const invokeStart = decoded.indexOf('function Invoke-AgySlashCompact', uiaStart);
  const invokeReturnIdx = decoded.indexOf('selectedViaUia = $selectedViaUia }', invokeStart);
  const invokeEnd = decoded.indexOf('\r\n}', invokeReturnIdx);
  assert.notEqual(uiaStart, -1);
  assert.notEqual(invokeStart, -1);
  assert.notEqual(invokeEnd, -1);
  const helpersSnippet = decoded.slice(uiaStart, invokeStart);
  const invokeSnippet = decoded.slice(invokeStart, invokeEnd + 3);

  const checkPs = [
    '[Console]::OutputEncoding = [System.Text.Encoding]::UTF8',
    'Add-Type -AssemblyName System.Windows.Forms',
    addTypeBlock,
    helpersSnippet,
    invokeSnippet,
    '$sz = [System.Runtime.InteropServices.Marshal]::SizeOf([type]"Win32+INPUT")',
    '$is64 = [System.Environment]::Is64BitProcess',
    '$nullBusy = Test-AgyComposerBusy $null',
    '$nullExp = Test-AgyComboExpanded $null',
    '$nullItem = Find-AgyCompactMenuItem $null',
    '@{ size = $sz; is64 = $is64; nullBusy = $nullBusy; nullExp = $nullExp; nullItem = ($null -eq $nullItem) } | ConvertTo-Json -Compress',
  ].join('\r\n');
  const psDir = mkdtempSync(join(tmpdir(), 'cm-ps-'));
  let out = '';
  try {
    const psPath = join(psDir, 'check.ps1');
    writeFileSync(psPath, `\uFEFF${checkPs}`, 'utf8');
    out = execFileSync(
      'powershell.exe',
      ['-NoProfile', '-STA', '-ExecutionPolicy', 'Bypass', '-File', psPath],
      { encoding: 'utf8' }
    );
  } finally {
    rmSync(psDir, { recursive: true, force: true });
  }
  const res = JSON.parse(out.trim().split(/\r?\n/).pop());
  assert.equal(res.size, res.is64 ? 40 : 28);
  assert.equal(res.nullBusy, false);
  assert.equal(res.nullExp, false);
  assert.equal(res.nullItem, true);
});

test('waitForCompactionOutcome distinguishes CHECKPOINT, plain-text PLANNER_RESPONSE, and NO_CHANGE', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'cm-outcome-'));
  try {
    // 1. CHECKPOINT appended
    const p1 = join(dir, 'cp.jsonl');
    writeFileSync(p1, JSON.stringify({ type: 'PLANNER_RESPONSE', step_index: 1 }) + '\n', 'utf8');
    const st1 = statSync(p1);
    setTimeout(() => {
      appendFileSync(p1, JSON.stringify({ type: 'USER_INPUT', content: '/compact' }) + '\n' + JSON.stringify({ type: 'CHECKPOINT', step_index: 2 }) + '\n', 'utf8');
    }, 80);
    const out1 = await waitForCompactionOutcome(p1, st1.size, st1.mtimeMs, 2000);
    assert.deepEqual(out1, { status: 'CHECKPOINT', verified: true });

    // 2. Plain-text /compact answered by PLANNER_RESPONSE without CHECKPOINT
    const p2 = join(dir, 'plain.jsonl');
    writeFileSync(p2, JSON.stringify({ type: 'USER_INPUT', content: 'hi' }) + '\n', 'utf8');
    const st2 = statSync(p2);
    setTimeout(() => {
      appendFileSync(p2, JSON.stringify({ type: 'USER_INPUT', content: '/compact' }) + '\n' + JSON.stringify({ type: 'PLANNER_RESPONSE', step_index: 3 }) + '\n', 'utf8');
    }, 80);
    const out2 = await waitForCompactionOutcome(p2, st2.size, st2.mtimeMs, 2500);
    assert.deepEqual(out2, { status: 'PLAIN_TEXT_MISTAKEN', verified: false });

    // 3. No change
    const p3 = join(dir, 'idle.jsonl');
    writeFileSync(p3, JSON.stringify({ type: 'USER_INPUT', content: 'hi' }) + '\n', 'utf8');
    const st3 = statSync(p3);
    const out3 = await waitForCompactionOutcome(p3, st3.size, st3.mtimeMs, 450);
    assert.deepEqual(out3, { status: 'NO_CHANGE', verified: false });
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('runMacOsCompact types / and compact instead of Cmd+V paste', async () => {
  const osaScripts = [];
  const res = await runMacOsCompact('ui_send', null, {
    requireForeground: false,
    _execFileAsync: async (cmd, args) => {
      if (cmd === 'pbpaste') return { ok: true, code: 0, stdout: 'old', stderr: '' };
      if (cmd === 'osascript') {
        osaScripts.push(args.join(' '));
        return { ok: true, code: 0, stdout: '', stderr: '' };
      }
      return { ok: true, code: 0, stdout: '', stderr: '' };
    },
    _execFileWithInput: async () => ({ ok: true, code: 0, stdout: '', stderr: '' }),
  });
  assert.equal(res.ok, true);
  assert.equal(osaScripts.length, 1);
  assert.equal(osaScripts[0].includes('keystroke "/"'), true);
  assert.equal(osaScripts[0].includes('keystroke "compact"'), true);
  assert.equal(osaScripts[0].includes('keystroke "v" using command down'), false);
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
