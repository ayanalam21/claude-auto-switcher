'use strict';
// Everything that understands claude.ai: state detection, transcript capture,
// handoff prompt building and typing into the composer.

const cdp = require('./cdp');
const handoff = require('./handoff');

// The real Claude site. SWITCHER_CLAUDE_URL is a test hook so the full
// switch/handoff flow can be exercised offline against a local mock page.
const CLAUDE_URL = /^https?:\/\//i.test(String(process.env.SWITCHER_CLAUDE_URL || ''))
  ? String(process.env.SWITCHER_CLAUDE_URL)
  : 'https://claude.ai/new';

// ------------------------------------------------------------------ in-page fns

function detectFn() {
  const href = location.href;
  let _u = null; try { _u = new URL(href); } catch (e) { /* ignore */ }
  const _host = _u ? _u.hostname.toLowerCase() : '';
  const _path = _u ? _u.pathname : '';
  if (/^(accounts\.google\.com|auth\.anthropic\.com)$/.test(_host) || /^\/(?:login|signin|oauth|magic-link)(?:\/|$)/i.test(_path)) {
    return { state: 'login', detail: 'Sign-in required', url: href, text: '' };
  }

  const LIMIT_RE = /(you(?:'ve| have)?\s*(?:reached|hit)\s+(?:your|the)\s+(?:usage |message |daily |weekly |5-hour |session |free )?limit|you(?:'re| are)\s+out of (?:extra )?usage|(?:usage|message|rate) limit reached|limit reached[\s·\-–—]+resets?|you have reached your limit|claude ai usage limit reached|out of extra usage|you've hit your limit|you(?:'ve| have) reached your limit|limit will reset|resets? (?:at|in)\s+\d|upgrade to (?:keep chatting|continue|send more)|free messages? (?:will )?return|keep chatting with claude (?:pro|max))/i;
  const EXPIRED_RE = /(login expired|session expired|re-?authenticate your anthropic profile|run \/login to sign in)/i;
  const SKIP_SEL = '[data-testid="user-message"], .font-claude-message, [data-testid="assistant-message"], [data-testid="chat-message"], [data-is-streaming], [data-cds="AssistantMessage"], [data-cds="UserMessage"], article[data-perf-row]:not([data-perf-row="human"]), [data-testid="transcript-list"], article[data-transcript-row], .ProseMirror, [contenteditable="true"], [data-testid="chat-input"]';
  // Limit/login notices only count when they sit in a banner, dialog, alert or
  // status region — never in the conversation transcript itself.
  const BANNER_SEL = '[role="dialog"], [role="alert"], [role="alertdialog"], [role="status"], [aria-live], [data-testid*="limit" i], [data-testid*="banner" i], [data-testid*="upsell" i], [data-testid*="quota" i], [data-testid*="usage" i]';

  function isVisible(el) {
    if (!el || !el.getBoundingClientRect) return false;
    const r = el.getBoundingClientRect();
    if (r.width < 2 || r.height < 2) return false;
    const cs = getComputedStyle(el);
    return cs.visibility !== 'hidden' && cs.display !== 'none' && parseFloat(cs.opacity || '1') > 0.05;
  }

  const hits = [];
  try {
    const walker = document.createTreeWalker(document.body, NodeFilter.SHOW_TEXT);
    let node;
    while ((node = walker.nextNode())) {
      const raw = node.nodeValue;
      if (!raw) continue;
      const text = raw.replace(/\s+/g, ' ').trim();
      if (text.length < 4 || text.length > 500) continue;
      if (!LIMIT_RE.test(text) && !EXPIRED_RE.test(text)) continue;
      const parent = node.parentElement;
      if (!parent || parent.closest(SKIP_SEL)) continue;
      if (!parent.closest(BANNER_SEL)) continue;
      if (parent.closest('[data-testid="sidebar"], nav, aside')) continue; // chat titles, nav chrome
      if (parent.closest('script, style, noscript')) continue;
      if (!isVisible(parent)) continue;
      const block = parent.closest(BANNER_SEL) || parent;
      hits.push({ text, context: (block.innerText || text).replace(/\s+/g, ' ').trim().slice(0, 600) });
      if (hits.length >= 4) break;
    }
  } catch (e) { /* ignore */ }

  if (hits.length) {
    const combined = hits.map((h) => h.context).join(' | ');
    if (EXPIRED_RE.test(combined)) return { state: 'expired', detail: hits[0].text, url: href, text: combined };
    return { state: 'limited', detail: hits[0].text, url: href, text: combined };
  }

  // Some wrappers (e.g. Claude Code UIs) print these outside normal bubbles.
  const bodyText = (document.body && document.body.innerText) || '';
  const cc = /Claude AI usage limit reached\|(\d{10,13})/.exec(bodyText);
  if (cc) return { state: 'limited', detail: 'Claude AI usage limit reached', url: href, text: bodyText.slice(Math.max(0, cc.index - 100), cc.index + 200) };
  // Logged-out landing / sign-in screen even if the host isn't claude.ai.
  const composer = ['div[contenteditable="true"]', 'textarea', '[data-testid="chat-input"]'].some((sel) =>
    Array.from(document.querySelectorAll(sel)).some((el) => {
      if (el.disabled || el.getAttribute('aria-hidden') === 'true') return false;
      if (el.closest('[hidden], [aria-hidden="true"]')) return false;
      const r = el.getBoundingClientRect();
      return r.width >= 2 && r.height >= 2;
    })
  );
  if (!composer && document.readyState === 'complete') {
    const head = bodyText.slice(0, 4000);
    if (/(continue with google|sign in to claude|log in to claude|welcome back|enter the code|check your email|forgot password)/i.test(head)) {
      return { state: 'login', detail: 'Sign-in required', url: href, text: '' };
    }
  }
  return { state: 'ok', detail: '', url: href, text: '' };
}

function readyFn() {
  const href = location.href;
  let _u = null; try { _u = new URL(href); } catch (e) { /* ignore */ }
  const _host = _u ? _u.hostname.toLowerCase() : '';
  const _path = _u ? _u.pathname : '';
  if (/^(accounts\.google\.com|auth\.anthropic\.com)$/.test(_host) || /^\/(?:login|signin|oauth|magic-link)(?:\/|$)/i.test(_path)) return { ready: false, reason: 'login', url: href };
  const el = composerFn();
  if (!el) return { ready: false, reason: 'no-composer', url: href };
  return { ready: true, url: href, path: location.pathname };
  function composerFn() {
    const list = document.querySelectorAll('div[contenteditable="true"].ProseMirror, div[contenteditable="true"], [data-testid="chat-input"]');
    for (const el of list) {
      if (el.disabled || el.getAttribute('aria-hidden') === 'true') continue;
      if (el.closest('[hidden], [aria-hidden="true"]')) continue;
      const r = el.getBoundingClientRect();
      if (r.width >= 2 && r.height >= 2) return el;
    }
    return null;
  }
}

