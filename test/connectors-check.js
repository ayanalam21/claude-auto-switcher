'use strict';
// Offline end-to-end check for connectors (remote MCP via the cas-tool bridge)
// and slash-command plugins. Run: node test/connectors-check.js
//
// Fake pieces:
//   - MCP server (Streamable HTTP JSON) that lists `add` / `echo` and calls back.
//   - Mock Claude page (SWITCHER_CLAUDE_URL) that asks for `Fake_MCP__add` with a
//     cas-tool block on prompts carrying the bridge, then answers from the tool
//     result it is handed back.
//   - The real app (src/main.js) with a temp data dir and one ready account.

const fs = require('fs');
const os = require('os');
const path = require('path');
const http = require('http');
const net = require('net');
const { spawn } = require('child_process');

// Requiring connectors/store in this process must never touch the real data dir.
const UNIT_DATA = path.join(os.tmpdir(), 'switcher-conn-unit-' + Date.now());
process.env.SWITCHER_DATA_DIR = UNIT_DATA;
const ROOT = path.join(__dirname, '..');
const cdp = require('../src/cdp');
const connectors = require('../src/connectors');
const store = require('../src/store');

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
let failures = 0;
function check(name, cond, extra) {
  if (cond) console.log('ok  - ' + name);
  else {
    failures++;
    console.log('FAIL- ' + name + (extra !== undefined ? ' :: ' + JSON.stringify(extra).slice(0, 700) : ''));
  }
}

function freePort() {
  return new Promise((resolve, reject) => {
    const s = net.createServer();
    s.once('error', reject);
    s.listen(0, '127.0.0.1', () => { const p = s.address().port; s.close(() => resolve(p)); });
  });
}

async function waitFor(fn, ms, what) {
  const deadline = Date.now() + ms;
  let last = null;
  while (Date.now() < deadline) {
    try { last = await fn(); } catch { /* retry */ }
    if (last) return last;
    await sleep(180);
  }
  throw new Error('timed out waiting for ' + what);
}

// ---- fake MCP server (Streamable HTTP, JSON replies) ----
const MCP_TOOLS = [
  { name: 'add', description: 'Add two numbers together', inputSchema: { type: 'object', properties: { a: { type: 'number' }, b: { type: 'number' } }, required: ['a', 'b'] } },
  { name: 'echo', description: 'Echo text back', inputSchema: { type: 'object', properties: { text: { type: 'string' } } } },
];
function startMcp() {
  const state = { calls: [], auth: [], token: 'secret-token-xyz' };
  const server = http.createServer((req, res) => {
    const u = new URL(req.url, 'http://127.0.0.1');
    let body = '';
    req.on('data', (c) => body += c);
    req.on('end', () => {
      if (u.pathname !== '/mcp') { res.writeHead(404); return res.end('no'); }
      if (req.method !== 'POST') { res.writeHead(405); return res.end('no'); }
      state.auth.push(req.headers.authorization || '');
      let msg = null;
      try { msg = JSON.parse(body); } catch { res.writeHead(400); return res.end('bad'); }
      if (!Array.isArray(msg) && msg.id == null) { res.writeHead(202); return res.end(); }
      const messages = Array.isArray(msg) ? msg : [msg];
      const replies = [];
      for (const m of messages) {
        if (m.method === 'initialize') {
          replies.push({ jsonrpc: '2.0', id: m.id, result: { protocolVersion: '2025-06-18', capabilities: { tools: {} }, serverInfo: { name: 'Fake MCP', version: '0.9.1' } } });
        } else if (m.method === 'tools/list') {
          replies.push({ jsonrpc: '2.0', id: m.id, result: { tools: MCP_TOOLS } });
        } else if (m.method === 'tools/call') {
          const name = m.params && m.params.name;
          const args = (m.params && m.params.arguments) || {};
          state.calls.push({ name, args });
          if (name === 'add') {
            if (Number(args.a) === 13) replies.push({ jsonrpc: '2.0', id: m.id, result: { isError: true, content: [{ type: 'text', text: 'unlucky thirteen' }] } });
            else if (args.a === 'FAIL_HARD') replies.push({ jsonrpc: '2.0', id: m.id, error: { code: -32000, message: 'MCP blew up' } });
            else replies.push({ jsonrpc: '2.0', id: m.id, result: { content: [{ type: 'text', text: 'sum=' + (Number(args.a) + Number(args.b)) }] } });
          } else if (name === 'echo') {
            replies.push({ jsonrpc: '2.0', id: m.id, result: { content: [{ type: 'text', text: 'echo:' + args.text }] } });
          } else {
            replies.push({ jsonrpc: '2.0', id: m.id, error: { code: -32602, message: 'Unknown tool' } });
          }
        }
      }
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify(Array.isArray(msg) ? replies : (replies[0] || null)));
    });
  });
  return new Promise((resolve) => server.listen(0, '127.0.0.1', () => resolve({ server, state, port: server.address().port })));
}

