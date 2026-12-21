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
  if (/claude\.(ai|com)\/(login|signin|oauth|magic-link)|accounts\.google\.com|auth\.anthropic\.com/i.test(href)) {
    return { state: 'login', detail: 'Sign-in required', url: href, text: '' };
  }

  const LIMIT_RE = /(you(?:'ve| have)?\s*(?:reached|hit)\s+(?:your|the)\s+(?:usage |message |daily |weekly |5-hour |session |free )?limit|you(?:'re| are)\s+out of (?:extra )?usage|(?:usage|message|rate) limit reached|limit reached[\s·\-–—]+resets?|you have reached your limit|claude ai usage limit reached|out of extra usage|you've hit your limit|you(?:'ve| have) reached your limit|limit will reset|resets? (?:at|in)\s+\d|upgrade to (?:keep chatting|continue|send more)|free messages? (?:will )?return|keep chatting with claude (?:pro|max))/i;
  const EXPIRED_RE = /(login expired|session expired|re-?authenticate your anthropic profile|run \/login to sign in)/i;
  const SKIP_SEL = '[data-testid="user-message"], .font-claude-message, [data-testid="assistant-message"], [data-testid="chat-message"], [data-is-streaming], [data-cds="AssistantMessage"], [data-cds="UserMessage"], article[data-perf-row]:not([data-perf-row="human"])';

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
      if (parent.closest('[data-testid="sidebar"], nav, aside')) continue; // chat titles, nav chrome
      if (parent.closest('script, style, noscript')) continue;
      if (!isVisible(parent)) continue;
      const block = parent.closest('[role="dialog"], [role="alert"], [role="alertdialog"], [data-testid], div, section') || parent;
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
  if (EXPIRED_RE.test(bodyText.slice(0, 20000))) {
    return { state: 'expired', detail: 'Login expired', url: href, text: 'Login expired' };
  }
  // Logged-out landing / sign-in screen even if the host isn't claude.ai.
  // Logged-out landing / sign-in screen even if the host isn't claude.ai.
  const composer = document.querySelector('div[contenteditable="true"], textarea, [data-testid="chat-input"]');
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
  if (/claude\.(ai|com)\/(login|signin|oauth|magic-link)|accounts\.google\.com|auth\.anthropic\.com/i.test(href)) return { ready: false, reason: 'login', url: href };
  const el = composerFn();
  if (!el) return { ready: false, reason: 'no-composer', url: href };
  return { ready: true, url: href, path: location.pathname };
  function composerFn() {
    return (
      document.querySelector('div[contenteditable="true"].ProseMirror') ||
      document.querySelector('div[contenteditable="true"]') ||
      document.querySelector('[data-testid="chat-input"]')
    );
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

    const nodes = document.querySelectorAll('[data-testid="user-message"], [data-testid="assistant-message"], .font-claude-message');
    const out = [];
    const seen = new Set();
    nodes.forEach((n) => {
      if (seen.has(n)) return;
      seen.add(n);
      if (n.matches('.font-claude-message') && n.closest('[data-testid="assistant-message"], [data-testid="chat-message"]')) return;
      const role = n.matches('[data-testid="user-message"]') ? 'user' : 'assistant';
      const text = (n.innerText || '').trim();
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
  return (el.innerText || el.value || '').trim().length;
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
function uploadStateFn() {
  const outsideTranscript = (e) => !e.closest('[data-testid="user-message"], [data-testid="assistant-message"], .font-claude-message, article[data-transcript-row="true"], [data-testid="transcript-list"]');
  const chips = Array.from(document.querySelectorAll('[data-testid="file-thumbnail"]')).filter(outsideTranscript);
  const chipTexts = chips.map((e) => (e.innerText || '').replace(/\s+/g, ' ').trim());
  const uploading = chipTexts.filter((t) => /uploading|processing|\d+%/i.test(t)).length;
  const errRe = /(upload failed|couldn'?t upload|could not upload|failed to upload|unable to upload|file (?:is )?too large|file exceeds|exceeds (?:the )?(?:size )?limit|maximum file size|unsupported file|file type (?:is )?not supported|invalid file type|too many files|size limit)/i;
  let error = '';
  for (const el of document.querySelectorAll('[role="alert"], [role="status"], [role="dialog"], [aria-live]')) {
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

const js = (fn, ...args) => `(${fn.toString()})(${args.map((a) => JSON.stringify(a)).join(',')})`;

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
  await cdp.send(port, target, 'Page.navigate', { url: CLAUDE_URL });
  await cdp.sleep(600);
  return waitReady(port, target, 25000);
}

/**
 * Hand local files (photos, videos, PDFs, anything) to claude.ai's composer by
 * setting them on its hidden <input type=file> through CDP. claude.ai uploads
 * them itself and shows a chip per file above the input; we wait until every
 * chip has finished uploading (or report the error toast Claude shows).
 */
async function uploadFiles(port, target, files, { onProgress, timeoutMs } = {}) {
  const list = (Array.isArray(files) ? files : []).filter(Boolean);
  if (!list.length) return { ok: true };
  const total = list.length;
  const st0 = await cdp.evalInPage(port, target, js(uploadStateFn)).catch(() => null);
  if (!st0) return { ok: false, reason: 'could not read the composer' };
  const base = st0.chips.length;

  let objectId = null;
  for (let i = 0; i < 12 && !objectId; i++) {
    try {
      const r = await cdp.send(port, target, 'Runtime.evaluate', {
        expression: `document.querySelector('input[data-testid="file-upload"]') || document.querySelector('input[type="file"]')`,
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
  let last = { done: 0, total };
  while (Date.now() < deadline) {
    await cdp.sleep(500);
    let st = null;
    try { st = await cdp.evalInPage(port, target, js(uploadStateFn)); } catch { continue; }
    if (!st) continue;
    if (st.error) return { ok: false, reason: 'Claude rejected the attachment: ' + st.error };
    const added = Math.max(0, st.chips.length - base);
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
      else if (Date.now() - idleSince > 8000 && Date.now() - idleSince < 20000) {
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
  const rd = await waitReady(port, target, 15000);
  if (!rd || !rd.ready) return { ok: false, reason: rd && rd.reason === 'login' ? 'sign-in required' : 'composer not ready' };

  if (files.length) {
    const up = await uploadFiles(port, target, files, { onProgress: opts.onProgress });
    if (!up.ok) return { ok: false, reason: up.reason };
  }

  const body = typeof text === 'string' ? text : '';
  const focus = await cdp.evalInPage(port, target, js(focusComposerFn));
  if (!focus || !focus.ok) return { ok: false, reason: 'composer not found' };

  if (body.length) {
    await cdp.send(port, target, 'Input.insertText', { text: body });
    await cdp.sleep(450);
    const tol = Math.max(10, Math.min(60, Math.floor(body.length * 0.01)));
    const gotAll = (len) => len > 0 && len >= body.length - tol;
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

  const before = await cdp.evalInPage(port, target, js(chatStatsFn));
  const sent = async (waitMs) => {
    const deadline = Date.now() + waitMs;
    while (Date.now() < deadline) {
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

  while (Date.now() - start < timeoutMs) {
    if (headers.aborted) return { ok: false, aborted: true, text: lastText };
    await cdp.sleep(300);

    let st;
    try {
      st = await cdp.evalInPage(port, target, js(chatStateFn));
      connFails = 0;
    } catch (e) {
      const msg = String((e && e.message) || '');
      // A closed/navigated tab or a dead browser is not "still waiting".
      if (/CDP|websocket|socket|ECONN|Target|No target|Session|context|navigated|closed/i.test(msg)) connFails += 1;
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
      // A new empty bubble that finishes without any answer text (error / stopped).
      if (!sawReply && !st.streaming && !st.text) {
        if (!emptySince) emptySince = Date.now();
        else if (Date.now() - emptySince > 15000) return { ok: false, reason: 'empty reply' };
      } else {
        emptySince = 0;
      }
    }

    if (sawReply && !st.streaming && Date.now() - lastChange > 1100) {
      // On the current claude.ai layout the action bar only appears once the whole
      // turn is finished. If it hasn't shown up yet, give tool phases a little
      // longer before accepting the text (older layouts have no action bar).
      const idle = Date.now() - lastChange;
      if (!st.isNewLayout || st.hasActions || idle > 5000) {
        if (isLimitText(lastText)) {
          let det = null;
          try { det = await detect(port, target); } catch { /* ignore */ }
          if (!det || det.state === 'ok' || det.state === 'unknown') {
            det = {
              state: EXPIRED_TEXT_RE.test(lastText) ? 'expired' : 'limited',
              detail: lastText.slice(0, 300),
              text: lastText,
              url: target.url,
            };
          }
          return { ok: false, limited: true, detection: det, reason: det.state, text: lastText, sawReply };
        }
        if (onUpdate) onUpdate(lastText, false);
        return { ok: true, text: lastText };
      }
    }

    // No answer started: check for limit / expired banners (rate limited, etc.)
    if (!sawReply && !st.streaming && Date.now() - start > 2500 && Date.now() - limitCheckAt > 2500) {
      limitCheckAt = Date.now();
      let det = null;
      try { det = await detect(port, target); } catch { /* ignore */ }
      if (det && (det.state === 'limited' || det.state === 'expired' || det.state === 'login')) {
        return { ok: false, limited: true, detection: det, reason: det.state };
      }
    }

    // While streaming, watch rarely for a hard limit screen taking over the page.
    if (sawReply && st.streaming && Date.now() - start > 4000 && Date.now() - hardLimitAt > 3500) {
      hardLimitAt = Date.now();
      let det = null;
      try { det = await detect(port, target); } catch { /* ignore */ }
      if (det && (det.state === 'limited' || det.state === 'expired' || det.state === 'login')) {
        if (det.text && det.text.length < 4000) {
          const block = det.text.split(' | ').find((x) => /limit|reset|usage|out of|upgrade|expired/i.test(x));
          if (block && block.length <= 360) det.detail = block.trim();
        }
        return { ok: false, limited: true, detection: det, reason: det.state, text: lastText, sawReply };
      }
    }
  }
  if (isLimitText(lastText)) {
    let det = null;
    try { det = await detect(port, target); } catch { /* ignore */ }
    if (!det || det.state === 'ok' || det.state === 'unknown') {
      det = {
        state: EXPIRED_TEXT_RE.test(lastText) ? 'expired' : 'limited',
        detail: lastText.slice(0, 300),
        text: lastText,
        url: target.url,
      };
    }
    return { ok: false, limited: true, detection: det, reason: det.state, text: lastText, sawReply };
  }
  return { ok: false, reason: 'timeout', text: lastText };
}

async function applyPreferences(port,target,model,effort) {
  if(model==="default" && effort==="default") return {ok:true};
  try { return await cdp.evalInPage(port,target,js(async function selectClaudePreferences(model,effort) {
  const pause=()=>new Promise(r=>setTimeout(r,350));
  const visible=e=>!!(e && e.getBoundingClientRect().width && e.getBoundingClientRect().height);
  const controls=()=>Array.from(document.querySelectorAll('button,[role="menuitem"],[role="menuitemradio"],[role="option"]')).filter(visible);
  const label=e=>(e.innerText+' '+(e.getAttribute('aria-label')||'')).trim();
  const opener=()=>controls().find(e=>/model.selector|model.picker|model-selector/i.test(e.getAttribute('data-testid')||'')) ||
    controls().find(e=>/\b(Sonnet|Opus|Haiku)\b/i.test(label(e)) && !e.closest('[role="menu"]') && label(e).length<100);
  if(model!=='default') {
    let b=opener(); if(!b) return {ok:false,reason:'Claude model selector unavailable'};
    if(!new RegExp(model,'i').test(label(b))) {
      b.click(); await pause();
      const option=controls().find(e=>new RegExp('^'+model+'\\b','i').test(label(e)) && e!==b);
      if(!option) {document.dispatchEvent(new KeyboardEvent('keydown',{key:'Escape',bubbles:true})); return {ok:false,reason:'Requested model unavailable in Claude'};}
      option.click(); await pause();
    }
  }
  if(effort!=='default') {
    const direct=()=>controls().find(e=>/effort/i.test((e.getAttribute('data-testid')||'')+' '+(e.getAttribute('aria-label')||'')));
    let b=direct();
    if(!b) { const m=opener(); if(m) {m.click(); await pause(); b=direct() || controls().find(e=>/^effort\b/i.test(label(e)));} }
    if(!b) return {ok:false,reason:'Claude effort control unavailable for this model or account'};
    b.click(); await pause();
    const opt=controls().find(e=>new RegExp('^'+effort+'(?:\\s|$)','i').test(label(e)) && e!==b);
    if(!opt) return {ok:false,reason:'Requested effort unavailable in Claude'};
    opt.click(); await pause();
  }
  return {ok:true};
},model,effort)); } catch(e) { return {ok:false,reason:e.message}; }
}
async function stopGenerating(port, target) {
  try { return await cdp.evalInPage(port, target, js(clickStopFn)); } catch { return false; }
}

module.exports = {
  CLAUDE_URL, findClaudeTarget, detect, scrapeTranscript, getAccountInfo,
  waitReady, gotoNewChat, typeAndSubmit, uploadFiles, streamReply, stopGenerating, applyPreferences,
};