function scrapeFn() {
  return (async () => {
    try {
      const m = location.pathname.match(/\/chat\/([0-9a-f-]{36})/i);
      if (m) {
        const orgsRes = await fetch('/api/organizations', { credentials: 'include' });
        if (orgsRes.ok) {
          const orgs = await orgsRes.json();
          const org = Array.isArray(orgs) ? (orgs.find((o) => o && o.uuid) || orgs[0]) : null;
          if (org && org.uuid) {
            const r = await fetch(
              '/api/organizations/' + org.uuid + '/chat_conversations/' + m[1] + '?tree=True&rendering_mode=messages&render_all_tools=true',
              { credentials: 'include' }
            );
            if (r.ok) {
              const c = await r.json();
              const msgs = (c.chat_messages || [])
                .slice()
                .sort((a, b) => new Date(a.created_at) - new Date(b.created_at))
                .map((x) => {
                  let text = '';
                  if (typeof x.text === 'string') text = x.text;
                  else if (Array.isArray(x.content)) text = x.content.map((p) => (p && (p.text || p.content || '')) || '').join('\n');
                  return { role: x.sender === 'human' ? 'user' : 'assistant', text: text || '' };
                })
                .filter((x) => x.text.trim().length);
              if (msgs.length) return { source: 'api', title: c.name || document.title, messages: msgs };
            }
          }
        }
      }
    } catch (e) { /* fall through to DOM */ }

    const nodes = document.querySelectorAll('[data-testid="user-message"], [data-testid="assistant-message"], .font-claude-message, article[data-transcript-row]');
    const out = [];
    const seen = new Set();
    nodes.forEach((n) => {
      if (seen.has(n)) return;
      seen.add(n);
      // Nested duplicates: a new-layout article can contain the bubble testids.
      if (n.matches('.font-claude-message') && n.closest('[data-testid="assistant-message"], [data-testid="chat-message"]')) return;
      if (n.matches('[data-testid="user-message"], [data-testid="assistant-message"], .font-claude-message') &&
          n.parentElement && n.parentElement.closest('article[data-transcript-row]')) return;
      const row = n.matches('article[data-transcript-row]') ? n : null;
      const isUser = row
        ? (row.getAttribute('data-perf-row') === 'human' || !!row.querySelector('[data-testid="user-message"]'))
        : n.matches('[data-testid="user-message"]');
      const role = isUser ? 'user' : 'assistant';
      let host = row || n;
      if (row) {
        const inner = row.querySelector('[data-testid="user-message"], [data-testid="assistant-message"], .font-claude-message');
        if (inner) host = inner;
      }
      const text = (host.innerText || '').trim();
      if (text) out.push({ role, text });
    });
    return { source: 'dom', title: document.title, messages: out };
  })();
}

function accountInfoFn() {
  return (async () => {
    try {
      const r = await fetch('/api/organizations', { credentials: 'include' });
      if (!r.ok) return null;
      const orgs = await r.json();
      if (!Array.isArray(orgs) || !orgs.length) return null;
      const o = orgs.find((x) => x && x.uuid) || orgs[0];
      return { email: o.email_address || o.email || '', name: o.name || '', uuid: o.uuid || '', plan: o.capabilities ? 'ok' : '' };
    } catch (e) { return null; }
  })();
}

function focusComposerFn() {
  const el =
    document.querySelector('div[contenteditable="true"].ProseMirror') ||
    document.querySelector('div[contenteditable="true"]') ||
    document.querySelector('[data-testid="chat-input"]');
  if (!el) return { ok: false, reason: 'no-composer' };
  el.focus();
  try {
    const sel = window.getSelection();
    const range = document.createRange();
    range.selectNodeContents(el); // select any leftover draft so the new text replaces it
    sel.removeAllRanges();
    sel.addRange(range);
  } catch (e) { /* ignore */ }
  return { ok: true, before: (el.innerText || '').length };
}

function composerLengthFn() {
  const el =
    document.querySelector('div[contenteditable="true"].ProseMirror') ||
    document.querySelector('div[contenteditable="true"]') ||
    document.querySelector('[data-testid="chat-input"]');
  if (!el) return -1;
  // Whitespace-normalized length: rich editors turn newlines into different
  // block/break markup, but the visible words must match exactly.
  return (el.innerText || el.value || '').replace(/\s+/g, ' ').trim().length;
}

function execInsertFn(text) {
  const el =
    document.querySelector('div[contenteditable="true"].ProseMirror') ||
    document.querySelector('div[contenteditable="true"]') ||
    document.querySelector('[data-testid="chat-input"]');
  if (!el) return false;
  el.focus();
  try {
    const sel = window.getSelection();
    const range = document.createRange();
    range.selectNodeContents(el);
    sel.removeAllRanges();
    sel.addRange(range);
    return document.execCommand('insertText', false, text);
  } catch (e) { return false; }
}

function clickSendFn() {
  const enabled = (b) => !b.disabled && b.getAttribute('aria-disabled') !== 'true' && b.getBoundingClientRect().width > 0;
  const primary = [
    'button[aria-label="Send message" i]',
    'button[aria-label="Send Message" i]',
    '[data-testid="send-button"]',
    'button[type="submit"]',
  ];
  for (const s of primary) {
    const b = Array.from(document.querySelectorAll(s)).find(enabled);
    if (b) { b.click(); return 'button:' + s; }
  }
  const loose = Array.from(document.querySelectorAll('button')).filter(
    (b) => enabled(b) && /send/i.test((b.getAttribute('aria-label') || '') + ' ' + (b.getAttribute('data-testid') || ''))
  );
  if (loose.length) { loose[loose.length - 1].click(); return 'button:loose'; }
  return null;
}