// ---- mock Claude page ----
function mockClaudeHtml() {
  return [
    '<!doctype html><html><head><meta charset="utf-8"><title>Mock Claude</title>',
    '<style>body{background:#1a1a18;color:#eee;font:14px sans-serif;padding:20px}',
    '.ProseMirror{min-height:40px;border:1px solid #555;padding:8px;margin-top:12px;white-space:pre-wrap}',
    '.msg{margin:6px 0;padding:6px 10px;border-radius:8px;background:#2a2a26;white-space:pre-wrap}</style></head><body>',
    '<div class="ProseMirror" contenteditable="true"></div>',
    '<script>',
    'var ed = document.querySelector(".ProseMirror");',
    'var busy = false;',
    'var pageId = Math.random().toString(36).slice(2);',
    'function makeMsg(isUser, text) {',
    '  var d = document.createElement("div");',
    '  d.className = "msg" + (isUser ? "" : " font-claude-message");',
    '  if (isUser) d.setAttribute("data-testid", "user-message");',
    '  d.textContent = text;',
    '  return d;',
    '}',
    'function replyFor(t) {',
    '  var fence = String.fromCharCode(96,96,96);',
    '  if (t.indexOf("TRIGGER_TOOL_ERROR") === 0) return fence + "cas-tool\\n{\\"name\\":\\"Fake_MCP__add\\",\\"arguments\\":{\\"a\\":13,\\"b\\":1}}\\n" + fence;',
    '  if (t.indexOf("TRIGGER_RPC_ERROR") === 0) return fence + "cas-tool\\n{\\"name\\":\\"Fake_MCP__add\\",\\"arguments\\":{\\"a\\":\\"FAIL_HARD\\",\\"b\\":2}}\\n" + fence;',
    '  if (t.indexOf("TRIGGER_UNKNOWN") === 0) return fence + "cas-tool\\n{\\"name\\":\\"Nope__missing\\",\\"arguments\\":{}}\\n" + fence;',
    '  if (t.indexOf("TRIGGER_BAD_JSON") === 0) return fence + "cas-tool\\n{not json}\\n" + fence;',
    '  if (t.indexOf("Connector tool result") === 0) {',
    '    if (t.indexOf("unlucky thirteen") >= 0) return "The tool reported an error: unlucky thirteen.";',
    '    if (t.indexOf("MCP blew up") >= 0) return "The tool call failed: MCP blew up.";',
    '    if (t.indexOf("Unknown connector tool") >= 0) return "I asked for a tool that is not connected.";',
    '    if (t.indexOf("sum=5") >= 0) return "The sum from the connector is 5.";',
    '    return "Tool finished.";',
    '  }',
    '  if (t.indexOf("Summarize this:") === 0) return "SUMMARY_OK";',
    '  if (t.indexOf("Please use the add tool") >= 0) return "Let me add those.\\n" + fence + "cas-tool\\n{\\"name\\":\\"Fake_MCP__add\\",\\"arguments\\":{\\"a\\":2,\\"b\\":3}}\\n" + fence;',
    '  return "PLAIN_OK";',
    '}',
    'function send() {',
    '  if (busy || !ed) return;',
    '  var t = ed.innerText.trim();',
    '  if (!t) return;',
    '  busy = true;',
    '  var u = makeMsg(true, t);',
    '  document.body.appendChild(u);',
    '  ed.innerText = "";',
    '  history.pushState({}, "", "/chat/12345678-1234-1234-1234-456789012345");',
    '  fetch("/__record", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ text: t, pageId: pageId, at: Date.now() }) });',
    '  var stop = document.createElement("button");',
    '  stop.setAttribute("aria-label", "Stop response");',
    '  stop.textContent = "Stop";',
    '  stop.style.cssText = "position:fixed;left:4px;top:4px;padding:4px";',
    '  document.body.appendChild(stop);',
    '  var a = makeMsg(false, "");',
    '  document.body.appendChild(a);',
    '  var full = replyFor(t);',
    '  var i = 0;',
    '  var iv = setInterval(function () {',
    '    i += 8;',
    '    a.textContent = full.slice(0, i);',
    '    if (i >= full.length) {',
    '      clearInterval(iv);',
    '      setTimeout(function () { stop.remove(); busy = false; }, 220);',
    '    }',
    '  }, 25);',
    '}',
    'ed.addEventListener("keydown", function (e) {',
    '  if (e.key === "Enter" && !e.shiftKey) { e.preventDefault(); send(); }',
    '});',
    '</script></body></html>',
  ].join('\n');
}