function pressEnterFn() {
  const el =
    document.querySelector('div[contenteditable="true"].ProseMirror') ||
    document.querySelector('div[contenteditable="true"]') ||
    document.querySelector('[data-testid="chat-input"]');
  if (!el) return false;
  el.focus();
  const opts = { key: 'Enter', code: 'Enter', keyCode: 13, which: 13, bubbles: true, cancelable: true };
  el.dispatchEvent(new KeyboardEvent('keydown', opts));
  el.dispatchEvent(new KeyboardEvent('keypress', opts));
  el.dispatchEvent(new KeyboardEvent('keyup', opts));
  return true;
}

/**
 * Snapshot of the composer's attachment chips (file thumbnails above the input).
 * Transcript attachments are ignored — only chips inside the live composer count.
 */
function uploadStateFn(names) {
  const wanted = (Array.isArray(names) ? names : []).map((s) => String(s).toLowerCase());
  const outsideTranscript = (e) => !e.closest('[data-testid="user-message"], [data-testid="assistant-message"], .font-claude-message, article[data-transcript-row="true"], [data-testid="transcript-list"]');
  const chips = Array.from(document.querySelectorAll('[data-testid="file-thumbnail"]')).filter(outsideTranscript);
  const chipTexts = chips.map((e) => (e.innerText || '').replace(/\s+/g, ' ').trim());
  const errRe = /(upload failed|couldn'?t upload|could not upload|failed to upload|unable to upload|file (?:is )?too large|file exceeds|exceeds (?:the )?(?:size )?limit|maximum file size|unsupported file|file type (?:is )?not supported|invalid file type|too many files|size limit)/i;
  const statusOf = (e) => {
    let t = (e.innerText || '').replace(/\s+/g, ' ').trim();
    // Strip the file names so "processing.pdf" or "50% off.png" is not read as a status.
    for (const n of wanted) {
      const i = t.toLowerCase().indexOf(n);
      if (i >= 0) t = (t.slice(0, i) + ' ' + t.slice(i + n.length)).replace(/\s+/g, ' ').trim();
    }
    t = t.replace(/\S+\.[A-Za-z0-9]{1,5}\b/g, ' ').replace(/\s+/g, ' ').trim();
    return (t + ' ' + (e.getAttribute('aria-label') || '')).replace(/\s+/g, ' ').trim();
  };
  const statuses = chips.map(statusOf);
  const uploading = statuses.filter((t) => /\b(uploading|processing)\b|\b\d{1,3}%/i.test(t)).length;
  let error = '';
  const chipErr = statuses.find((t) => errRe.test(t));
  if (chipErr) error = chipErr.slice(0, 260);
  if (!error) for (const el of document.querySelectorAll('[role="alert"], [role="status"], [role="dialog"], [aria-live]')) {
    const t = (el.innerText || '').replace(/\s+/g, ' ').trim();
    if (!t || t.length > 3000) continue;
    if (errRe.test(t)) { error = t.slice(0, 260); break; }
  }
  return { chips: chipTexts, uploading, error };
}

function chatStatsFn() {
  const cands = assistantNodes();
  const users = document.querySelectorAll('[data-testid="user-message"]');
  const el =
    document.querySelector('div[contenteditable="true"].ProseMirror') ||
    document.querySelector('div[contenteditable="true"]') ||
    document.querySelector('[data-testid="chat-input"]');
  return {
    assistantCount: cands.length,
    userCount: users.length,
    composerLen: el ? (el.innerText || el.value || '').trim().length : -1,
    path: location.pathname,
  };

  // Assistant message elements across old and current claude.ai markup.
  function assistantNodes() {
    let list = Array.from(document.querySelectorAll('.font-claude-message, [data-testid="assistant-message"]'))
      .filter((e) => !e.parentElement || !e.parentElement.closest('.font-claude-message, [data-testid="assistant-message"]'));
    if (!list.length) {
      // Fallback: current transcript rows that are not the human turn.
      const rows = Array.from(document.querySelectorAll('article[data-transcript-row="true"]'));
      list = rows.filter((r) => {
        if (r.querySelector('[data-testid="user-message"]')) return false;
        if (r.getAttribute('data-perf-row') === 'human') return false;
        return true;
      });
    }
    return list;
  }
}

function chatStateFn() {
  const cands = assistantNodes();
  const last = cands[cands.length - 1];
  const stopBtn = Array.from(document.querySelectorAll('button')).some(
    (b) => /stop/i.test(b.getAttribute('aria-label') || '') && b.getBoundingClientRect().width > 0
  );
  // New claude.ai markup marks the assistant message node itself with data-is-streaming.
  const streamingAttr = cands.some((e) => e.getAttribute('data-is-streaming') === 'true');
  const feedBusy = !!document.querySelector('[data-testid="transcript-list"][aria-busy="true"]');
  const el =
    document.querySelector('div[contenteditable="true"].ProseMirror') ||
    document.querySelector('div[contenteditable="true"]') ||
    document.querySelector('[data-testid="chat-input"]');
  return {
    assistantCount: cands.length,
    streaming: !!(stopBtn || streamingAttr || feedBusy),
    text: last ? assistantText(last) : '',
    isNewLayout: !!(last && last.matches && last.matches('[data-testid="assistant-message"]')),
    hasActions: !!(last && last.querySelector && last.querySelector('[data-testid="message-actions"]')),
    composerLen: el ? (el.innerText || el.value || '').trim().length : -1,
  };

  function assistantNodes() {
    let list = Array.from(document.querySelectorAll('.font-claude-message, [data-testid="assistant-message"]'))
      .filter((e) => !e.parentElement || !e.parentElement.closest('.font-claude-message, [data-testid="assistant-message"]'));
    if (!list.length) {
      const rows = Array.from(document.querySelectorAll('article[data-transcript-row="true"]'));
      list = rows.filter((r) => {
        if (r.querySelector('[data-testid="user-message"]')) return false;
        if (r.getAttribute('data-perf-row') === 'human') return false;
        return true;
      });
    }
    return list;
  }

  // Only the answer body, without progress ("Planning…"), action buttons or timestamps.
  // A single assistant turn can contain several answer blocks (e.g. a short preamble,
  // then file-inspection tool calls, then the real answer): join all of them.
  function assistantText(el) {
    const blocks = [];
    if (el.getAttribute && el.getAttribute('data-reply-words') === 'true') blocks.push(el);
    const rws = el.querySelectorAll ? el.querySelectorAll('[data-reply-words="true"]') : [];
    for (const rw of rws) {
      if (rw.parentElement && rw.parentElement.closest('[data-reply-words="true"]')) continue;
      if (!blocks.includes(rw)) blocks.push(rw);
    }
    if (blocks.length) {
      return blocks.map((b) => (b.innerText || '').trim()).filter(Boolean).join('\n\n');
    }
    if (el.matches('[data-testid="assistant-message"]')) {
      const pros = Array.from(el.querySelectorAll('.prose')).filter((p) => !p.closest('[data-testid="TurnStatus"], [data-cds="TurnStatus"]'));
      if (pros.length) return pros.map((p) => (p.innerText || '').trim()).filter(Boolean).join('\n\n');
      // New layout: during thinking/status phases there is no answer yet — don't
      // treat the progress line ("Planning…") or "stopped" notice as the reply.
      if (el.querySelector('[data-testid="TurnStatus"], [data-cds="TurnStatus"], [data-testid="message-actions"]')) return '';
    }
    return (el.innerText || '').trim();
  }
}

function clickStopFn() {
  const b = Array.from(document.querySelectorAll('button')).find(
    (x) => /stop/i.test(x.getAttribute('aria-label') || '') && x.getBoundingClientRect().width > 0
  );
  if (b) { b.click(); return true; }
  return false;
}

// Every argument is serialized explicitly: JSON.stringify(undefined/function/symbol)
// returns undefined, which would otherwise emit `(fn)(,"x")` and shift the arguments.
const js = (fn, ...args) => `(${fn.toString()})(${args.map((a) => {
  const s = JSON.stringify(a);
  return s === undefined ? 'null' : s;
}).join(',')})`;

// ------------------------------------------------------------------ public API

function findClaudeTarget(pages) {
  let testOrigin = '';
  try { testOrigin = new URL(CLAUDE_URL).origin; } catch { /* ignore */ }
  // Auth hosts must never be treated as a chat target: an old Google OAuth tab
  // would otherwise look like "session expired" and knock a healthy account out
  // of rotation. Only real Claude pages (or the test origin) are chat targets.
  const isAuth = (u) => /^https:\/\/accounts\.google\.com\//i.test(u) ||
    /^https:\/\/auth\.anthropic\.com\//i.test(u);
  const isClaude = (u) => !isAuth(u) && (
    /^https:\/\/([a-z0-9-]+\.)*claude\.(ai|com)\//i.test(u) ||
    (!!testOrigin && String(u || '').indexOf(testOrigin + '/') === 0)
  );
  const candidates = pages.filter((p) => isClaude(p.url));
  if (!candidates.length) return null;
  // Prefer a real conversation over the logged-out landing page, and /new over
  // arbitrary marketing pages. This keeps a stale landing tab from winning.
  const score = (u) => {
    try {
      const p = new URL(u).pathname;
      if (/^\/chat\//.test(p)) return 3;
      if (p === '/new' || p === '/') return 2;
      return 1;
    } catch { return 0; }
  };
  return candidates.slice().sort((a, b) => score(b.url) - score(a.url))[0] || null;
}

async function detect(port, target) {
  const r = await cdp.evalInPage(port, target, js(detectFn));
  if (!r || typeof r !== 'object') return { state: 'unknown', detail: 'no result', text: '', url: target.url };
  return r;
}

async function scrapeTranscript(port, target) {
  const r = await cdp.evalInPage(port, target, js(scrapeFn));
  if (!r || !Array.isArray(r.messages)) return { source: 'none', title: '', messages: [] };
  return r;
}

/**
 * Files Claude produced in this chat (create_file / published artifacts). The
 * page's own API keeps the real file bodies under tool_use blocks; the rendered
 * DOM only shows a card with a link, which this local client does not load.
 */
function artifactsFn(scanRecent) {
  return (async () => {
    try {
      const m = location.pathname.match(/\/chat\/([0-9a-f-]{36})/i);
      const currentChatId = m ? m[1] : '';
      // On /new there is no chat in the URL, but a backfill can still scan the
      // account's recent chats (scanRecent) to recover artifacts for saved replies.
      if (!currentChatId && !scanRecent) return { chatId: '', groups: [] };
      const orgsRes = await fetch('/api/organizations', { credentials: 'include' });
      if (!orgsRes.ok) return { chatId: '', groups: [] };
      const orgs = await orgsRes.json();
      const org = Array.isArray(orgs) ? (orgs.find((o) => o && o.uuid) || orgs[0]) : null;
      if (!org || !org.uuid) return { chatId: '', groups: [] };
      const mimeFor = (name) => {
        const ext = (String(name).split('.').pop() || '').toLowerCase();
        if (ext === 'html' || ext === 'htm') return 'text/html';
        if (ext === 'svg') return 'image/svg+xml';
        if (ext === 'md' || ext === 'markdown') return 'text/markdown';
        if (ext === 'css') return 'text/css';
        if (ext === 'js' || ext === 'mjs') return 'text/javascript';
        if (ext === 'json') return 'application/json';
        if (ext === 'xml') return 'application/xml';
        if (ext === 'py') return 'text/x-python';
        return 'text/plain';
      };
      const MAX_ARTIFACTS = 10, MAX_FILE = 2 * 1024 * 1024, MAX_TOTAL = 6 * 1024 * 1024;
      const applyEdit = (f, inp) => {
        if (!f) return;
        if (typeof inp.old_str === 'string' && typeof inp.new_str === 'string') {
          f.text = f.text.replace(inp.old_str, inp.new_str);
        } else if (typeof inp.old_string === 'string' && typeof inp.new_string === 'string') {
          f.text = inp.replace_all ? f.text.split(inp.old_string).join(inp.new_string) : f.text.replace(inp.old_string, inp.new_string);
        } else if (typeof inp.content === 'string') {
          f.text = inp.content;
        } else if (typeof inp.file_text === 'string') {
          f.text = inp.file_text;
        }
      };
      const titleFromName = (name) => String(name).replace(/\.[^.]+$/, '').replace(/[-_]+/g, ' ')
        .replace(/\b\w/g, (ch) => ch.toUpperCase()) || 'Artifact';
      // One group per assistant turn that produced files. `budget` caps the
      // total text pulled across all scanned chats so a backfill cannot fetch
      // gigabytes.
      const budget = { total: 0 };
      const extract = (c, chatId) => {
        const out = [];
        const msgs = (c.chat_messages || []).slice().sort((a, b) => new Date(a.created_at) - new Date(b.created_at));
        let ai = -1;
        for (const x of msgs) {
          if (x.sender !== 'assistant') continue;
          ai++;
          if (!Array.isArray(x.content)) continue;
          const files = new Map();
          const publishedPaths = [];
          const publishedTitles = new Map();
          let touched = false;
          for (const p of x.content) {
            if (!p || p.type !== 'tool_use' || !p.input) continue;
            const n = String(p.name || '');
            const inp = p.input;
            if (n === 'create_file' && typeof inp.file_text === 'string' && typeof inp.path === 'string') {
              files.set(inp.path, { path: inp.path, text: inp.file_text });
              touched = true;
            } else if (/^(str_replace|edit_file|update_file|rewrite_file)$/i.test(n) && typeof inp.path === 'string' && files.has(inp.path)) {
              applyEdit(files.get(inp.path), inp);
              touched = true;
            } else if (/publish_files|present_files|^Artifact$/i.test(n)) {
              const list = Array.isArray(inp.files) ? inp.files : [];
              const title = inp.title ? String(inp.title) : '';
              for (const f of list) if (f && f.path) { publishedPaths.push(String(f.path)); if (title) publishedTitles.set(String(f.path), title); }
              if (Array.isArray(inp.file_paths)) for (const fp of inp.file_paths) if (fp) publishedPaths.push(String(fp));
              if (inp.file_path) { publishedPaths.push(String(inp.file_path)); if (title) publishedTitles.set(String(inp.file_path), title); }
              if (inp.path) { publishedPaths.push(String(inp.path)); if (title) publishedTitles.set(String(inp.path), title); }
              touched = true;
            }
          }
          if (!touched || !files.size) continue;
          const preferred = publishedPaths.filter((p) => files.has(p));
          let chosen = preferred.length ? preferred : Array.from(files.keys()).filter((p) => /^\/mnt\/user-data\/outputs\//.test(p));
          if (!chosen.length && files.size <= 8) chosen = Array.from(files.keys());
          const uniq = Array.from(new Set(chosen)).slice(0, MAX_ARTIFACTS);
          const list = [];
          for (const pth of uniq) {
            const f = files.get(pth);
            if (!f || typeof f.text !== 'string' || !f.text.trim()) continue;
            if (f.text.length > MAX_FILE || budget.total + f.text.length > MAX_TOTAL) continue;
            const name = pth.split('/').pop() || 'artifact.txt';
            const mime = mimeFor(name);
            const title = (uniq.length === 1 && publishedTitles.get(pth)) || titleFromName(name);
            budget.total += f.text.length;
            list.push({ name, title, mime, text: f.text });
          }
          if (!list.length) continue;
          const textPart = x.content.filter((p) => p && p.type === 'text' && typeof p.text === 'string').map((p) => p.text).join('\n').trim();
          out.push({ chatId, index: ai, head: textPart.slice(0, 160), artifacts: list });
        }
        return out;
      };
      const convUrl = (id) => '/api/organizations/' + org.uuid + '/chat_conversations/' + id + '?tree=True&rendering_mode=messages&render_all_tools=true';
      const groups = [];
      if (currentChatId) {
        try {
          const r = await fetch(convUrl(currentChatId), { credentials: 'include' });
          if (r.ok) groups.push(...extract(await r.json(), currentChatId));
        } catch (e) { /* fall through to recent scan */ }
      }
      if (scanRecent) {
        try {
          const lr = await fetch('/api/organizations/' + org.uuid + '/chat_conversations?limit=15', { credentials: 'include' });
          if (lr.ok) {
            const raw = await lr.json();
            const list = Array.isArray(raw) ? raw : (raw.chat_conversations || raw.conversations || []);
            const seen = new Set([String(currentChatId).toLowerCase()]);
            const others = [];
            for (const item of list) {
              const id = item && (item.uuid || item.id);
              if (!id || !/^[0-9a-f-]{36}$/i.test(String(id))) continue;
              const key = String(id).toLowerCase();
              if (seen.has(key)) continue;
              seen.add(key);
              others.push(String(id));
              if (others.length >= 14) break;
            }
            for (let i = 0; i < others.length; i += 4) {
              const batch = others.slice(i, i + 4);
              const results = await Promise.all(batch.map(async (id) => {
                try {
                  const cr = await fetch(convUrl(id), { credentials: 'include' });
                  if (!cr.ok) return [];
                  return extract(await cr.json(), id);
                } catch (e) { return []; }
              }));
              for (const gs of results) for (const g of gs) groups.push(g);
            }
          }
        } catch (e) { /* recent-chat scan is best effort */ }
      }
      return { chatId: currentChatId, groups };
    } catch (e) {
      return { chatId: '', groups: [], error: String((e && e.message) || e) };
    }
  })();
}

async function fetchArtifacts(port, target, opts = {}) {
  const r = await cdp.evalInPage(port, target, js(artifactsFn, !!opts.scanRecent));
  if (!r || !Array.isArray(r.groups)) return { chatId: '', groups: [] };
  return r;
}

async function getAccountInfo(port, target) {
  try {
    return await cdp.evalInPage(port, target, js(accountInfoFn));
  } catch {
    return null;
  }
}

async function waitReady(port, target, timeoutMs = 25000) {
  const deadline = Date.now() + timeoutMs;
  let last = null;
  while (Date.now() < deadline) {
    try {
      last = await cdp.evalInPage(port, target, js(readyFn));
      if (last && last.ready) return last;
      if (last && last.reason === 'login') return last;
    } catch { /* page navigating */ }
    await cdp.sleep(350);
  }
  return last || { ready: false, reason: 'timeout' };
}

/** Open a fresh chat in this browser and wait until the composer is usable. */
async function gotoNewChat(port, target) {
  // Mark the old document so waitReady cannot mistake the composer on the
  // previous page for the freshly navigated one.
  try {
    await cdp.evalInPage(port, target, 'window.__casNav = 1').catch(() => {});
  } catch { /* ignore */ }
  await cdp.send(port, target, 'Page.navigate', { url: CLAUDE_URL });
  const commitBy = Date.now() + 12000;
  while (Date.now() < commitBy) {
    await cdp.sleep(150);
    const done = await cdp.evalInPage(port, target, 'window.__casNav ? 0 : (document.readyState === "complete" ? 2 : 1)').catch(() => 0);
    if (done === 2) break;
  }
  return waitReady(port, target, 25000);
}

/**
 * Hand local files (photos, videos, PDFs, anything) to claude.ai's composer by
 * setting them on its hidden <input type=file> through CDP. claude.ai uploads
 * them itself and shows a chip per file above the input; we wait until every
 * chip has finished uploading (or report the error toast Claude shows).
 */
async function uploadFiles(port, target, files, { onProgress, timeoutMs, abort } = {}) {
  const list = (Array.isArray(files) ? files : []).filter(Boolean);
  if (!list.length) return { ok: true };
  const total = list.length;
  const baseNames = list.map((f) => String(f).split(/[\\/]/).pop());
  const st0 = await cdp.evalInPage(port, target, js(uploadStateFn, baseNames)).catch(() => null);
  if (!st0) return { ok: false, reason: 'could not read the composer' };
  const base = st0.chips.length;

  let objectId = null;
  for (let i = 0; i < 12 && !objectId; i++) {
    try {
      // Scope the fallback to the composer so an unrelated hidden file input
      // elsewhere on the page (e.g. a dialog) is not picked.
      const r = await cdp.send(port, target, 'Runtime.evaluate', {
        expression: `(function(){
          var byId = document.querySelector('input[data-testid="file-upload"]');
          if (byId) return byId;
          var inputs = Array.prototype.slice.call(document.querySelectorAll('input[type="file"]'));
          var comp = document.querySelector('div[contenteditable="true"].ProseMirror, div[contenteditable="true"], [data-testid="chat-input"]');
          var root = comp ? (comp.closest('form') || comp.parentElement) : null;
          for (var i = 0; i < inputs.length; i++) {
            if (root && root.contains(inputs[i])) return inputs[i];
          }
          return null;
        })()`,
        objectGroup: 'cas-upload',
      });
      objectId = r && r.result && r.result.objectId;
    } catch { /* page navigating */ }
    if (!objectId) await cdp.sleep(300);
  }
  if (!objectId) return { ok: false, reason: 'file upload control not found on the Claude page' };

  try {
    await cdp.send(port, target, 'DOM.setFileInputFiles', { files: list, objectId });
  } catch (e) {
    return { ok: false, reason: 'could not hand the files to Claude: ' + e.message };
  }

  const deadline = Date.now() + (timeoutMs || 300000);
  let idleSince = 0;
  let settledAt = 0;
  let lastAdded = -1;
  let last = { done: 0, total };
  while (Date.now() < deadline) {
    if (abort && abort.aborted) return { ok: false, aborted: true, reason: 'stopped' };
    await cdp.sleep(500);
    let st = null;
    try { st = await cdp.evalInPage(port, target, js(uploadStateFn, baseNames)); } catch { continue; }
    if (!st) continue;
    if (st.error) return { ok: false, reason: 'Claude rejected the attachment: ' + st.error };
    const added = Math.max(0, st.chips.length - base);
    if (added !== lastAdded) { lastAdded = added; idleSince = 0; }
    const done = Math.max(0, Math.min(total, added - st.uploading));
    if (done !== last.done && onProgress) { last = { done, total }; try { onProgress(last); } catch { /* ignore */ } }
    const allDone = added >= total && st.uploading === 0;
    if (allDone) {
      // Hold briefly to make sure no chip flips back or an error toast lands.
      if (!settledAt) settledAt = Date.now();
      else if (Date.now() - settledAt > 650) {
        if (onProgress) { try { onProgress({ done: total, total }); } catch { /* ignore */ } }
        return { ok: true };
      }
      continue;
    }
    settledAt = 0;
    // Chips never appeared (or only some did) with nothing uploading: Claude likely
    // refused the file silently. Give it a few seconds before calling it.
    if (st.uploading === 0 && added < total) {
      if (!idleSince) idleSince = Date.now();
      else if (Date.now() - idleSince > 8000) {
        return { ok: false, reason: `Claude did not accept ${total - added} of the ${total} file(s)` };
      }
    } else {
      idleSince = 0;
    }
  }
  return { ok: false, reason: 'timed out waiting for Claude to finish uploading the files' };
}

/**
 * Upload any files, type a message into the Claude composer and submit it.
 * Returns { ok, reason, before } where `before` is the chat stats snapshot taken
 * right before submitting (use it for streamReply). `text` may be empty when
 * files are attached.
 */
async function typeAndSubmit(port, target, text, opts = {}) {
  const files = Array.isArray(opts.files) ? opts.files.filter(Boolean) : [];
  const stop = () => !!(opts.abort && opts.abort.aborted);
  if (stop()) return { ok: false, aborted: true, reason: 'stopped' };
  const rd = await waitReady(port, target, 15000);
  if (stop()) return { ok: false, aborted: true, reason: 'stopped' };
  if (!rd || !rd.ready) return { ok: false, reason: rd && rd.reason === 'login' ? 'sign-in required' : 'composer not ready' };

  if (files.length) {
    const up = await uploadFiles(port, target, files, { onProgress: opts.onProgress, abort: opts.abort });
    if (!up.ok) return { ok: false, aborted: !!up.aborted, reason: up.reason };
  }
  if (stop()) return { ok: false, aborted: true, reason: 'stopped' };

  const body = typeof text === 'string' ? text : '';
  const focus = await cdp.evalInPage(port, target, js(focusComposerFn));
  if (!focus || !focus.ok) return { ok: false, reason: 'composer not found' };

  if (body.length) {
    await cdp.send(port, target, 'Input.insertText', { text: body });
    await cdp.sleep(450);
    // Exact normalized length (allows 1 char of drift, never a truncated paste).
    const wantLen = body.replace(/\s+/g, ' ').trim().length;
    const gotAll = (len) => len > 0 && Math.abs(len - wantLen) <= 1;
    let len = await cdp.evalInPage(port, target, js(composerLengthFn));
    if (!gotAll(len)) {
      // Fallback for editors that ignore Input.insertText.
      await cdp.evalInPage(port, target, js(execInsertFn, body));
      await cdp.sleep(450);
      len = await cdp.evalInPage(port, target, js(composerLengthFn));
    }
    if (!gotAll(len)) return { ok: false, reason: 'could not type into composer' };
  } else if (!files.length) {
    return { ok: false, reason: 'empty message' };
  }
  await cdp.sleep(250);
  if (stop()) return { ok: false, aborted: true, reason: 'stopped' };

  const before = await cdp.evalInPage(port, target, js(chatStatsFn));
  const sent = async (waitMs) => {
    const deadline = Date.now() + waitMs;
    while (Date.now() < deadline) {
      if (stop()) return false;
      await cdp.sleep(400);
      let st;
      try { st = await cdp.evalInPage(port, target, js(chatStatsFn)); } catch { continue; }
      if (!st) continue;
      if (st.composerLen === 0 && (st.userCount > before.userCount || st.assistantCount > before.assistantCount)) return true;
      if (st.composerLen === 0 && st.path !== before.path && /\/chat\//.test(st.path)) return true;
    }
    return false;
  };

  // Preferred: click the real Send button (keyboard events injected over CDP are
  // ignored by some Chrome builds unless the window is the foreground window).
  let how = await cdp.evalInPage(port, target, js(clickSendFn));
  if (!how) {
    await cdp.evalInPage(port, target, js(pressEnterFn));
    how = 'enter';
  }
  if (await sent(7000)) return { ok: true, method: how, before };

  // Retry with the other method.
  if (how !== 'enter') {
    const okEnter = await cdp.evalInPage(port, target, js(pressEnterFn));
    if (okEnter && (await sent(6000))) return { ok: true, method: 'enter', before };
  } else {
    const how2 = await cdp.evalInPage(port, target, js(clickSendFn));
    if (how2 && (await sent(6000))) return { ok: true, method: how2, before };
  }
  if (stop()) return { ok: false, aborted: true, reason: 'stopped' };
  return { ok: false, reason: 'message did not send' };
}

/**
 * True when a scraped assistant bubble is actually a usage-limit / expired
 * notice rather than an answer. Claude sometimes renders these inside the
 * transcript, where detect() deliberately ignores them.
 */
const EXPIRED_TEXT_RE = /(login expired|session expired|re-?authenticate your anthropic profile|run \/login to sign in)/i;
function isLimitText(text) {
  const t = String(text || '').trim();
  if (!t || t.length >= 400) return false;
  return handoff.isLimitNoise(t) || EXPIRED_TEXT_RE.test(t);
}

/**
 * Poll the page while Claude answers. Calls onUpdate(text, streaming) as the reply grows.
 * Returns { ok, text } or { ok:false, limited:true, detection } when a usage limit /
 * expired session shows up instead of an answer.
 */
async function streamReply(port, target, before, { onUpdate, timeoutMs = 300000, headers = {} } = {}) {
  const start = Date.now();
  let lastText = '';
  let lastChange = Date.now();
  let sawReply = false;
  let lastEmit = 0;
  let limitCheckAt = 0;
  let emptySince = 0;
  let connFails = 0;
  let missingSince = 0;
  let hardLimitAt = 0;
  // Final read used when the user stops mid-poll, so the captured reply keeps
  // whatever had arrived since the last 300 ms tick.
  const grab = async () => {
    try {
      const st = await cdp.evalInPage(port, target, js(chatStateFn));
      if (st && st.assistantCount > before.assistantCount && typeof st.text === 'string') return st.text;
    } catch { /* ignore */ }
    return lastText;
  };

  while (Date.now() - start < timeoutMs) {
    if (headers.aborted) return { ok: false, aborted: true, text: await grab() };
    await cdp.sleep(300);

    let st;
    try {
      st = await cdp.evalInPage(port, target, js(chatStateFn));
      connFails = 0;
    } catch (e) {
      const msg = String((e && e.message) || '');
      // Every consecutive eval failure counts — a page exception must not spin
      // silently until the 5-minute timeout.
      connFails += 1;
      if (connFails >= 5 && Date.now() - lastChange > 8500) {
        return { ok: false, reason: 'disconnected', text: lastText, sawReply, error: msg };
      }
      continue;
    }
    if (!st) {
      if (!missingSince) missingSince = Date.now();
      if (Date.now() - missingSince > 9000) return { ok: false, reason: 'disconnected', text: lastText, sawReply };
      continue;
    }
    missingSince = 0;

    // Only trust a bubble that appeared after the send snapshot.
    if (st.assistantCount > before.assistantCount) {
      if (st.text !== lastText) {
        lastText = st.text;
        lastChange = Date.now();
        sawReply = true;
        if (onUpdate && Date.now() - lastEmit > 140) {
          lastEmit = Date.now();
          onUpdate(lastText, true);
        }
      }
    }

    if (sawReply && !st.streaming && Date.now() - lastChange > 1100 && lastText) {
      // On the current claude.ai layout the action bar only appears once the whole
      // turn is finished. If it hasn't shown up yet, give tool phases a little
      // longer before accepting the text (older layouts have no action bar).
      const idle = Date.now() - lastChange;
      if (!st.isNewLayout || st.hasActions || idle > 5000) {
        if (st.isNewLayout && !st.hasActions) {
          // Accepted only after the grace period: make sure a limit/login screen
          // didn't just remove the bubble and leave a partial answer behind.
          let det = null;
          try { det = await detect(port, target); } catch { /* ignore */ }
          if (headers.aborted) return { ok: false, aborted: true, text: await grab() };
          if (det && (det.state === 'limited' || det.state === 'expired' || det.state === 'login')) {
            return { ok: false, limited: true, detection: det, reason: det.state, text: lastText, sawReply };
          }
        }
        if (headers.aborted) return { ok: false, aborted: true, text: await grab() };
        // Only a real banner (detect) marks the account limited — never the
        // wording of the assistant's own answer.
        if (onUpdate) onUpdate(lastText, false);
        return { ok: true, text: lastText };
      }
    }

    // No answer started yet: check for limit / expired banners, and fail fast on
    // a send that created no bubble or an empty finished bubble.
    if (!sawReply && Date.now() - start > 2500) {
      if (!st.streaming && Date.now() - limitCheckAt > 2500) {
        limitCheckAt = Date.now();
        let det = null;
        try { det = await detect(port, target); } catch { /* ignore */ }
        if (headers.aborted) return { ok: false, aborted: true, text: await grab() };
        if (det && (det.state === 'limited' || det.state === 'expired' || det.state === 'login')) {
          return { ok: false, limited: true, detection: det, reason: det.state };
        }
      }
      if (!st.streaming && !st.text) {
        if (!emptySince) emptySince = Date.now();
        else if (Date.now() - emptySince > 15000) return { ok: false, reason: 'empty reply' };
      } else {
        emptySince = 0;
      }
    }

    // While streaming, watch rarely for a hard limit screen taking over the page.
    if (sawReply && st.streaming && Date.now() - start > 4000 && Date.now() - hardLimitAt > 3500) {
      hardLimitAt = Date.now();
      let det = null;
      try { det = await detect(port, target); } catch { /* ignore */ }
      if (headers.aborted) return { ok: false, aborted: true, text: await grab() };
      if (det && (det.state === 'limited' || det.state === 'expired' || det.state === 'login')) {
        if (det.text && det.text.length < 4000) {
          const block = det.text.split(' | ').find((x) => /limit|reset|usage|out of|upgrade|expired/i.test(x));
          if (block && block.length <= 360) det.detail = block.trim();
        }
        return { ok: false, limited: true, detection: det, reason: det.state, text: lastText, sawReply };
      }
    }
  }
  return { ok: false, reason: 'timeout', text: lastText };
}

async function applyPreferences(port,target,model,effort) {
  if(model==="default" && effort==="default") return {ok:true};
  try { return await cdp.evalInPage(port,target,js(async function selectClaudePreferences(model,effort) {
  const pause=()=>new Promise(r=>setTimeout(r,350));
  const visible=e=>!!(e && e.getBoundingClientRect().width && e.getBoundingClientRect().height);
  const controls=()=>Array.from(document.querySelectorAll('button,[role="menuitem"],[role="menuitemradio"],[role="option"]')).filter(visible);
  const label=e=>((e.innerText||'')+' '+(e.getAttribute('aria-label')||'')).trim();
  const isSep=ch=>!ch||/[\s·:(–—-]/.test(ch);
  // Label boundary: punctuation/space separates the value; "." does not, so
  // "Opus 5" never matches "Opus 5.5"/"Opus 5.6"; an uppercase word start after
  // the value covers concatenated option labels like "LowQuick answers".
  const startsWith=(text,value)=>{
    const t=String(text||'').trim(), v=String(value||'');
    if(t.length<v.length || t.slice(0,v.length).toLowerCase()!==v.toLowerCase()) return false;
    const n=t.charAt(v.length);
    return isSep(n) || /[A-Z]/.test(n);
  };
  const hasToken=(text,value)=>{
    const t=String(text||''), v=String(value||'').toLowerCase();
    if(!v) return false;
    let from=0;
    for(;;){
      const i=t.toLowerCase().indexOf(v,from);
      if(i<0) return false;
      const before=i===0?' ':t.charAt(i-1), after=t.charAt(i+v.length);
      if(isSep(before) && (isSep(after) || /[A-Z]/.test(after))) return true;
      from=i+1;
    }
  };
  const menuRoots=()=>Array.from(document.querySelectorAll('[role="menu"],[role="listbox"],[data-radix-menu-content],[data-radix-popper-content-wrapper]')).filter(visible);
  // Prefer options inside an open menu/listbox; only fall back to the whole page
  // when no open layer yields a match.
  const findOption=(match,exclude)=>{
    const roots=menuRoots();
    for(let i=roots.length-1;i>=0;i--){
      const o=Array.from(roots[i].querySelectorAll('button,[role="menuitem"],[role="menuitemradio"],[role="option"]')).filter(visible).find(e=>e!==exclude && match(e));
      if(o) return o;
    }
    return controls().find(e=>e!==exclude && match(e));
  };
  const closeOn=el=>{ if(el) el.dispatchEvent(new KeyboardEvent('keydown',{key:'Escape',code:'Escape',keyCode:27,which:27,bubbles:true,cancelable:true})); };
  const opener=()=>controls().find(e=>/model.selector|model.picker|model-selector/i.test(e.getAttribute('data-testid')||'')) ||
    controls().find(e=>/(Sonnet|Opus|Haiku|Fable)/i.test(label(e)) && !e.closest('[role="menu"]') && label(e).length<100);
  const menuItems=()=>{
    const roots=menuRoots();
    for(let i=roots.length-1;i>=0;i--){
      const items=Array.from(roots[i].querySelectorAll('button,[role="menuitem"],[role="menuitemradio"],[role="option"]')).filter(visible);
      if(items.length) return items;
    }
    return [];
  };
  let tapped=null, menuOpen=false;
  const openMenu=async()=>{
    if(menuRoots().length){ menuOpen=true; return true; }
    const b=opener(); if(!b) return false;
    b.click(); tapped=b; menuOpen=true; await pause();
    return menuRoots().length>0;
  };
  const closeMenu=async()=>{
    if(!menuOpen) return;
    closeOn(opener() || tapped); await pause(); menuOpen=false;
  };
  try {
    if(model!=='default') {
      const b=opener(); if(!b) return {ok:false,reason:'Claude model selector unavailable'};
      if(!hasToken(label(b),model)) {
        if(!(await openMenu())) return {ok:false,reason:'Claude model selector unavailable'};
        // Exact version match: "Opus 5" must not pick "Opus 5.5"/"Opus 5.6".
        const option=findOption(e=>startsWith(label(e),model),b);
        if(!option) return {ok:false,reason:'Requested model unavailable in Claude'};
        option.click(); await pause();
        menuOpen=menuRoots().length>0;
        if(menuOpen){ await closeMenu(); }
      }
    }
    if(effort!=='default') {
      const b=opener(); if(!b) return {ok:false,reason:'Claude effort control unavailable for this model or account'};
      if(!(await openMenu())) return {ok:false,reason:'Claude effort control unavailable for this model or account'};
      // The model menu's "Effort <current>" row opens the effort submenu. Scope
      // the lookup to open menus so a chat titled "... effort ..." cannot match
      // its title menu button by aria-label.
      const eff=menuItems().find(e=>/^effort\b/i.test(label(e)));
      if(!eff) return {ok:false,reason:'Claude effort control unavailable for this model or account'};
      eff.click(); await pause();
      menuOpen=menuRoots().length>0;
      const opt=findOption(e=>startsWith(label(e),effort),eff);
      if(!opt) return {ok:false,reason:'Requested effort unavailable in Claude'};
      opt.click(); await pause();
      menuOpen=menuRoots().length>0;
    }
    return {ok:true};
  } finally {
    if(menuOpen) closeOn(opener() || tapped);
  }
},model,effort)); } catch(e) { return {ok:false,reason:e.message}; }
}
async function stopGenerating(port, target) {
  try { return await cdp.evalInPage(port, target, js(clickStopFn)); } catch { return false; }
}

module.exports = {
  CLAUDE_URL, findClaudeTarget, detect, scrapeTranscript, fetchArtifacts, getAccountInfo,
  waitReady, gotoNewChat, typeAndSubmit, uploadFiles, streamReply, stopGenerating, applyPreferences,
};