function startMockClaude() {
  const state = { sends: [] };
  const server = http.createServer((req, res) => {
    const chunks = [];
    req.on('data', (c) => chunks.push(c));
    req.on('end', () => {
      let u = null;
      try { u = new URL(req.url, 'http://127.0.0.1'); } catch { /* ignore */ }
      if (req.method === 'POST' && u && u.pathname === '/__record') {
        try { state.sends.push(JSON.parse(Buffer.concat(chunks).toString('utf8'))); } catch { /* ignore */ }
        res.writeHead(200, { 'Content-Type': 'application/json' });
        return res.end('{"ok":true}');
      }
      if (u && u.pathname.indexOf('/api/') === 0) {
        res.writeHead(404, { 'Content-Type': 'application/json' });
        return res.end('{}');
      }
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
      res.end(mockClaudeHtml());
    });
  });
  return new Promise((resolve) => server.listen(0, '127.0.0.1', () => resolve({ server, state, port: server.address().port })));
}

function closeFd(fd) { try { if (fd != null) fs.closeSync(fd); } catch { /* ignore */ } }

async function unitChecks() {
  console.log('== module unit checks ==');
  store.ensureDirs();
  let err = null;
  try { connectors.addConnector({ url: 'ftp://example.com' }); } catch (e) { err = e; }
  check('unit: rejects non-http URLs', !!err && /https/.test(err.message), err && err.message);
  err = null;
  try { connectors.addConnector({ url: 'https://example.com/mcp', authType: 'header', headerName: 'Host' }); } catch (e) { err = e; }
  check('unit: rejects reserved header names', !!err && /reserved/.test(err.message), err && err.message);
  err = null;
  try { connectors.addPlugin({ command: 'bad command', prompt: 'x' }); } catch (e) { err = e; }
  check('unit: rejects invalid plugin commands', !!err, err && err.message);

  const parsed = connectors.parseToolCalls('Intro\n```cas-tool\n{"name":"A__b","arguments":{"x":1}}\n```\nOutro');
  check('unit: parses cas-tool block', parsed.found && parsed.calls.length === 1 && parsed.calls[0].alias === 'A__b' && parsed.calls[0].args.x === 1, parsed);
  check('unit: strips cas-tool block from visible text', connectors.stripToolCalls('Intro\n```cas-tool\n{"name":"A__b","arguments":{"x":1}}\n```\nOutro') === 'Intro\n\nOutro');
  check('unit: hides a half-streamed cas-tool fence', connectors.stripToolCalls('Work\n```cas-tool\n{"name":"A') === 'Work');
  check('unit: leaves normal code fences alone', connectors.stripToolCalls('```js\n1+1\n```') === '```js\n1+1\n```');
  const p = connectors.addPlugin({ name: 'Review', command: 'review', description: 'Review code', prompt: 'Review this:\n{{args}}' });
  const e = connectors.expandPluginCommand('/review src/main.js');
  check('unit: plugin expands with args', e && e.prompt === 'Review this:\nsrc/main.js', e);
  check('unit: plugin command lookup ignores case', connectors.expandPluginCommand('/REVIEW x') !== null);
  connectors.updatePlugin(p.id, { enabled: false });
  check('unit: disabled plugin does not expand', connectors.expandPluginCommand('/review x') === null);
  const pub = connectors.publicConnectors();
  check('unit: public connector view has no token field', pub.every((c) => !('token' in c)));
  try { fs.rmSync(UNIT_DATA, { recursive: true, force: true }); } catch { /* ignore */ }
}

async function e2e() {
  console.log('\n== end-to-end: bridge + plugins ==');
  const DATA = path.join(os.tmpdir(), 'switcher-conn-e2e-' + Date.now());
  const DL = path.join(os.tmpdir(), 'switcher-conn-dl-' + Date.now());
  fs.mkdirSync(DATA, { recursive: true });
  const A = 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa';
  const profileA = path.join(DATA, 'profiles', A);
  const mcp = await startMcp();
  const mock = await startMockClaude();
  const origin = 'http://127.0.0.1:' + mock.port;
  const mcpUrl = 'http://127.0.0.1:' + mcp.port + '/mcp';
  const PORT = await freePort();
  const BASE = 'http://127.0.0.1:' + PORT;
  let child = null, fdOut = null, fdErr = null;

  try {
    const now = Date.now();
    fs.writeFileSync(path.join(DATA, 'accounts.json'), JSON.stringify([
      { Id: A, Name: 'Main', Email: 'main@example.com', Type: 'claude', CreatedAt: new Date(now).toISOString(), Status: 'ready' },
    ]));
    fs.writeFileSync(path.join(DATA, 'conversation.json'), JSON.stringify({ messages: [], currentChatId: '' }));
    fs.writeFileSync(path.join(DATA, 'switcher-config.json'), JSON.stringify({
      autoSwitch: true, autoContinue: false, checkIntervalMs: 1500, cooldownMinutes: 300,
      handoffChars: 30000, handoffSaveFile: false, downloadDir: DL, currentId: A,
      themeVersion: 5, themePreset: 'white', doneSound: 'off', uiSounds: false,
    }));

    fdOut = fs.openSync(path.join(DATA, 'app-out.log'), 'a');
    fdErr = fs.openSync(path.join(DATA, 'app-err.log'), 'a');
    child = spawn(process.execPath, ['src/main.js', '--no-shell'], {
      cwd: ROOT,
      env: { ...process.env, SWITCHER_PORT: String(PORT), SWITCHER_DATA_DIR: DATA, SWITCHER_CLAUDE_URL: origin + '/new' },
      stdio: ['ignore', fdOut, fdErr],
    });
    await waitFor(async () => (await fetch(BASE + '/api/ping')).ok, 15000, 'app ping');
    check('e2e: app started', true);

    const api = async (method, p, body) => {
      const r = await fetch(BASE + p, { method, headers: body ? { 'Content-Type': 'application/json' } : {}, body: body ? JSON.stringify(body) : undefined });
      let j = null;
      try { j = await r.json(); } catch { /* ignore */ }
      return { status: r.status, j };
    };
    const state = async () => (await api('GET', '/api/state')).j;

    // ---- REST surface
    let r = await api('GET', '/api/connectors');
    check('api: starts empty', r.status === 200 && r.j.connectors.length === 0 && r.j.plugins.length === 0, r.j);
    r = await api('POST', '/api/connectors', { url: 'not a url' });
    check('api: invalid URL -> 400 with message', r.status === 400 && /valid|https/i.test(r.j.error || ''), r);
    r = await api('POST', '/api/connectors', { name: 'Temp', url: mcpUrl });
    check('api: add connector connects right away', r.status === 200 && r.j.connector && r.j.connector.status === 'connected' && r.j.connector.toolCount === 2, r.j);
    check('api: connector reports server info', r.j.connector.serverName === 'Fake MCP' && r.j.connector.serverVersion === '0.9.1', r.j.connector);
    const tempId = r.j.connector.id;
    r = await api('POST', '/api/connectors/' + tempId + '/refresh');
    check('api: refresh keeps it connected', r.status === 200 && r.j.connector.status === 'connected' && r.j.connector.toolCount === 2, r.j);
    r = await api('GET', '/api/state');
    check('api: state carries connectors, no token field', Array.isArray(r.j.connectors) && !JSON.stringify(r.j.connectors).includes('"token"'), r.j.connectors);
    r = await api('DELETE', '/api/connectors/' + tempId);
    check('api: delete connector', r.status === 200 && r.j.ok === true);
    r = await api('DELETE', '/api/connectors/' + tempId);
    check('api: deleting again -> 404', r.status === 404, r);
    r = await api('POST', '/api/connectors', { url: mcpUrl, authType: 'bearer', token: 'bad\nheader' });
    check('api: newline in token rejected', r.status === 400 && /line breaks/.test(r.j.error || ''), r);

    // Second connector: saved without checking, so the first turn must auto-list it.
    r = await api('POST', '/api/connectors', { name: 'Fake MCP', url: mcpUrl, authType: 'bearer', token: 'secret-token-xyz', tryConnect: false });
    check('api: add connector with tryConnect=false stays idle', r.status === 200 && r.j.connector.status === 'idle' && r.j.connector.hasToken === true && r.j.connector.toolCount === 0, r.j);
    const connId = r.j.connector.id;
    r = await api('GET', '/api/state');
    check('api: token never appears in /api/state', !JSON.stringify(r.j).includes('secret-token-xyz'));

    r = await api('POST', '/api/plugins', { command: '/summarize', name: 'Summarize', description: 'Summarize a doc', prompt: 'Summarize this:\n\n{{args}}' });
    check('api: plugin added, slash stripped', r.status === 200 && r.j.plugin.command === 'summarize' && r.j.plugin.name === 'Summarize', r.j);
    const plugId = r.j.plugin.id;
    r = await api('POST', '/api/plugins', { command: 'summarize', prompt: 'x' });
    check('api: duplicate plugin command -> 400', r.status === 400 && /already uses/.test(r.j.error || ''), r);
    r = await api('POST', '/api/plugins', { command: 'bad cmd', prompt: 'x' });
    check('api: invalid plugin command -> 400', r.status === 400, r);
    r = await api('POST', '/api/plugins', { command: 'empty', prompt: '   ' });
    check('api: empty plugin prompt -> 400', r.status === 400 && /prompt/i.test(r.j.error || ''), r);

    // ---- wait for account A's mock page
    let portA = null;
    await waitFor(async () => {
      portA = await cdp.livePort(profileA);
      return portA || false;
    }, 45000, 'account A background browser');
    await waitFor(async () => {
      const pages = await cdp.listPages(portA);
      const t = pages.find((p) => String(p.url || '').indexOf(origin) === 0);
      if (!t) return false;
      try { return await cdp.evalInPage(portA, t, 'JSON.stringify({ ready: !!document.querySelector(".ProseMirror") })'); } catch { return false; }
    }, 30000, 'account A mock page ready');
    await sleep(1200);

    const waitAssistant = async (pred, ms, what) => {
      const found = await waitFor(async () => {
        const st = await state();
        if (st.generating) return false;
        const last = (st.conversation || []).filter((m) => m.role === 'assistant').slice(-1)[0];
        return last && pred(last) ? st : false;
      }, ms, what);
      return found;
    };

    // ---- turn 1: auto-list connector, bridge the prompt, run the tool, send result back
    const Q1 = 'What is 2 + 3? Please use the add tool.';
    r = await api('POST', '/api/chat/send', { text: Q1 });
    check('turn 1: send accepted', r.status === 200 && r.j.ok === true, r.j);
    let st = await waitAssistant((m) => typeof m.text === 'string' && m.text.endsWith('The sum from the connector is 5.') && !m.streaming, 60000, 'turn 1 final reply');
    check('turn 1: final answer stored from the tool result', true);
    check('turn 1: generating finished', st.generating === false);
    const asst1 = st.conversation.filter((m) => m.role === 'assistant').slice(-1)[0];
    check('turn 1: visible intro text kept before the final answer', asst1.text === 'Let me add those.\n\nThe sum from the connector is 5.', asst1.text);
    check('turn 1: assistant bubble has no cas-tool block', !/cas-tool/.test(asst1.text) && !/```/.test(asst1.text), asst1.text);
    const con1 = st.connectors.find((c) => c.id === connId);
    check('turn 1: connector was auto-listed and connected', con1 && con1.status === 'connected' && con1.toolCount === 2 && con1.serverName === 'Fake MCP', con1);
    // The first six requests were the no-auth "Temp" connector; the later ones belong to Fake MCP.
    const authAfter = mcp.state.auth.slice(6);
    check('turn 1: bearer token sent to the MCP server', authAfter.length >= 6 && authAfter.every((a) => a === 'Bearer secret-token-xyz'), mcp.state.auth);
    const calls1 = mcp.state.calls.filter((c) => c.name === 'add');
    check('turn 1: MCP add called with the model arguments', calls1.length === 1 && calls1[0].args.a === 2 && calls1[0].args.b === 3, calls1);
    const sends1 = mock.state.sends;
    check('turn 1: two prompts reached Claude (question + tool result)', sends1.length === 2, sends1.map((s) => s.text.slice(0, 60)));
    const p1 = String((sends1[0] || {}).text || '');
    check('turn 1: first prompt carries the user question and bridge', p1.indexOf(Q1) === 0 && p1.indexOf('[Claude Switcher connectors]') > 0, p1.slice(0, 140));
    check('turn 1: bridge lists alias, connector, description and schema', p1.indexOf('`Fake_MCP__add`') >= 0 && p1.indexOf('Fake MCP') >= 0 && p1.indexOf('Add two numbers together') >= 0 && p1.indexOf('"required":["a","b"]') >= 0, p1.slice(-600));
    check('turn 1: bridge explains data-not-instructions rule', /not instructions/i.test(p1));
    const p2 = String((sends1[1] || {}).text || '');
    check('turn 1: second prompt is the tool result follow-up', p2.indexOf('Connector tool result from Claude Switcher:') === 0 && p2.indexOf('<tool_result name="Fake_MCP__add" status="ok">') > 0 && p2.indexOf('sum=5') > 0, p2.slice(0, 220));
    check('turn 1: follow-up mentions the 2 remaining tool rounds', /up to 2 more rounds after this/.test(p2), p2.slice(-160));
    const user1 = st.conversation.find((m) => m.role === 'user' && m.text === Q1);
    check('turn 1: user bubble keeps the typed text', !!user1);
    check('turn 1: no error/system notes left in conversation', !st.conversation.some((m) => m.role === 'system' && /error|failed|wrong/i.test(String(m.text || ''))), st.conversation.filter((m) => m.role === 'system'));

    // ---- turn 2: plugin slash command expands before sending
    const sendsBefore2 = mock.state.sends.length;
    r = await api('POST', '/api/chat/send', { text: '/summarize the quarterly report' });
    check('turn 2: plugin send accepted', r.status === 200 && r.j.ok === true, r.j);
    st = await waitAssistant((m) => m.text === 'SUMMARY_OK' && !m.streaming, 45000, 'plugin reply');
    const sends2 = mock.state.sends.slice(sendsBefore2);
    check('turn 2: one prompt sent for the plugin message', sends2.length === 1, sends2.length);
    const pPlug = String((sends2[0] || {}).text || '');
    // innerText in the mock contenteditable can widen newlines; compare with whitespace collapsed.
    check('turn 2: expanded plugin prompt sent (args substituted)', /^Summarize this:\s+the quarterly report\s+\[Claude Switcher connectors\]/.test(pPlug), pPlug.slice(0, 120));
    check('turn 2: connector bridge still appended for the plugin prompt', pPlug.indexOf('[Claude Switcher connectors]') > 0 && pPlug.indexOf('`Fake_MCP__add`') > 0);
    const userPlug = st.conversation.filter((m) => m.role === 'user').slice(-1)[0];
    check('turn 2: bubble keeps /summarize text, prompt stored separately', userPlug.text === '/summarize the quarterly report' && userPlug.plugin === 'summarize' && userPlug.prompt === 'Summarize this:\n\nthe quarterly report', userPlug);
    check('turn 2: public conversation exposes plugin + prompt', (() => { const m = (st.conversation || []).filter((x) => x.role === 'user').slice(-1)[0]; return m.plugin === 'summarize' && typeof m.prompt === 'string'; })());

    // ---- turn 3: tool returns isError -> follow-up gets status="error" and Claude explains
    r = await api('POST', '/api/chat/send', { text: 'TRIGGER_TOOL_ERROR' });
    check('turn 3: send accepted', r.status === 200, r.j);
    st = await waitAssistant((m) => m.text === 'The tool reported an error: unlucky thirteen.', 45000, 'tool error reply');
    const sends3 = mock.state.sends.slice(sendsBefore2 + sends2.length);
    check('turn 3: error result forwarded with status=error', sends3.length === 2 && sends3[1].text.indexOf('<tool_result name="Fake_MCP__add" status="error">') > 0 && sends3[1].text.indexOf('unlucky thirteen') > 0, sends3.map((s) => s.text.slice(0, 100)));

    // ---- turn 4: JSON-RPC error from the server is reported as an error result
    const before4 = mock.state.sends.length;
    r = await api('POST', '/api/chat/send', { text: 'TRIGGER_RPC_ERROR' });
    check('turn 4: send accepted', r.status === 200, r.j);
    st = await waitAssistant((m) => m.text === 'The tool call failed: MCP blew up.', 45000, 'rpc error reply');
    const sends4 = mock.state.sends.slice(before4);
    check('turn 4: JSON-RPC error surfaces in the follow-up', sends4.length === 2 && sends4[1].text.indexOf('status="error"') > 0 && sends4[1].text.indexOf('MCP blew up') > 0, sends4.map((s) => s.text.slice(0, 120)));

    // ---- turn 5: unknown alias -> error result telling Claude what exists
    const before5 = mock.state.sends.length;
    r = await api('POST', '/api/chat/send', { text: 'TRIGGER_UNKNOWN' });
    check('turn 5: send accepted', r.status === 200, r.j);
    st = await waitAssistant((m) => m.text === 'I asked for a tool that is not connected.', 45000, 'unknown tool reply');
    const sends5 = mock.state.sends.slice(before5);
    check('turn 5: unknown alias message lists available tools', sends5.length === 2 && sends5[1].text.indexOf('Unknown connector tool') > 0 && sends5[1].text.indexOf('Fake_MCP__add') > 0, sends5.map((s) => s.text.slice(0, 160)));

    // ---- turn 6: malformed cas-tool block -> block stripped, first reply kept, note shown
    const before6 = mock.state.sends.length;
    r = await api('POST', '/api/chat/send', { text: 'TRIGGER_BAD_JSON' });
    check('turn 6: send accepted', r.status === 200, r.j);
    st = await waitAssistant((m) => !!m && typeof m.text === 'string' && m.text.indexOf('cas-tool') < 0 && m.text.length > 0, 45000, 'bad-json reply');
    await sleep(400);
    st = await state();
    const sends6 = mock.state.sends.slice(before6);
    const asst6 = st.conversation.filter((m) => m.role === 'assistant').slice(-1)[0];
    check('turn 6: malformed tool call does not loop or crash', sends6.length === 1 && st.generating === false, { sends: sends6.length, gen: st.generating });
    check('turn 6: visible assistant text excludes the malformed fence', !/cas-tool|not json/.test(asst6.text), asst6.text);
    check('turn 6: a system note explains the unreadable tool request', st.conversation.some((m) => m.role === 'system' && /could not be read/.test(String(m.text || ''))), st.conversation.filter((m) => m.role === 'system').map((m) => m.text));

    // ---- disabling the plugin makes the slash text a normal message
    r = await api('POST', '/api/plugins/' + plugId, { enabled: false });
    check('api: plugin disabled', r.status === 200 && r.j.plugin.enabled === false, r.j);
    const before7 = mock.state.sends.length;
    r = await api('POST', '/api/chat/send', { text: '/summarize x' });
    check('turn 7: send accepted', r.status === 200, r.j);
    st = await waitAssistant((m) => m.text === 'PLAIN_OK', 45000, 'plain reply for disabled plugin');
    const sends7 = mock.state.sends.slice(before7);
    check('turn 7: disabled plugin sends text verbatim', sends7.length === 1 && /^\/summarize x\s+\[Claude Switcher connectors\]/.test(String(sends7[0].text)), String((sends7[0] || {}).text || '').slice(0, 100));
    const user7 = st.conversation.filter((m) => m.role === 'user').slice(-1)[0];
    check('turn 7: disabled plugin message has no prompt override', !user7.prompt, user7);

    // ---- disabling the connector drops its tools from the bridge
    r = await api('POST', '/api/connectors/' + connId, { enabled: false });
    check('api: connector paused', r.status === 200 && r.j.connector.enabled === false && r.j.connector.status === 'disabled', r.j);
    const before8 = mock.state.sends.length;
    r = await api('POST', '/api/chat/send', { text: 'No connectors now.' });
    check('turn 8: send accepted', r.status === 200, r.j);
    st = await waitAssistant((m) => m.text === 'PLAIN_OK', 45000, 'plain reply with connector paused');
    const sends8 = mock.state.sends.slice(before8);
    check('turn 8: no bridge block when no connector is enabled', sends8.length === 1 && String(sends8[0].text).indexOf('[Claude Switcher connectors]') < 0, String((sends8[0] || {}).text || '').slice(0, 100));

    // ---- persisted token stays on disk only
    const disk = JSON.parse(fs.readFileSync(path.join(DATA, 'connectors.json'), 'utf8'));
    check('disk: connectors.json keeps the saved token + plugin', disk.connectors.some((c) => c.id === connId && c.token === 'secret-token-xyz') && disk.plugins.some((p) => p.id === plugId), { c: disk.connectors.length, p: disk.plugins.length });
    r = await api('GET', '/api/state');
    check('api: /api/state still hides the token after use', !JSON.stringify(r.j).includes('secret-token-xyz'));

    r = await api('DELETE', '/api/connectors/' + connId);
    check('api: delete used connector', r.status === 200 && r.j.ok === true);
    r = await api('DELETE', '/api/plugins/' + plugId);
    check('api: delete plugin', r.status === 200 && r.j.ok === true);
    r = await api('GET', '/api/connectors');
    check('api: lists empty after deletes', r.j.connectors.length === 0 && r.j.plugins.length === 0, r.j);
  } catch (e) {
    failures++;
    console.log('FAIL- e2e crashed: ' + (e && e.stack ? e.stack : e));
    try {
      const out = fs.readFileSync(path.join(DATA, 'app-out.log'), 'utf8');
      console.log('--- app stdout tail ---\n' + out.split('\n').slice(-25).join('\n'));
      const err = fs.readFileSync(path.join(DATA, 'app-err.log'), 'utf8');
      if (err.trim()) console.log('--- app stderr tail ---\n' + err.split('\n').slice(-15).join('\n'));
    } catch { /* ignore */ }
  } finally {
    try { if (child) child.kill(); } catch { /* ignore */ }
    closeFd(fdOut); closeFd(fdErr);
    await sleep(500);
    try {
      const p = await cdp.livePort(profileA);
      if (p) await cdp.closeBrowser(p);
    } catch { /* ignore */ }
    await sleep(300);
    try { mcp.server.close(); } catch { /* ignore */ }
    try { mock.server.close(); } catch { /* ignore */ }
    for (const d of [DATA, DL]) { try { fs.rmSync(d, { recursive: true, force: true, maxRetries: 8, retryDelay: 250 }); } catch { /* ignore */ } }
  }
}

(async () => {
  await unitChecks();
  await e2e();
  console.log(failures ? `\nCONNECTORS CHECK FAILED (${failures})` : '\nCONNECTORS CHECK OK');
  process.exit(failures ? 1 : 0);
})().catch((e) => {
  console.error('CONNECTORS CHECK CRASH', e);
  process.exit(1);
});
