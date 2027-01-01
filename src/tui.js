'use strict';
// Claude Switcher — terminal interface (the `cas` command).
//
// A full-screen chat client that attaches to the local Claude Switcher
// server, so the terminal and the app window share the same accounts, chat
// history and live state. It paints its own dark room (24-bit colour, rounded
// panels, live spinner) and stays usable over a plain pipe (--plain mode).
//
//   node src/tui.js                 interactive terminal UI
//   node src/tui.js --plain         line mode (also used automatically for pipes)
//   node src/tui.js --snapshot ...  render one frame and exit (tests, screenshots)
//
// Protocol notes: the launcher (cas.exe) proxies the console in raw mode and
// forwards resizes as an OSC escape: ESC ] 9999 ; <cols> ; <rows> BEL.
// Tests require() this file; keep the exported helpers pure.

const http = require('http');
const os = require('os');

const APP_PORT = Number(process.env.SWITCHER_PORT) || 8787;
// Kept in step with package.json by test/tui-check.js.
const TUI_VERSION = '2.4.6';
const TUI_VERSION_NUM = 28;
// The star cycle is the Claude Code-flavoured default; ASCII stays available.
// CAS_ASCII=1 (or --ascii-spinner) for the classic | / - \ fallback.
const SPIN = /^(1|true|yes)$/i.test(process.env.CAS_ASCII || '') ? ['|', '/', '-', '\\'] : ['·', '✢', '✳', '✶', '✻', '✽'];

/* ════════════════════════════════════════════════════════════════════════════
 *  Palette
 * ════════════════════════════════════════════════════════════════════════════ */
// Warm charcoal room, cream ink, Claude coral. Every colour pair keeps >= 4.5:1
// on bg/panel so dim copy and status chips stay readable in Windows Terminal.
const P = {
  bg: '#1a1714', panel: '#201c18', raised: '#27221d', well: '#14110f',
  border: '#3a322b', borderHi: '#5a4c40',
  text: '#e8e1d6', bright: '#fff8ee', dim: '#b5a898', faint: '#8f8272',
  accent: '#d97757', accent2: '#f0b188', accentDim: '#a85c42',
  green: '#7fcf8e', amber: '#e8b86a', red: '#f0806e', blue: '#7fb8e6', code: '#e6c19a',
  onAccent: '#1b0f08',
  bannerDone: '#1b2a1e', bannerInfo: '#262018', bannerWarn: '#302518', bannerErr: '#321c18',
  bubble: '#241e19', codeBg: '#191512', selBg: '#342b22',
};
// Final fallback base for emitRow: every cell in a colour frame gets an explicit
// background, so a bare RESET never exposes the terminal's default (black) fill.
const BG_BASE = { bg: P.bg };

/* ════════════════════════════════════════════════════════════════════════════
 *  Style engine — styled runs → ANSI. Runs are plain { t, s } objects; every
 *  frame row is a run array exactly `cols` wide, so rows can be emitted,
 *  diffed and overlaid without measuring ANSI escapes.
 * ════════════════════════════════════════════════════════════════════════════ */
let COLOR = !process.env.NO_COLOR;
const RESET = '\x1b[0m';

const RGB = Object.create(null);
function rgb(hex) {
  let v = RGB[hex];
  if (!v) { const n = parseInt(hex.slice(1), 16); v = RGB[hex] = [(n >> 16) & 255, (n >> 8) & 255, n & 255]; }
  return v;
}
function mix(a, b, f) {
  const x = rgb(a), y = rgb(b); f = Math.max(0, Math.min(1, f));
  const c = [0, 1, 2].map((i) => Math.round(x[i] + (y[i] - x[i]) * f));
  return '#' + c.map((n) => n.toString(16).padStart(2, '0')).join('');
}

function styleKey(s) {
  if (!s) return '';
  const fg = s.fg || '', bg = s.bg || '';
  return (COLOR ? fg + '|' + bg : '|') + '|' + (s.b ? 1 : 0) + (s.d ? 1 : 0) + (s.i ? 1 : 0) + (s.u ? 1 : 0) + (s.r ? 1 : 0);
}
// Keyed by the style's actual properties (not object identity): per-frame style
// objects are short-lived, so an identity-keyed cache leaked an entry per run,
// forever. The signature cache stays small and bounded.
const SGR_CACHE = new Map();
function sgr(s) {
  if (!s) return RESET;
  const key = styleKey(s);
  let v = SGR_CACHE.get(key);
  if (v !== undefined) return v;
  const codes = [];
  if (COLOR) {
    if (s.fg) { const c = rgb(s.fg); codes.push(`38;2;${c[0]};${c[1]};${c[2]}`); }
    if (s.bg) { const c = rgb(s.bg); codes.push(`48;2;${c[0]};${c[1]};${c[2]}`); }
  }
  if (s.b) codes.push('1');
  if (s.d) codes.push('2');
  if (s.i) codes.push('3');
  if (s.u) codes.push('4');
  if (s.r) codes.push('7');
  v = codes.length ? `\x1b[0;${codes.join(';')}m` : RESET;
  if (SGR_CACHE.size > 4096) SGR_CACHE.clear();
  SGR_CACHE.set(key, v);
  return v;
}
/** Emit one fully-styled row of runs to a string. */
function emitRow(runs) {
  let out = '', curKey = '\u0000', curSgr = '';
  for (const r of runs) {
    if (!r.t) continue;
    // Padding, clipped ellipses and blank rows arrive with s:null (or fg-only).
    // Fill their background from the frame base so the terminal's own black
    // never shows through between panels.
    const s = !r.s ? BG_BASE : (r.s.bg ? r.s : { ...r.s, bg: P.bg });
    const key = styleKey(s);
    if (key !== curKey) { curSgr = sgr(s); out += curSgr; curKey = key; }
    out += r.t;
  }
  return out + RESET;
}
function stripAnsi(s) { return String(s).replace(/\x1b\[[0-9;?]*[ -/]*[@-~]/g, ''); }

/** Strip terminal control sequences from untrusted text before styling. */
function safeText(t) {
  return String(t).replace(/\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)?/g, '')
    .replace(/\x1b\[[0-9;?]*[ -/]*[@-~]/g, '')
    .replace(/\x1b/g, '')
    .replace(/[\x00-\x08\x0b\x0c\x0e-\x1f\x7f\x85\x9b]/g, '');
}
function run(t, s) { return { t: safeText(t), s: s || null }; }
/** Apply a base style under runs (run-level properties win). */
function withBase(runs, base) {
  if (!base) return runs;
  return runs.map((r) => {
    const s = r.s ? { ...base, ...r.s } : base;
    // A run that sets fg/attrs but no bg still belongs to the base surface.
    if (base.bg && !s.bg) s.bg = base.bg;
    return { t: r.t, s };
  });
}

/* ════════════════════════════════════════════════════════════════════════════
 *  Display width
 * ════════════════════════════════════════════════════════════════════════════ */
function chWidth(ch) {
  const cp = ch.codePointAt(0);
  if (cp === 0) return 0;
  if (cp < 32 || (cp >= 0x7f && cp < 0xa0)) return 0;
  if (cp === 0x200b || cp === 0x200d || cp === 0xfe0e || cp === 0xfe0f) return 0;
  if ((cp >= 0x0300 && cp <= 0x036f) || (cp >= 0x1ab0 && cp <= 0x1aff) || (cp >= 0x20d0 && cp <= 0x20ff) || (cp >= 0xfe20 && cp <= 0xfe2f)) return 0;
  if (cp >= 0x1100 && (
    cp <= 0x115f || cp === 0x2329 || cp === 0x232a ||
    (cp >= 0x2e80 && cp <= 0x303e) || (cp >= 0x3041 && cp <= 0x33ff) ||
    (cp >= 0x3400 && cp <= 0x4dbf) || (cp >= 0x4e00 && cp <= 0x9fff) ||
    (cp >= 0xa000 && cp <= 0xa4cf) || (cp >= 0xa960 && cp <= 0xa97f) ||
    (cp >= 0xac00 && cp <= 0xd7a3) || (cp >= 0xf900 && cp <= 0xfaff) ||
    (cp >= 0xfe30 && cp <= 0xfe6f) || (cp >= 0xff00 && cp <= 0xff60) ||
    (cp >= 0xffe0 && cp <= 0xffe6) || (cp >= 0x1f300 && cp <= 0x1f64f) ||
    (cp >= 0x1f680 && cp <= 0x1f6ff) || (cp >= 0x1f900 && cp <= 0x1f9ff) ||
    (cp >= 0x1fa70 && cp <= 0x1faff) || (cp >= 0x20000 && cp <= 0x3fffd))) return 2;
  return 1;
}
function strWidth(str) { let w = 0; for (const ch of String(str)) w += chWidth(ch); return w; }
function runsWidth(runs) { let w = 0; if (runs) for (const r of runs) w += strWidth(r.t); return w; }

/* ════════════════════════════════════════════════════════════════════════════
 *  Run layout: clip / fit / join / wrap
 * ════════════════════════════════════════════════════════════════════════════ */
/** Keep the first `width` columns of runs. When cut and ellipsis !== false, end with …. */
function clipRuns(runs, width, ellipsis) {
  if (width <= 0) return [];
  if (runsWidth(runs) <= width) return runs.map((r) => ({ t: r.t, s: r.s }));
  const out = [];
  let col = 0;
  const limit = ellipsis === false ? width : Math.max(0, width - 1);
  outer: for (const r of runs) {
    for (const ch of r.t) {
      const w = chWidth(ch);
      if (w === 0) { if (out.length && col < limit) out[out.length - 1].t += ch; continue; }
      if (col + w > limit) break outer;
      const last = out[out.length - 1];
      if (last && last.s === r.s) last.t += ch; else out.push({ t: ch, s: r.s });
      col += w;
    }
  }
  if (ellipsis !== false) {
    if (col < width) {
      // The marker stays in the style of the content it replaces.
      const es = out.length ? out[out.length - 1].s : null;
      const last = out[out.length - 1];
      if (last && last.s === es) last.t += '…'; else out.push({ t: '…', s: es });
    }
  }
  return out;
}
/** Pad runs with spaces to exactly `width` columns (clipping when too long). */
function fitRuns(runs, width, ellipsis) {
  const clipped = runsWidth(runs) > width ? clipRuns(runs, width, ellipsis) : runs.map((r) => ({ t: r.t, s: r.s }));
  let w = runsWidth(clipped);
  if (w < width) {
    const pad = width - w, last = clipped[clipped.length - 1];
    if (pad > 0) clipped.push({ t: ' '.repeat(pad), s: null });
  }
  return clipped;
}
/** Left runs and right runs on one line, right-aligned. */
function alignLR(left, right, width, gap) {
  left = left || []; right = right || [];
  const rw = runsWidth(right), lw = runsWidth(left);
  if (!rw) return fitRuns(left, width);
  if (lw + rw + (gap == null ? 2 : gap) > width) return fitRuns(left, width);
  const fill = Math.max(1, width - lw - rw);
  return [...left, { t: ' '.repeat(fill), s: null }, ...right];
}
/** Take a [start, start+count) column slice of an already-padded row. */
function sliceCols(runs, start, count) {
  const out = [];
  let col = 0;
  const end = start + count;
  outer: for (const r of runs) {
    for (const ch of r.t) {
      const w = chWidth(ch);
      if (w === 0) { if (col > start && col <= end && out.length) out[out.length - 1].t += ch; continue; }
      if (col >= end) break outer;
      // A wide glyph straddling either edge is replaced by blank columns in its
      // own style, so slicing never drops width or leaves an unpainted cell.
      if (col < start) {
        const cover = Math.max(0, Math.min(col + w, end) - start);
        if (cover > 0) out.push({ t: ' '.repeat(cover), s: r.s });
        col += w;
        continue;
      }
      if (col + w > end) {
        out.push({ t: ' '.repeat(end - col), s: r.s });
        col += w;
        break outer;
      }
      const last = out[out.length - 1];
      if (last && last.s === r.s) last.t += ch; else out.push({ t: ch, s: r.s });
      col += w;
    }
  }
  const w = runsWidth(out);
  if (w < count) out.push({ t: ' '.repeat(count - w), s: out.length ? out[out.length - 1].s : null });
  return out;
}

/**
 * Word-wrap styled runs to a column width. Newlines force a break; long words
 * are split by character; runs keep their style. Returns an array of line run
 * arrays (possibly one empty line for empty input).
 */
function wrapRuns(runs, width) {
  width = Math.max(2, Math.floor(width));
  // Tokenise into words / spaces / newlines, keeping per-char styles.
  const units = [];
  let word = null, space = null;
  const flushWord = () => { if (word && word.w) units.push(word); word = null; };
  const flushSpace = () => { if (space && space.w) units.push(space); space = null; };
  for (const r of runs || []) {
    for (const ch of String(r.t)) {
      if (ch === '\n') { flushWord(); flushSpace(); units.push({ nl: true }); }
      else if (ch === ' ' || ch === '\t') {
        flushWord();
        const n = ch === '\t' ? 2 : 1;
        if (!space) space = { runs: [], w: 0 };
        space.runs.push({ t: ' '.repeat(n), s: r.s }); space.w += n;
      } else {
        flushSpace();
        const w = chWidth(ch);
        if (!word) word = { runs: [], w: 0 };
        const last = word.runs[word.runs.length - 1];
        if (last && last.s === r.s) last.t += ch; else word.runs.push({ t: ch, s: r.s });
        word.w += w;
      }
    }
  }
  flushWord(); flushSpace();

  // Split over-long words into chunks that fit one line.
  const items = [];
  for (const u of units) {
    if (u.nl || u.w <= width) { items.push(u); continue; }
    if (u.runs[0] && u.runs.every((r) => /^ +$/.test(r.t))) { items.push({ runs: [{ t: ' ', s: u.runs[0].s }], w: 1 }); continue; }
    let cur = { runs: [], w: 0 };
    for (const r of u.runs) for (const ch of r.t) {
      const w = chWidth(ch);
      if (cur.w + w > width && cur.w > 0) { items.push(cur); cur = { runs: [], w: 0 }; }
      const last = cur.runs[cur.runs.length - 1];
      if (last && last.s === r.s) last.t += ch; else cur.runs.push({ t: ch, s: r.s });
      cur.w += w;
    }
    if (cur.w) items.push(cur);
  }

  const lines = [];
  let line = [], lw = 0, pending = null, pendingW = 0;
  const pushLine = () => { lines.push(line); line = []; lw = 0; pending = null; pendingW = 0; };
  for (const it of items) {
    if (it.nl) { pushLine(); continue; }
    const isSpace = it.runs.every((r) => /^ +$/.test(r.t));
    if (isSpace) { if (lw > 0) { pending = it; pendingW = it.w; } continue; }
    if (lw + pendingW + it.w <= width) {
      if (pending) { line.push(...pending.runs); lw += pendingW; pending = null; pendingW = 0; }
      line.push(...it.runs); lw += it.w;
    } else if (lw === 0) {
      line.push(...it.runs); lw += it.w;
    } else {
      pushLine();
      line.push(...it.runs); lw += it.w;
    }
  }
  lines.push(line);
  return lines;
}

/** Hard-break a plain string into pieces of at most `width` columns. */
function hardWrap(str, width) {
  const out = [];
  let cur = '', w = 0;
  for (const ch of String(str)) {
    const cw = chWidth(ch);
    if (w + cw > width && cur) { out.push(cur); cur = ''; w = 0; }
    cur += ch; w += cw;
  }
  out.push(cur);
  return out;
}

/* ════════════════════════════════════════════════════════════════════════════
 *  Small formatting helpers
 * ════════════════════════════════════════════════════════════════════════════ */
function pad2(n) { return String(n).padStart(2, '0'); }
function fmtClock(ts) { const d = new Date(ts || Date.now()); return pad2(d.getHours()) + ':' + pad2(d.getMinutes()); }
function fmtWhen(ts, now) {
  if (!ts) return '';
  const t = new Date(ts).getTime();
  if (!isFinite(t)) return '';
  const d = new Date(t);
  const today = new Date(now).toDateString();
  if (d.toDateString() === today) return fmtClock(t);
  const diff = now - t;
  if (diff >= 0 && diff < 6 * 864e5) return Math.max(1, Math.round(diff / 864e5)) + 'd ago';
  return (d.getMonth() + 1) + '/' + d.getDate();
}
function fmtSpan(ms) {
  if (!(ms > 0)) return '';
  const mins = Math.ceil(ms / 60000);
  if (mins < 60) return mins + 'm';
  const h = Math.floor(mins / 60), m = mins % 60;
  if (h < 24) return m ? h + 'h ' + m + 'm' : h + 'h';
  return Math.floor(h / 24) + 'd ' + (h % 24) + 'h';
}
/** "14:30 (2h 14m)" or "tomorrow 09:15 (18h)" or "". */
function untilText(iso, now) {
  const t = iso ? new Date(iso).getTime() : NaN;
  if (!isFinite(t) || t <= now) return '';
  const d = new Date(t);
  const hm = pad2(d.getHours()) + ':' + pad2(d.getMinutes());
  const sameDay = d.toDateString() === new Date(now).toDateString();
  const tomorrow = new Date(now + 864e5);
  const day = sameDay ? '' : (d.toDateString() === tomorrow.toDateString() ? 'tomorrow ' : (d.getMonth() + 1) + '/' + d.getDate() + ' ');
  return day + hm + ' (' + fmtSpan(t - now) + ')';
}
/** Account status summary: { key, label, fg, dot, spin }. */
function statusOf(acc, now) {
  if (!acc) return { key: 'unknown', label: 'not checked yet', fg: P.faint, dot: P.faint };
  if (acc.loginPending || (acc.view && acc.view.state === 'login') || acc.Status === 'login') {
    return { key: 'login', label: acc.loginPending || acc.Status === 'login' ? 'waiting for sign-in…' : 'sign-in window open', fg: P.blue, dot: P.blue, spin: true };
  }
  if (acc.Status === 'limited' || (acc.view && acc.view.state === 'limited')) {
    const u = untilText(acc.LimitedUntil, now);
    return { key: 'limited', label: u ? 'limited · resets ' + u : 'limited', fg: P.amber, dot: P.amber };
  }
  if (acc.Status === 'expired' || (acc.view && acc.view.state === 'expired')) return { key: 'expired', label: 'sign-in needed', fg: P.red, dot: P.red };
  if ((acc.view && acc.view.state === 'ready') || acc.Status === 'ready') return { key: 'ready', label: 'ready', fg: P.green, dot: P.green };
  return { key: 'unknown', label: 'not checked yet', fg: P.faint, dot: P.faint };
}
function accTypeName(a) { return a && a.Type === 'google' ? 'Google' : 'Claude email'; }
function shortEmail(e) { return String(e || '').trim(); }
function phaseLabel(state) {
  const sw = state && state.switching;
  if (sw) return (sw.stage || 'Switching account') + '…';
  if (state && state.resetting) return 'Opening a chat…';
  let ph = state && state.phase ? String(state.phase).trim() : '';
  if (ph) { ph = ph.replace(/\.+$/, ''); return ph.charAt(0).toUpperCase() + ph.slice(1) + '…'; }
  return 'Thinking…';
}
function spinner(tick) { return SPIN[Math.abs(tick | 0) % SPIN.length]; }

/* ════════════════════════════════════════════════════════════════════════════
 *  Markdown → styled lines (for assistant replies)
 * ════════════════════════════════════════════════════════════════════════════ */
const MD_BASE = { fg: P.text };
function mdInline(text) {
  const out = [];
  const re = /`([^`]+)`|\*\*([^*]+)\*\*|__([^_]+)__|\*([^*\n]+)\*|\[([^\]]+)\]\(([^)\s]+)\)/g;
  let last = 0, m;
  while ((m = re.exec(text))) {
    if (m.index > last) out.push(run(text.slice(last, m.index), MD_BASE));
    if (m[1] != null) out.push(run(' ' + m[1] + ' ', { fg: P.code }));
    else if (m[2] != null) out.push(run(m[2], { fg: P.bright, b: true }));
    else if (m[3] != null) out.push(run(m[3], { fg: P.bright, b: true }));
    else if (m[4] != null) out.push(run(m[4], { i: true }));
    else if (m[5] != null) {
      out.push(run(m[5], { fg: P.blue, u: true }));
      if (m[6] && !/^https?:/i.test(m[6]) === false) out.push(run(' ' + m[6], { fg: P.faint, d: true }));
    }
    last = re.lastIndex;
  }
  if (last < text.length) out.push(run(text.slice(last), MD_BASE));
  return out;
}

/**
 * Render markdown text to content lines (no outer padding) that fit `width`.
 * Supports fenced code blocks, headings, lists, quotes, rules and inline
 * code/bold/italic/links.
 */
function mdLines(text, width) {
  width = Math.max(8, width);
  const out = [];
  const src = String(text == null ? '' : text).replace(/\r\n?/g, '\n').replace(/\t/g, '  ').split('\n');
  let inCode = false;
  let blankPending = false;
  const push = (runs) => { out.push(runs); blankPending = false; };
  const blank = () => { if (out.length && !blankPending) { out.push([]); blankPending = true; } };
  for (const raw of src) {
    const fence = /^\s*(```|~~~)/.exec(raw);
    if (fence) {
      inCode = !inCode;
      continue;
    }
    if (inCode) {
      const inner = width - 2;
      for (const piece of hardWrap(raw, inner)) {
        const runs = [run('▎ ', { fg: P.accentDim, bg: P.codeBg }), run(piece, { fg: P.text, bg: P.codeBg })];
        const pad = inner - strWidth(piece);
        if (pad > 0) runs.push(run(' '.repeat(pad), { bg: P.codeBg }));
        out.push(runs);
      }
      blankPending = false;
      continue;
    }
    if (!raw.trim()) { blank(); continue; }
    let m;
    if ((m = /^\s{0,3}(#{1,6})\s+(.*?)\s*#*\s*$/.exec(raw))) {
      push(wrapRuns([run(m[2], { fg: P.accent2, b: true })], width)[0]);
      continue;
    }
    if (/^\s{0,3}([-*_])(\s*\1){2,}\s*$/.test(raw)) { push([run('─'.repeat(width), { fg: P.border })]); continue; }
    if ((m = /^(\s*)[-*+]\s+(.*)$/.exec(raw))) {
      const indent = ' '.repeat(Math.min(m[1].length, 8));
      const wrapped = wrapRuns(mdInline(m[2]), width - indent.length - 2);
      wrapped.forEach((l, i) => push(i === 0 ? [run(indent + '• ', { fg: P.accent, b: true }), ...l] : [run(' '.repeat(indent.length + 2), null), ...l]));
      continue;
    }
    if ((m = /^(\s*)(\d{1,3}[.)])\s+(.*)$/.exec(raw))) {
      const pre = ' '.repeat(Math.min(m[1].length, 8)) + m[2] + ' ';
      const wrapped = wrapRuns(mdInline(m[3]), width - pre.length);
      wrapped.forEach((l, i) => push(i === 0 ? [run(pre, { fg: P.accent, b: true }), ...l] : [run(' '.repeat(pre.length), null), ...l]));
      continue;
    }
    if ((m = /^\s{0,3}>\s?(.*)$/.exec(raw))) {
      const wrapped = wrapRuns([run(m[1] || '', { ...MD_BASE, d: true, i: true })], width - 2);
      wrapped.forEach((l) => push([run('▏ ', { fg: P.borderHi }), ...l]));
      continue;
    }
    for (const l of wrapRuns(mdInline(raw), width)) push(l);
  }
  while (out.length && out[out.length - 1].length === 0) out.pop();
  while (out.length && out[0].length === 0) out.shift();
  return out;
}

/* ════════════════════════════════════════════════════════════════════════════
 *  Transcript (conversation pane content) — content runs at `width` columns
 * ════════════════════════════════════════════════════════════════════════════ */
function msgAttachments(m) {
  const list = [];
  for (const k of ['attachments', 'files', 'uploads']) if (Array.isArray(m[k])) list.push(...m[k]);
  return list.filter((a) => a && (a.name || a.filename)).map((a) => ({ name: a.name || a.filename, kind: a.kind || a.type || '' }));
}

function buildTranscript(state, width, ctx) {
  const now = ctx.now, tick = ctx.tick || 0;
  const out = [];
  const msgs = (state.conversation || []).filter((m) => m && !m.hidden &&
    (m.role === 'user' || m.role === 'assistant' || m.role === 'system') &&
    (String(m.text || '').trim() !== '' || m.streaming));
  const gap = () => { if (out.length && out[out.length - 1].length) out.push([]); };

  for (const m of msgs) {
    const text = String(m.text == null ? '' : m.text);
    const when = fmtClock(m.ts || now);
    if (m.role === 'system') {
      gap();
      const wrapped = wrapRuns([run(text.trim(), { fg: P.dim, i: true })], Math.max(10, width - 8));
      const firstW = runsWidth(wrapped[0]) + 8;
      const padL = Math.max(0, Math.floor((width - firstW) / 2));
      wrapped.forEach((l, i) => {
        const last = i === wrapped.length - 1;
        if (i === 0) out.push([run(' '.repeat(padL), null), run('── ', { fg: P.borderHi }), ...l, ...(last ? [run(' ──', { fg: P.borderHi })] : [])]);
        else out.push([run(' '.repeat(padL + 3), null), ...l, ...(last ? [run(' ──', { fg: P.borderHi })] : [])]);
      });
      continue;
    }
    if (m.role === 'user') {
      gap();
      const left = [run('▎ ', { fg: P.accent, b: true }), run('YOU', { fg: P.accent, b: true })];
      out.push(alignLR(left, [run(when, { fg: P.faint })], width));
      const body = text.replace(/\r\n?/g, '\n').replace(/\t/g, '  ');
      for (const l of wrapRuns([run(body, { fg: P.text })], width - 2)) out.push([run('▎ ', { fg: P.accent }), ...l]);
      for (const a of msgAttachments(m)) {
        const tag = a.kind === 'image' ? ' (image)' : '';
        for (const l of wrapRuns([run(a.name + tag, { fg: P.blue })], width - 6)) out.push([run('▎ ', { fg: P.accent }), run('  + ', { fg: P.faint }), ...l]);
      }
      continue;
    }
    // assistant
    gap();
    const streaming = !!m.streaming;
    const left = [run('✻ ', { fg: P.accent, b: true }), run('CLAUDE', { fg: P.accent2, b: true })];
    if (m.accountName) left.push(run('  via ' + m.accountName, { fg: P.dim }));
    if (streaming) left.push(run('  ' + spinner(tick) + ' ' + phaseLabel(state), { fg: P.accent }));
    out.push(alignLR(left, [run(when, { fg: P.faint })], width));
    const inner = width - 2;
    const body = text.trim() ? mdLines(text, inner) : [];
    if (!body.length) body.push([run(spinner((tick + 3) | 0) + ' ' + phaseLabel(state), { fg: P.dim, i: true })]);
    body.forEach((l, i) => {
      const isLast = i === body.length - 1;
      const pref = [run('  ', null), ...l];
      if (streaming && isLast) pref.push(run('▌', { fg: P.accent }));
      out.push(pref);
    });
  }

  // Something is happening but no message describes it yet (handoff, first send).
  const live = msgs.length && msgs[msgs.length - 1].role === 'assistant' && msgs[msgs.length - 1].streaming;
  if (!live && (state.generating || state.switching || state.resetting)) {
    gap();
    const sw = state.switching;
    if (sw) {
      const to = (state.accounts || []).find((a) => a.Id === sw.to);
      out.push([run('  ' + spinner(tick) + ' ', { fg: P.accent }), run(sw.to ? 'Switching to ' + (to ? to.Name : 'next account') : 'Switching account', { fg: P.accent, b: true }), run(' · ' + (sw.stage || 'one moment') + '…', { fg: P.dim })]);
    } else {
      out.push([run('  ' + spinner(tick) + ' ', { fg: P.accent }), run(phaseLabel(state), { fg: P.accent, b: true })]);
    }
  }
  return out;
}

/* ════════════════════════════════════════════════════════════════════════════
 *  Welcome / empty states
 * ════════════════════════════════════════════════════════════════════════════ */
/** Gradient brand line: each letter glides from accent to accent2. */
function brandRuns(text, bold) {
  const out = [];
  let i = 0;
  const total = Math.max(1, strWidth(text) - 1);
  let col = 0;
  for (const ch of text) {
    const w = chWidth(ch);
    if (ch !== ' ') out.push(run(ch, { fg: mix(P.accent, P.accent2, col / total), b: bold !== false }));
    else out.push(run(ch, null));
    col += w; i++;
  }
  return out;
}

/** Working directory for the Claude Code-style `cwd` line, home collapsed. */
function cwdLabel() {
  let cwd = '';
  try { cwd = process.cwd(); } catch { cwd = ''; }
  try {
    const home = os.homedir();
    if (home && cwd.toLowerCase().startsWith(home.toLowerCase())) cwd = '~' + cwd.slice(home.length);
  } catch { /* keep the absolute path */ }
  return cwd || '~';
}

/** Three-row block critter from the Claude Code terminal family (10 cols). */
const CRITTER_ROWS = [' ▐▛███▜▌ ', '▝▜█████▛▘ ', '  ▘▘ ▝▝   '];
const CRITTER_W = 10;
function critterRuns(i) {
  const fg = i === 2 ? P.accentDim : P.accent;
  return [run(CRITTER_ROWS[i], { fg, b: true })];
}
function centerLine(runs, W) {
  const w = runsWidth(runs);
  if (w >= W) return fitRuns(runs, W);
  return fitRuns([run(' '.repeat(Math.floor((W - w) / 2)), null), ...runs], W);
}

/** Tips / what's-new columns for the welcome panel (runs per line, clipped to `w`). */
function welcomeTips(w, hasAccounts) {
  const rows = [];
  const add = (runs) => rows.push(clipRuns(runs, w));
  add([run('Tips for getting started', { fg: P.accent2, b: true })]);
  const tips = hasAccounts
    ? [['/add Work', 'add or sign in'], ['/use Work', 'switch account'], ['/auto on', 'auto-switch'], ['Ctrl+P', 'command palette']]
    : [['/add Work', 'Claude or Google'], ['/add Personal', 'Google account'], ['/use Name', 'switch account']];
  for (const [cmd, desc] of tips) add([run('• ', { fg: P.accent }), run(cmd, { fg: P.accent, b: true }), run(' — ' + desc, { fg: P.dim })]);
  return rows;
}
function welcomeNews(w, ver) {
  const rows = [];
  const add = (runs) => rows.push(clipRuns(runs, w));
  add([run("What's new" + (ver ? ' in ' + ver : ''), { fg: P.accent2, b: true })]);
  add([run('• ', { fg: P.accent }), run('Terminal', { fg: P.accent, b: true }), run(' — Claude Code look', { fg: P.dim })]);
  add([run('• ', { fg: P.accent }), run('Icons', { fg: P.accent, b: true }), run(' — crisp at every size', { fg: P.dim })]);
  add([run('• ', { fg: P.accent }), run('Logos', { fg: P.accent, b: true }), run(' — app, terminal, web', { fg: P.dim })]);
  return rows;
}

/**
 * Empty-state welcome shown when there is nothing to talk about yet.
 * Laid out like the Claude Code terminal welcome panel: a titled rounded box,
 * the block critter + account status + cwd on the left, tips on the right.
 */
function welcomeLines(state, width, height, ctx) {
  const W = Math.max(1, width);
  const H = Math.max(1, height);
  const now = (ctx && ctx.now) || Date.now();
  const accs = state.accounts || [];
  const cur = accs.find((a) => a.isCurrent);
  const ver = state.versionName ? 'v' + state.versionName : '';
  const brand = 'Claude Switcher';
  const cwd = cwdLabel();
  const st = cur ? statusOf(cur, now) : null;
  const stRuns = cur
    ? [run('● ', { fg: st.dot }), run(cur.Name, { fg: P.accent, b: true }), run(' · ' + shortStatus(cur, state, now), { fg: P.dim })]
    : [run('○ ', { fg: P.amber }), run('No accounts yet', { fg: P.amber, b: true }), run(' — /add', { fg: P.dim })];
  const cwdRuns = [run('cwd ', { fg: P.faint }), run(cwd, { fg: P.dim })];

  // Tiny panes: flat centred lines instead of a box that would crush its own chrome.
  if (W < 36 || H < 8) {
    const lines = [];
    const titleRuns = [run('✻ ', { fg: P.accent, b: true }), ...brandRuns(brand, true)];
    const withVer = [...titleRuns, run(' ' + ver, { fg: P.faint })];
    lines.push(centerLine(runsWidth(withVer) <= W ? withVer : titleRuns, W));
    lines.push(centerLine(stRuns, W));
    const sub = accs.length
      ? [run('cwd ', { fg: P.faint }), run(cwd, { fg: P.dim })]
      : [run('/add Work', { fg: P.accent, b: true }), run(' · ', { fg: P.borderHi }), run('/add Personal google', { fg: P.accent, b: true })];
    lines.push(centerLine(sub, W));
    lines.push(centerLine([run('Your accounts. One conversation.', { fg: P.dim })], W));
    lines.push(centerLine([run('/help', { fg: P.accent, b: true }), run(' every command', { fg: P.faint }), run('  ·  ', { fg: P.borderHi }), run('Tab', { fg: P.accent, b: true }), run(' panes', { fg: P.faint })], W));
    return lines.slice(0, H);
  }

  const panelTitle = '✻ ' + brand + (ver ? ' ' + ver : '');
  const maxInner = Math.max(1, H - 2);

  // Header block: critter + brand / status / cwd, shared by wide and stacked layouts.
  const headRows = (colW) => {
    const textW = Math.max(8, colW - CRITTER_W - 2);
    // Long absolute paths keep whole trailing folders instead of chopping a name.
    let shownCwd = cwd;
    if (strWidth(shownCwd) > textW - 4) {
      const parts = cwd.split(/[\\/]+/).filter(Boolean);
      let tail = parts.length ? parts[parts.length - 1] : cwd;
      for (let i = parts.length - 2; i >= 0; i--) {
        const cand = parts[i] + '\\' + tail;
        if (strWidth('…\\' + cand) > textW - 4) break;
        tail = cand;
      }
      shownCwd = '…\\' + tail;
      while (strWidth(shownCwd) > textW - 4 && shownCwd.length > 1) shownCwd = shownCwd.slice(1);
    }
    const text = [
      clipRuns(brandRuns(brand, true), textW),
      clipRuns(stRuns, textW),
      [run('cwd ', { fg: P.faint }), run(shownCwd, { fg: P.dim })],
    ];
    const rows = [];
    for (let i = 0; i < 3; i++) rows.push([...critterRuns(i), run('  ', null), ...fitRuns(text[i], textW)]);
    return rows;
  };
  const introRows = (colW) => {
    const rows = [];
    if (accs.length) {
      rows.push([run('Welcome back!', { fg: P.bright, b: true })]);
      for (const l of wrapRuns([run('Your accounts. One conversation. One calm room.', { fg: P.dim })], colW)) rows.push(l);
    } else {
      rows.push([run('Welcome to Claude Switcher', { fg: P.bright, b: true })]);
      for (const l of wrapRuns([run('Add your first account to start chatting.', { fg: P.dim })], colW)) rows.push(l);
    }
    return rows;
  };
  const helpRow = (colW) => clipRuns([run('/help', { fg: P.accent, b: true }), run(' every command', { fg: P.faint }), run('  ·  ', { fg: P.borderHi }), run('Tab', { fg: P.accent, b: true }), run(' panes', { fg: P.faint })], colW);
  const compactNews = (colW) => clipRuns([run('New in ' + (ver || 'v2.4.6') + '  ', { fg: P.accent, b: true }), run('New tile logo on app and taskbar', { fg: P.dim })], colW);

  let content = [];
  const wide = W >= 72 && H >= 10;
  if (wide) {
    const Wi = W - 4;
    const gap = 2;
    const rw = Math.max(34, Math.min(38, Math.floor(Wi * 0.46)));
    const lw = Math.max(20, Wi - gap - rw);
    const left = [...headRows(lw), []];
    for (const r of introRows(lw)) left.push(r);
    left.push([]);
    left.push(helpRow(lw));

    let right = welcomeTips(rw, accs.length > 0);
    const news = welcomeNews(rw, ver);
    if (maxInner >= right.length + 1 + news.length) right = right.concat([[]], news);
    else if (maxInner >= right.length + 1 + 3) right = right.concat([[]], news.slice(0, 3));

    const n = Math.min(maxInner, Math.max(left.length, right.length));
    for (let i = 0; i < n; i++) {
      content.push([...fitRuns(left[i] || [], lw), run(' '.repeat(gap), null), ...fitRuns(right[i] || [], rw)]);
    }
  } else {
    const Wi = W - 4;
    const head = headRows(Wi);
    const intro = introRows(Wi);
    const tips = welcomeTips(Wi, accs.length > 0);
    const news = welcomeNews(Wi, ver);
    content = [...head];
    // Keep the intro only when the full tips list still fits underneath it.
    if (maxInner >= 3 + 2 + intro.length + tips.length) content.push([], ...intro, [], ...tips);
    else content.push([], ...tips);
    if (content.length + 1 + news.length <= maxInner) content.push([], ...news);
    else if (content.length + 2 <= maxInner) content.push([], compactNews(Wi));
    content = content.slice(0, maxInner);
  }

  const panelH = content.length + 2;
  const panel = boxRows(W, panelH, { bg: P.bg, border: P.borderHi, title: panelTitle, titleFg: P.accent2, titleBg: P.bg }, content);
  const topPad = H - panelH >= 4 ? 1 : 0;
  return [...Array(topPad).fill([]), ...panel].slice(0, H);
}
/* ════════════════════════════════════════════════════════════════════════════
 *  Sidebar (left pane)
 * ════════════════════════════════════════════════════════════════════════════ */
function shortStatus(acc, state, now) {
  const s = statusOf(acc, now);
  if (s.key === 'limited') {
    const t = acc.LimitedUntil ? new Date(acc.LimitedUntil).getTime() : NaN;
    return isFinite(t) && t > now ? 'limited · ' + fmtSpan(t - now) : 'out of usage';
  }
  if (s.key === 'login') {
    if (acc.loginPending) return 'waiting for sign-in…';
    if (state.switching && state.switching.to === acc.Id) return 'opening sign-in…';
    return 'sign-in window open';
  }
  if (s.key === 'expired') return 'sign-in needed';
  if (s.key === 'ready') return 'ready';
  return 'not checked yet';
}

function buildSidebar(state, width, height, ui, ctx) {
  const now = ctx.now, tick = ctx.tick || 0;
  const lines = [];
  const W = width;
  const add = (runs) => lines.push(fitRuns(runs, W));
  const accs = state.accounts || [];
  const chats = state.chatHistory || [];
  // Fixed chrome: brand + blank, chats header, accounts header, footer block.
  const budget = Math.max(1, height - 10);
  let chatsRoom = Math.max(1, Math.min(chats.length || 1, 5));
  let accsRoom = Math.max(1, Math.min(accs.length || 1, 4));
  if (!accs.length) { accsRoom = 0; chatsRoom = Math.max(1, Math.min(chats.length || 1, budget)); }
  else if (!chats.length) { chatsRoom = 1; accsRoom = Math.max(1, Math.min(accs.length, 4, Math.floor(Math.max(2, budget - 1) / 2))); }
  else {
    let guard = 30;
    while (guard-- > 0) {
      const need = chatsRoom + accsRoom * 2 + (chats.length > chatsRoom ? 1 : 0) + (accs.length > accsRoom ? 1 : 0);
      if (need <= budget) break;
      if (accsRoom > 1) accsRoom--;
      else if (chatsRoom > 1) chatsRoom--;
      else break;
    }
  }

  add([]);
  // Brand — Claude Code-style critter lockup, with a one-line fallback on
  // narrow sidebars / short terminals. The footer needs its rows, so only
  // spend the extra two rows when there is real height underneath.
  const vText = state.versionName ? 'v' + state.versionName : '';
  const lockup = width >= 20 && height >= 16;
  if (lockup) {
    const word = [brandRuns('CLAUDE', true), brandRuns('SWITCHER', true), vText ? [run(vText, { fg: P.faint })] : []];
    for (let i = 0; i < 3; i++) {
      const tail = word[i] || [];
      add(fitRuns([...critterRuns(i), run('  ', null), ...tail], W));
    }
  } else {
    const brand = [run('✻ ', { fg: P.accent, b: true }), ...brandRuns('CLAUDE', true)];
    add(alignLR(brand, vText && W >= 22 ? [run(vText, { fg: P.faint })] : [], W));
    if (vText && W < 22) add([run('  ' + vText, { fg: P.faint })]);
  }

  // ---- chats
  add([]);
  const chatsFocused = ui.focus === 'sidebar' && ui.side && ui.side.kind === 'chats';
  const secL = [run(W >= 16 ? 'C H A T S' : 'CHATS', { fg: P.faint, b: true })];
  add(alignLR(secL, [run('+ new', { fg: P.dim })], W));
  if (!chats.length) {
    for (const l of wrapRuns([run('No conversations yet.', { fg: P.faint, i: true })], W - 2)) add([run('  ', null), ...l]);
  } else {
    const room = Math.max(1, Math.min(chats.length, chatsRoom || 5));
    let start = 0;
    const activeIdx = chats.findIndex((c) => c.id === state.currentChatId);
    if (chatsFocused) {
      if (ui.side.sel < start) start = ui.side.sel;
      if (ui.side.sel >= start + room) start = ui.side.sel - room + 1;
    } else if (activeIdx >= start + room) start = activeIdx - room + 1;
    for (let i = start; i < Math.min(chats.length, start + room); i++) {
      const c = chats[i];
      const isCur = c.id === state.currentChatId;
      const isSel = chatsFocused && i === ui.side.sel;
      const title = String(c.title || 'Untitled chat').replace(/\s+/g, ' ').trim() || 'Untitled chat';
      // Only give the timestamp a column when the title still has room to breathe.
      const showWhen = W >= 24 && strWidth(title) <= W - 2 - 7 - 2;
      const when = showWhen ? fmtWhen(c.updatedAt, now) : '';
      const whenW = when ? runsWidth([run(when)]) + 2 : 0;
      const bar = isCur ? [run('▍ ', { fg: ui.focus === 'sidebar' ? P.accent : P.accentDim, b: true })] : [run('  ', null)];
      const tRuns = isCur
        ? [run(title, { fg: isSel ? P.bright : P.text, b: true })]
        : [run(title, { fg: isSel ? P.bright : P.dim, b: !!isSel })];
      const body = [...bar, ...fitRuns(tRuns, W - 2 - whenW)];
      let row = whenW ? alignLR(body, [run(when, { fg: isSel ? P.dim : P.faint })], W) : body;
      if (isSel) row = withBase(fitRuns(row, W), { bg: P.selBg });
      add(row);
    }
    if (chats.length > room) {
      const shownEnd = Math.min(chats.length, start + room);
      add([run('  ' + (start + 1) + '–' + shownEnd + ' of ' + chats.length + (chatsFocused ? '  ↑↓' : ''), { fg: P.faint, d: true })]);
    }
  }

  // ---- accounts
  add([]);
  const accFocused = ui.focus === 'sidebar' && ui.side && ui.side.kind === 'accounts';
  add(alignLR([run(W >= 16 ? 'A C C O U N T S' : 'ACCOUNTS', { fg: P.faint, b: true })], [run('+ add', { fg: P.dim })], W));
  if (!accs.length) {
    for (const l of wrapRuns([run('None yet — /add starts a sign-in.', { fg: P.faint, i: true })], W - 2)) add([run('  ', null), ...l]);
  } else {
    const room = Math.max(1, Math.min(accs.length, accsRoom || 4));
    let start = 0;
    if (accFocused) {
      if (ui.side.sel < start) start = ui.side.sel;
      if (ui.side.sel >= start + room) start = ui.side.sel - room + 1;
    }
    for (let i = start; i < Math.min(accs.length, start + room); i++) {
      const a = accs[i];
      const st = statusOf(a, now);
      const sel = accFocused && i === ui.side.sel;
      const glyph = st.spin ? spinner(tick) : '●';
      const nameStyle = sel ? { fg: P.bright, b: true } : (a.isCurrent ? { fg: P.bright, b: true } : { fg: P.text });
      let row1;
      if (a.isCurrent) {
        row1 = [run('▍ ', { fg: ui.focus === 'sidebar' ? P.accent : P.accentDim, b: true }), run(glyph + ' ', { fg: st.dot }), run(a.Name, nameStyle)];
      } else {
        row1 = [run('  ', null), run(glyph + ' ', { fg: st.dot }), run(a.Name, nameStyle)];
      }
      let row2 = [run('  ', null), run(st.spin ? '  ' : '  ', null), run(shortStatus(a, state, now), { fg: st.key === 'unknown' ? P.faint : st.fg })];
      if (sel) { row1 = withBase(fitRuns(row1, W), { bg: P.selBg }); row2 = withBase(fitRuns(row2, W), { bg: P.selBg }); }
      else { row1 = fitRuns(row1, W); row2 = fitRuns(row2, W); }
      add(row1); add(row2);
    }
    if (accs.length > room) add([run('  ' + (accFocused ? '↑↓' : '+ ' + (accs.length - room) + ' more') + (start > 0 || accs.length > start + room ? ' · ' + accs.length + ' total' : ''), { fg: P.faint, d: true })]);
  }

  // ---- footer pinned to the bottom
  const footer = [];
  const on = !!state.settings.autoSwitch;
  footer.push(alignLR(
    [run('Auto-switch ', { fg: P.dim }), run(on ? '● on' : '○ off', { fg: on ? P.green : P.faint, b: true })],
    [run(on ? '/off' : '/on', { fg: P.faint })], W));
  footer.push(fitRuns([run(ui.focus === 'sidebar' ? '↑↓ · Enter pick' : 'Tab to browse', { fg: P.faint })], W));
  const need = footer.length + 1;
  while (lines.length + need > height) {
    // drop from the end of the content (keep the brand and section headers)
    let cut = -1;
    for (let i = lines.length - 1; i > 0; i--) if (lines[i].length) { cut = i; break; }
    if (cut < 0) break;
    lines.splice(cut, 1);
  }
  while (lines.length + need < height) add([]);
  add([]);
  for (const f of footer) add(f);
  return lines.slice(0, height);
}

/* ════════════════════════════════════════════════════════════════════════════
 *  Header / banner / composer
 * ════════════════════════════════════════════════════════════════════════════ */
function currentChatTitle(state) {
  const c = (state.chatHistory || []).find((x) => x.id === state.currentChatId);
  if (c && c.title) return String(c.title);
  return (state.conversation || []).length ? 'Current chat' : 'New chat';
}

function buildHeader(state, width, ui, ctx) {
  const accs = state.accounts || [];
  const cur = accs.find((a) => a.isCurrent);
  const title = currentChatTitle(state).replace(/\s+/g, ' ').trim() || 'New chat';
  const titleRuns = [run(title, { fg: P.text })];
  // Right-hand status chip, in a full and a compact flavour.
  let full, short;
  if (state.switching) {
    const to = accs.find((a) => a.Id === state.switching.to);
    full = short = [run(spinner(ctx.tick) + ' ', { fg: P.accent, b: true }), run('Switching' + (to ? ' → ' + to.Name : '') + '…', { fg: P.accent, b: true })];
  } else if (state.generating) {
    full = [run(spinner(ctx.tick) + ' ', { fg: P.accent, b: true }), run((cur ? cur.Name + ' · ' : '') + phaseLabel(state), { fg: P.accent, b: true })];
    short = [run(spinner(ctx.tick) + ' ', { fg: P.accent, b: true }), run('Working…', { fg: P.accent, b: true })];
  } else if (state.resetting) {
    full = short = [run(spinner(ctx.tick) + ' ', { fg: P.accent }), run(phaseLabel(state), { fg: P.accent })];
  } else if (cur) {
    const st = statusOf(cur, ctx.now);
    const glyph = st.spin ? spinner(ctx.tick) : '●';
    let label;
    if (st.key === 'limited') {
      const t = cur.LimitedUntil ? new Date(cur.LimitedUntil).getTime() : NaN;
      label = 'limited' + (isFinite(t) && t > ctx.now ? ' · ' + fmtSpan(t - ctx.now) : '');
    } else if (st.key === 'login') label = cur.loginPending ? 'signing in…' : 'sign-in window open';
    else label = st.label;
    full = [run(glyph, { fg: st.dot }), run(' ' + cur.Name + ' · ' + label, { fg: st.fg })];
    short = [run(glyph, { fg: st.dot }), run(' ' + cur.Name, { fg: st.fg })];
  } else {
    full = [run('○ ', { fg: P.amber }), run('no active account', { fg: P.amber })];
    short = [run('○ ', { fg: P.amber }), run('no account', { fg: P.amber })];
  }
  if (runsWidth(short) > runsWidth(full)) short = full;
  const brand = [run('✻ ', { fg: P.accent, b: true }), ...brandRuns('Claude Switcher', true)];
  const sep = [run('  /  ', { fg: P.faint })];
  const both = [];
  // 1. Brand / full title … full chip
  both.push({ left: [...brand, ...sep, ...titleRuns], chip: full });
  // 2. Brand / title … compact chip
  both.push({ left: [...brand, ...sep, ...titleRuns], chip: short });
  // 3. Brand / shortened title … compact chip (title keeps at least 10 columns)
  const chipW = runsWidth(short) + 2;
  if (width - 2 - runsWidth(brand) - 3 - chipW >= 10) {
    both.push({ left: [...brand, ...sep, ...clipRuns(titleRuns, width - runsWidth(brand) - 3 - chipW)], chip: short });
  }
  // 4. Just the title … compact chip
  both.push({ left: [run(title, { fg: P.bright, b: true })], chip: short });
  for (const opt of both) {
    const lw = runsWidth(opt.left), cw = runsWidth(opt.chip);
    if (lw + cw + 2 <= width) return fitRuns(alignLR(opt.left, opt.chip, width), width);
  }
  const left = clipRuns([run(title, { fg: P.bright, b: true })], Math.max(1, width - runsWidth(short) - 2));
  return fitRuns(alignLR(left, short, width), width);
}

function noticeBannerKind(n) {
  if (!n) return null;
  if (n.kind === 'done') return { key: 'done', tone: P.green, icon: '✓', ttl: 10000 };
  if (n.kind === 'switched') return { key: 'switched', tone: P.accent2, icon: '⇄', ttl: 24000 };
  if (n.kind === 'limit' || n.kind === 'exhausted') return { key: 'warn', tone: P.amber, icon: '!', ttl: 24000 };
  if (n.kind === 'expired') return { key: 'err', tone: P.red, icon: '✗', ttl: 24000 };
  if (n.kind === 'error') return { key: 'err', tone: P.red, icon: '✗', ttl: 24000 };
  return { key: 'info', tone: P.blue, icon: '•', ttl: 12000 };
}

/** What the slim banner above the conversation should show, or null. */
function bannerSpec(state, now, ui) {
  if (state.switching) {
    const to = (state.accounts || []).find((a) => a.Id === state.switching.to);
    const head = to ? 'Switching to ' + to.Name : 'Switching account';
    const st = state.switching.stage && !/^Opening /.test(state.switching.stage) ? state.switching.stage : '';
    return { key: 'busy', tone: P.accent, icon: null, spin: true, title: head + (st ? ' — ' + st : ''), body: 'carrying the conversation over…' };
  }
  if (state.resetting) return { key: 'busy', tone: P.accent, icon: null, spin: true, title: phaseLabel(state), body: '' };
  if (state.generating) {
    const cur = (state.accounts || []).find((a) => a.isCurrent);
    return { key: 'busy', tone: P.accent, icon: null, spin: true, title: (cur ? cur.Name + ' · ' : '') + phaseLabel(state), body: '' };
  }
  const n = state.notice;
  if (!n || !n.at) return null;
  const k = noticeBannerKind(n);
  const age = now - n.at;
  if (!(age >= 0 && age < k.ttl)) return null;
  if (n.kind === 'done') return { key: 'done', tone: P.green, icon: '✓', title: n.title || 'Done', body: '' };
  return { key: k.key, tone: k.tone, icon: k.icon, title: n.title || '', body: n.body || '' };
}

function buildBanner(spec, width, tick) {
  const icon = spec.spin ? spinner(tick) : spec.icon;
  const head = [];
  if (icon) head.push(run(icon + ' ', { fg: spec.tone, b: true }));
  head.push(run(spec.title, { fg: spec.key === 'busy' ? P.accent : spec.tone, b: true }));
  const hw = runsWidth(head);
  if (spec.body && width - hw >= 10) {
    head.push(...clipRuns([run('  ' + spec.body, { fg: P.dim })], width - hw));
  }
  return fitRuns(head, width);
}

/** Composer box content: `>` prompt lines, a spacer, then the toolbar row. */
function buildComposerContent(state, ui, width, ctx) {
  const text = ui.input || '';
  const focused = ui.focus === 'composer' && !ui.overlay;
  const gutter = 2; // `> ` prompt column, Claude Code style
  // Leave the caret cell room after wrapping, same as before.
  const contentW = Math.max(8, width - gutter - 1);
  const all = [];
  const marker = focused ? P.accent : P.accentDim;
  const partRuns = (p, i, curLine, curCol) => {
    const runs = [];
    if (i === curLine && focused) {
      // split the cursor line into before / caret / after
      const pre = p.slice(0, curCol), post = p.slice(curCol);
      if (pre) runs.push(run(pre, { fg: P.text }));
      runs.push(run('\u00a0', { bg: P.accent, fg: P.onAccent }));
      if (post) runs.push(run(post, { fg: P.text }));
    } else {
      runs.push(run(p, { fg: P.text }));
    }
    return runs;
  };
  const parts = text.split('\n');
  let curLine = 0, curCol = 0;
  {
    const before = text.slice(0, ui.cursor | 0);
    curLine = before.split('\n').length - 1;
    curCol = before.length - before.lastIndexOf('\n') - 1;
  }
  const pushWrapped = (runs, line) => {
    const wrapped = wrapRuns(runs, contentW);
    wrapped.forEach((w, wi) => {
      // First visual line carries the coral `>`; continuations keep the gutter.
      const pre = all.length === 0 ? [run('> ', { fg: marker, b: true })] : [run('  ', null)];
      all.push({ runs: [...pre, ...w], line, first: wi === 0, last: wi === wrapped.length - 1 });
    });
  };
  // The caret is a no-break space so wrapping never trims it as trailing whitespace.
  if (!text) {
    const pre = [run('> ', { fg: marker, b: true })];
    if (focused) all.push({ runs: [...pre, run('\u00a0', { bg: P.accent, fg: P.onAccent }), run('\u00a0Message Claude…', { fg: P.faint, i: true })], line: 0, last: true });
    else all.push({ runs: [...pre, run('Message Claude…', { fg: P.faint, i: true })], line: 0, last: true });
  } else {
    parts.forEach((p, i) => pushWrapped(partRuns(p, i, curLine, curCol), i));
  }
  // Show at most 6 wrapped lines, always including the cursor line at the bottom.
  let vis = all;
  const MAX = 6;
  if (all.length > MAX) {
    let idx = all.findIndex((x) => x.line === curLine && x.last);
    if (idx < 0) idx = all.length - 1;
    let start = Math.max(0, Math.min(idx - MAX + 1, all.length - MAX));
    vis = all.slice(start, start + MAX);
  }
  const lines = vis.map((x) => fitRuns(x.runs, width));
  lines.push([]);
  // toolbar
  const cur = (state.accounts || []).find((a) => a.isCurrent);
  const busy = !!(state.generating || state.switching || state.resetting);
  let hint;
  if (text.trim()) {
    if (busy) hint = [run('Esc', { fg: P.dim, b: true }), run(' stop the reply first', { fg: P.faint })];
    else hint = [run('Enter', { fg: P.dim, b: true }), run(' send', { fg: P.faint }), run('  ·  ', { fg: P.faint }), run('Shift+Enter', { fg: P.dim, b: true }), run(' new line', { fg: P.faint })];
  } else {
    hint = [run('Enter', { fg: P.dim, b: true }), run(' send', { fg: P.faint }), run('  ·  ', { fg: P.faint }), run('Shift+Enter', { fg: P.dim, b: true }), run(' new line', { fg: P.faint }), run('  ·  ', { fg: P.faint }), run('/', { fg: P.accent, b: true }), run(' commands', { fg: P.faint })];
  }
  let right;
  const modelTag = prefLabel(state);
  if (cur) {
    const st = statusOf(cur, ctx.now);
    right = [run(modelTag, { fg: P.accent2 }), run('  ·  ', { fg: P.faint }), run(st.spin ? spinner(ctx.tick) : '●', { fg: st.dot }), run(' ' + cur.Name, { fg: P.text, b: true })];
  } else {
    right = [run(modelTag, { fg: P.accent2 }), run('  ·  ', { fg: P.faint }), run('○ ', { fg: P.amber }), run('no active account — /add', { fg: P.amber })];
  }
  const hw = runsWidth(hint), rw = runsWidth(right);
  let bar;
  if (width >= 56 && hw + rw + 2 <= width) bar = alignLR(hint, right, width);
  else if (width >= 30 && rw <= width) bar = fitRuns(right, width);
  else bar = clipRuns(right, width);
  lines.push(fitRuns(bar, width));
  return lines;
}
/* ════════════════════════════════════════════════════════════════════════════
 *  Box drawing + full-frame renderer
 * ════════════════════════════════════════════════════════════════════════════ */
function overlayRuns(row, start, runs) {
  const w = runsWidth(row);
  let rw = runsWidth(runs);
  if (start < 0) { runs = sliceCols(runs, -start, rw + start); rw = runsWidth(runs); start = 0; }
  if (start >= w) return row;
  if (start + rw > w) { runs = clipRuns(runs, w - start, false); rw = runsWidth(runs); }
  const left = start > 0 ? sliceCols(row, 0, start) : [];
  const rightStart = start + rw;
  const right = rightStart < w ? sliceCols(row, rightStart, w - rightStart) : [];
  let merged = [...left, ...runs.map((r) => ({ t: r.t, s: r.s })), ...right];
  const mw = runsWidth(merged);
  if (mw < w) merged.push({ t: ' '.repeat(w - mw), s: merged.length ? merged[merged.length - 1].s : null });
  else if (mw > w) merged = clipRuns(merged, w, false);
  return merged;
}

function boxRows(w, h, opt, content) {
  opt = opt || {};
  const pad = opt.pad == null ? 1 : opt.pad;
  const bg = opt.bg || P.panel;
  const bc = opt.focused ? mix(opt.border || P.border, P.accent, 0.6) : (opt.border || P.border);
  const side = { fg: bc, bg };
  const innerW = Math.max(0, w - 2 - pad * 2), innerH = Math.max(0, h - 2);
  const rows = [];
  let top = [run('╭' + '─'.repeat(Math.max(0, w - 2)) + '╮', side)];
  const rightRuns = opt.titleRight && w >= 24
    ? clipRuns([run(' ' + opt.titleRight + ' ', { fg: opt.titleRightFg || P.faint, bg })], Math.max(4, w - 12), false) : null;
  const rightX = rightRuns ? Math.max(2, w - 1 - runsWidth(rightRuns)) : w;
  if (opt.title && w >= 14) {
    const room = Math.max(6, rightX - 3);
    const tRuns = clipRuns([run(' ' + opt.title + ' ', { fg: opt.titleFg || P.accent2, b: true, bg: opt.titleBg || bg })], room);
    top = overlayRuns(top, 2, tRuns);
  }
  if (rightRuns) top = overlayRuns(top, rightX, rightRuns);
  rows.push(withBase(fitRuns(top, w), { bg }));
  for (let i = 0; i < innerH; i++) {
    // Base after fitRuns so the row's padding and clip ellipsis inherit the box bg.
    const c = withBase(fitRuns((content && content[i]) || [], innerW), { bg });
    rows.push([run('│' + ' '.repeat(pad), side), ...c, run(' '.repeat(pad) + '│', side)]);
  }
  rows.push([run('╰' + '─'.repeat(Math.max(0, w - 2)) + '╯', side)]);
  return rows;
}

function shadowBlock(w, h) {
  // A solid, slightly darker rectangle behind the modal. Space cells with a
  // background only — no stipple glyphs, which read as scattered black spots
  // on Windows Terminal / conhost.
  const rows = [];
  const shade = { bg: '#120f0d' };
  for (let i = 0; i < h; i++) rows.push([run(' '.repeat(w), shade)]);
  return rows;
}

/** Overlay a block of rows onto the grid at column x, row y (columns are exact). */
function overlayBlock(grid, x, y, block) {
  const gw = runsWidth(grid[0] || []);
  for (let r = 0; r < block.length; r++) {
    const gy = y + r;
    if (gy < 0 || gy >= grid.length) continue;
    const row = grid[gy];
    const rowW = runsWidth(row);
    let blk = block[r];
    let bw = runsWidth(blk);
    const bx = Math.max(0, x);
    if (x + bw <= 0 || bx >= rowW) continue;
    if (x < 0) { blk = sliceCols(blk, -x, bw + x); bw = runsWidth(blk); }
    if (bx + bw > rowW) { blk = clipRuns(blk, rowW - bx, false); bw = runsWidth(blk); }
    const left = bx > 0 ? sliceCols(row, 0, bx) : [];
    const right = bx + bw < rowW ? sliceCols(row, bx + bw, rowW - bx - bw) : [];
    let merged = [...left, ...blk, ...right];
    const mw = runsWidth(merged);
    if (mw < rowW) merged.push({ t: ' '.repeat(rowW - mw), s: merged.length ? merged[merged.length - 1].s : null });
    else if (mw > rowW) merged = clipRuns(merged, rowW, false);
    grid[gy] = merged;
  }
}

function tooSmallRows(cols, rows) {
  const out = [];
  for (let r = 0; r < rows; r++) out.push(fitRuns([], cols));
  const msg = ['Terminal is a bit small', 'Resize to at least 44 × 14', '', 'or run:  cas --plain'];
  const top = Math.max(0, Math.floor((rows - msg.length) / 2));
  msg.forEach((m, i) => {
    const y = top + i; if (y >= rows) return;
    const w = strWidth(m); if (w > cols) return;
    out[y] = fitRuns([...Array(Math.floor((cols - w) / 2)).fill(run(' ', null)), run(m, i === 0 ? { fg: P.accent, b: true } : { fg: P.dim })], cols);
  });
  return out;
}

/* ── palette + modals ─────────────────────────────────────────────────────── */
// Ceiling on how much queued text a single busy period will hold.
const MAX_QUEUED_CHARS = 16000;
const COMMANDS = [
  { cmd: '/model [name]', desc: 'Pick the Claude model for new replies (no name → picker)' },
  { cmd: '/effort [level]', desc: 'Pick thinking effort: low, medium, high, extra, max, default' },
  { cmd: '/new', desc: 'Start a fresh conversation' },
  { cmd: '/chats', desc: 'Reopen a past conversation' },
  { cmd: '/open <number>', desc: 'Reopen a past conversation by number (see /chats)' },
  { cmd: '/accounts', desc: 'Switch to another account' },
  { cmd: '/add [name] [claude|google]', desc: 'Add an account and open its sign-in window' },
  { cmd: '/use <name>', desc: 'Make an account active' },
  { cmd: '/login <name>', desc: 'Reopen an account’s sign-in window' },
  { cmd: '/reset <name>', desc: 'Clear a limit flag and re-check it' },
  { cmd: '/auto [on|off]', desc: 'Auto-switch when an account runs out' },
  { cmd: '/stop', desc: 'Stop the reply in progress (also Esc)' },
  { cmd: '/app', desc: 'Open the app window' },
  { cmd: '/clear', desc: 'Repaint the screen' },
  { cmd: '/help', desc: 'This help, and every shortcut' },
  { cmd: '/quit', desc: 'Close the terminal interface' },
];
const SHORTCUTS = [
  ['Enter', 'send (queues while Claude is answering)'],
  ['Shift+Enter', 'new line'],
  ['/', 'command palette (or Ctrl+P)'],
  ['Ctrl+O', 'reopen a past conversation'],
  ['Ctrl+N', 'new conversation'],
  ['Tab', 'browse chats and accounts (← → switch)'],
  ['PgUp / PgDn', 'scroll the conversation'],
  ['Ctrl+C', 'stop the reply, or press twice to quit'],
];
// Mirror store.js's option lists; the live /api/state also supplies
// modelChoices/effortChoices so the picker stays in step with the app.
const MODEL_CHOICES = [
  'default',
  'Sonnet 5.6', 'Fable 5.2', 'Opus 5.6', 'Haiku 5.5',
  'Fable 5.1', 'Fable 5', 'Opus 5.5', 'Opus 5', 'Opus 4.8', 'Opus 4.7',
  'Opus 4.6', 'Opus 4.3', 'Opus 3', 'Sonnet 5.5', 'Sonnet 5',
];
const EFFORT_CHOICES = ['default', 'Low', 'Medium', 'High', 'Extra', 'Max'];
function modelChoices(state) {
  const live = state && state.modelChoices;
  return Array.isArray(live) && live.length ? live : MODEL_CHOICES;
}
function effortChoices(state) {
  const live = state && state.effortChoices;
  return Array.isArray(live) && live.length ? live : EFFORT_CHOICES;
}
function matchChoice(list, raw, aliasDefault) {
  const q = String(raw || '').trim().toLowerCase();
  if (!q) return null;
  if (q === 'default' || (aliasDefault && (q === 'claude' || q === 'auto'))) return list.includes('default') ? 'default' : null;
  const exact = list.find((c) => String(c).toLowerCase() === q);
  if (exact) return exact;
  const hits = list.filter((c) => String(c).toLowerCase().startsWith(q));
  return hits.length ? hits[0] : null;
}
/** Compact model · effort label shown in the composer toolbar. */
function prefLabel(state) {
  const s = (state && state.settings) || {};
  const m = s.modelPreference && s.modelPreference !== 'default' ? s.modelPreference : 'Claude';
  const e = s.effortPreference && s.effortPreference !== 'default' ? s.effortPreference : '';
  return m + (e ? ' · ' + e : '');
}

function paletteTitle(p) {
  if (p.type === 'chats') return 'Conversations';
  if (p.type === 'accounts') {
    if (p.pick === 'login') return 'Sign in — pick an account';
    if (p.pick === 'reset') return 'Reset limit — pick an account';
    return 'Accounts';
  }
  if (p.type === 'help') return 'Help';
  if (p.type === 'models') return 'Model';
  if (p.type === 'effort') return 'Effort';
  return 'Commands';
}

function paletteItems(p, state, ctx) {
  const q = String(p.query || '').trim().toLowerCase();
  const has = (s) => String(s || '').toLowerCase().includes(q);
  const out = [];
  if (p.type === 'command') {
    for (const c of COMMANDS) if (!q || has(c.cmd) || has(c.desc)) out.push({ label: c.cmd, hint: c.desc, cmd: c.cmd });
    // No catalog match: let the palette run whatever was typed as a raw slash
    // command, so shorthand like "/use Main" or "/model opus" still lands.
    if (q && !out.length) {
      const raw = String(p.query || '').trim().replace(/^\/+/, '');
      out.push({ label: '/' + raw, hint: 'run this command as typed', cmd: '/' + raw });
    }
  } else if (p.type === 'chats') {
    for (const c of (state.chatHistory || [])) {
      const title = String(c.title || 'Untitled chat').replace(/\s+/g, ' ').trim() || 'Untitled chat';
      if (q && !has(title)) continue;
      out.push({ label: title, hint: fmtWhen(c.updatedAt, ctx.now) + (c.id === state.currentChatId ? ' · open' : ''), chatId: c.id });
    }
    if (!out.length && !q) out.push({ label: 'No past conversations yet', hint: '', muted: true });
  } else if (p.type === 'accounts') {
    for (const a of (state.accounts || [])) {
      if (q && !has(a.Name) && !has(a.Email)) continue;
      out.push({ label: a.Name, hint: shortStatus(a, state, ctx.now) + (a.isCurrent ? ' · active' : ''), hintTone: statusOf(a, ctx.now).fg, accountId: a.Id });
    }
    if (!out.length && !q) out.push({ label: 'No accounts yet — try /add', hint: '', muted: true });
  } else if (p.type === 'models' || p.type === 'effort') {
    const isModel = p.type === 'models';
    const list = isModel ? modelChoices(state) : effortChoices(state);
    const settings = (state && state.settings) || {};
    const cur = (isModel ? settings.modelPreference : settings.effortPreference) || 'default';
    for (const c of list) {
      const label = c === 'default' ? (isModel ? 'Claude default' : 'Default') : c;
      const hint = c === cur ? 'current' : c === 'default' ? (isModel ? 'let Claude choose' : 'Claude decides') : '';
      if (q && !has(label) && !has(c) && !has(hint)) continue;
      out.push({ label, hint: hint || ' ', cmd: (isModel ? '/model ' : '/effort ') + c });
    }
  } else if (p.type === 'help') {
    for (const c of COMMANDS) if (!q || has(c.cmd) || has(c.desc)) out.push({ label: c.cmd, hint: c.desc, cmd: c.cmd });
    if (!q) for (const [k, d] of SHORTCUTS) out.push({ label: k, hint: d, key: true });
  }
  return out;
}

function buildModalContent(overlay, state, ctx, innerW) {
  if (overlay.type === 'confirm') {
    const lines = [];
    for (const l of wrapRuns([run(overlay.message || '', { fg: P.text })], innerW)) lines.push(l);
    lines.push([]);
    const yes = overlay.yesLabel || 'Confirm', no = overlay.noLabel || 'Cancel';
    // buttons: [ Confirm ]  [ Cancel ]  with key hints underneath
    const btnYes = [run(' ' + yes + ' ', { bg: P.accent, fg: P.onAccent, b: true })];
    const btnNo = [run(' ' + no + ' ', { bg: P.selBg, fg: P.text, b: true })];
    lines.push([run('['), ...btnYes, run(']'), run('   '), run('['), ...btnNo, run(']')]);
    lines.push([]);
    lines.push([run('y', { fg: P.accent, b: true }), run(' confirm', { fg: P.dim }), run('   ·   ', { fg: P.faint }), run('n', { fg: P.accent, b: true }), run(' / ', { fg: P.dim }), run('Esc', { fg: P.accent, b: true }), run(' cancel', { fg: P.dim })]);
    return lines;
  }
  return [];
}

function renderModal(ui, state, cols, rows, ctx) {
  const overlay = ui.overlay;
  if (!overlay) return null;
  if (overlay.type === 'confirm') {
    const bw = Math.min(cols - 6, 62);
    const innerW = bw - 4;
    const content = buildModalContent(overlay, state, ctx, innerW);
    const bh = content.length + 4;
    const bx = Math.max(0, Math.floor((cols - bw) / 2)), by = Math.max(1, Math.floor((rows - bh) / 2));
    return { bx, by, bw, bh, content, title: overlay.title || 'Confirm', kind: 'confirm' };
  }
  if (overlay.type === 'confirm') return null;
  // Palettes and help share one modal: a filter line (palettes only) + a list.
  {
    const isHelp = overlay.type === 'help';
    const items = paletteItems(overlay, state, ctx);
    const sel = Math.max(0, Math.min(items.length - 1, overlay.sel | 0));
    const bw = Math.min(cols - 6, 84), innerW = bw - 4;
    const maxVis = Math.min(isHelp ? 22 : 8, Math.max(1, rows - (isHelp ? 8 : 12)));
    let start = 0;
    if (sel >= start + maxVis) start = sel - maxVis + 1;
    if (sel < start) start = sel;
    // Narrow modals drop the description column: labels only, and the selected
    // row's description moves to the footer.
    const twoCol = innerW >= 58;
    const labelCol = twoCol ? Math.min(isHelp ? 31 : 34, Math.max(10, ...items.map((it) => strWidth(it.label)))) + 2 : 0;
    const hintCol = twoCol ? Math.max(0, innerW - 2 - labelCol) : 0;
    const content = [];
    const q = overlay.query || '';
    if (isHelp) {
      content.push(fitRuns([run('Chat here and the app window follows. ', { fg: P.dim }), run('Enter', { fg: P.text, b: true }), run(' sends, ', { fg: P.dim }), run('Ctrl+P', { fg: P.text, b: true }), run(' opens commands.', { fg: P.dim })], innerW));
      content.push([run('─'.repeat(innerW), { fg: P.border })]);
    } else {
      const caret = { bg: P.accent, fg: P.onAccent };
      const search = q
        ? [run(' ', caret), run(' ' + q, { fg: P.bright }), run('\u00a0', caret)]
        : [run('\u00a0', caret), run('  type to filter…', { fg: P.faint, i: true })];
      content.push(fitRuns(search, innerW));
      content.push([run('─'.repeat(innerW), { fg: P.border })]);
    }
    const vis = items.slice(start, start + maxVis);
    if (!vis.length) content.push([run('  no matches', { fg: P.faint, i: true })]);
    // One label column, one description column — the same grid for every palette.
    vis.forEach((it, vi) => {
      const i = start + vi, isSel = i === sel;
      const hintW = it.hint && twoCol ? hintCol : 0;
      const labelW = it.hint && twoCol ? labelCol : innerW - 2;
      const labelTone = it.muted ? { fg: isSel ? P.dim : P.faint, i: true }
        : it.key ? { fg: P.accent2, b: isSel }
        : isHelp && it.cmd ? { fg: P.accent, b: isSel }
        : { fg: isSel ? P.bright : P.text, b: !!isSel };
      const hintTone = it.hintTone || (isSel ? P.dim : P.faint);
      const marker = [run(isSel ? '▸ ' : '  ', isSel ? { fg: P.accent, b: true } : null)];
      const label = fitRuns([run(it.label, labelTone)], labelW);
      const hint = hintW > 0 ? fitRuns([run(it.hint, { fg: hintTone })], hintW) : [];
      let row = fitRuns([...marker, ...label, ...hint], innerW);
      if (isSel) row = withBase(row, { bg: P.selBg });
      content.push(row);
    });
    content.push([]);
    const foot = overlay.type === 'help'
      ? [run('↑↓ scroll', { fg: P.faint }), run('  ·  ', { fg: P.faint }), run('Esc', { fg: P.dim, b: true }), run(' close', { fg: P.faint })]
      : [run('↑↓', { fg: P.dim, b: true }), run(' move  ', { fg: P.faint }), run('Enter', { fg: P.dim, b: true }), run(' pick  ', { fg: P.faint }), run('Esc', { fg: P.dim, b: true }), run(' close', { fg: P.faint })];
    const count = items.length ? (Math.min(start + maxVis, items.length)) + ' of ' + items.length : '';
    const selItem = items.length ? items[sel] : null;
    const rightNote = !twoCol && selItem && selItem.hint
      ? clipRuns([run(selItem.hint, { fg: selItem.hintTone || P.dim })], Math.max(0, innerW - runsWidth(foot) - 2), false)
      : (count ? [run(count, { fg: P.faint })] : []);
    content.push(alignLR(foot, rightNote, innerW));
    const bh = content.length + 2;
    const bx = Math.max(0, Math.floor((cols - bw) / 2)), by = Math.max(0, Math.floor((rows - bh) / 2));
    return { bx, by, bw, bh, content, title: paletteTitle(overlay), kind: 'palette' };
  }
  return null;
}

/* ── status row ───────────────────────────────────────────────────────────── */
function buildStatusRow(state, ui, width, ctx) {
  const conn = ui.conn || 'off';
  const connTone = conn === 'on' ? P.green : conn === 'connecting' ? P.amber : conn === 'demo' ? P.blue : P.red;
  const connLabel = conn === 'on' ? 'Connected' : conn === 'connecting' ? 'Connecting…' : conn === 'demo' ? 'Demo' : 'Offline';
  const left = [run(' ', null), run('● ', { fg: connTone }), run(connLabel, { fg: conn === 'on' ? P.dim : connTone })];
  const busy = !!(state.generating || state.switching || state.resetting);
  const pairs = [];
  if (busy) pairs.push(['Esc', 'stop']);
  if (!ui.overlay) {
    pairs.push(['Tab', 'panes'], ['←→', 'accounts'], ['^P', 'commands'], ['^O', 'chats'], ['^N', 'new'], ['/', 'help']);
  } else {
    pairs.push(['Esc', 'close']);
  }
  const mkPair = ([k, d]) => [run(k, { fg: P.dim, b: true }), run(' ' + d, { fg: P.faint })];
  const sep = [run('  ·  ', { fg: P.borderHi })];
  const version = [run('Claude Switcher' + (state.versionName ? ' v' + state.versionName : '') + ' ', { fg: P.faint })];
  // Fit as many key pairs as possible between the left chip and the version.
  let right = [...version];
  const avail = width - runsWidth(left) - 1;
  for (let n = pairs.length; n >= 0; n--) {
    const cand = [];
    for (let i = 0; i < n; i++) { if (i) cand.push(...sep); cand.push(...mkPair(pairs[i])); }
    if (runsWidth(cand) + runsWidth(right) <= avail) { right = [...cand, ...(cand.length && runsWidth(version) + 2 <= width ? sep : []), ...version]; break; }
  }
  const base = fitRuns(alignLR(left, right, width), width);
  return withBase(base, { bg: P.bg });
}

/* ── renderFrame ──────────────────────────────────────────────────────────── */
/**
 * Render the complete screen. Returns { rows: string[] (ANSI), plain: string[] }.
 * ctx: { now, tick } — injectable for snapshot tests.
 */
/** Shared layout maths so scrolling and rendering always agree. */
function layoutMetrics(state, ui, cols, rows, ctx) {
  const sideGap = cols >= 96 ? 2 : 1;
  const sideW = cols >= 118 ? 32 : cols >= 86 ? 28 : cols >= 70 ? 24 : 21;
  const chatX = sideW + sideGap, chatW = cols - chatX;
  // On very short terminals the slim banner would leave no room to read the
  // conversation — the header chip already carries the same busy state.
  const banner = rows >= 18 ? bannerSpec(state, ctx.now, ui) : null;
  const bannerH = banner ? 3 : 0;
  const compInnerW = chatW - 4;
  const compLines = buildComposerContent(state, ui, compInnerW, ctx).length;
  // Never let the composer push the conversation (or itself) off screen on a
  // short terminal: leave 3 rows for the header, the status row and a minimum
  // chat pane.
  const maxComposerH = Math.max(3, rows - 7 - bannerH);
  const composerH = Math.min(compLines + 2, maxComposerH);
  const chatH = Math.max(3, rows - 3 - bannerH - composerH - 1);
  return {
    sideGap, sideW, chatX, chatW, banner, bannerH, compInnerW, compLines, composerH, chatH,
    chatInnerW: chatW - 4, chatInnerH: chatH - 2, textH: Math.max(1, chatH - 3),
  };
}

function renderFrame(state, ui, cols, rows, ctx) {
  ctx = { now: Date.now(), tick: (ui && ui.tick) || 0, ...(ctx || {}) };
  ui = ui || {};
  if (cols < 44 || rows < 14) {
    // Small windows get a centred "resize me" message. Emit it the same way as
    // a normal frame so frameToString() gets strings in both rows and plain.
    const small = tooSmallRows(cols, rows);
    return { rows: small.map((row) => emitRow(row)), plain: small.map((row) => row.map((r) => r.t).join('')) };
  }
  const grid = [];
  for (let i = 0; i < rows; i++) grid.push(withBase(fitRuns([], cols), { bg: P.bg }));

  const M = layoutMetrics(state, ui, cols, rows, ctx);
  const { sideW, chatX, chatW, banner, bannerH, composerH } = M;
  const headerH = 3;
  const chatY = headerH + bannerH;
  const chatH = M.chatH, compY = chatY + chatH;

  // sidebar
  const sideInnerW = sideW - 4;
  ui.sideMaxChats = Math.max(1, Math.min(5, Math.floor((rows - 22) / 1) + 2));
  ui.sideMaxAccounts = Math.max(1, Math.min(4, Math.floor((rows - 26) / 2) + 1));
  const sideLines = buildSidebar(state, sideInnerW, rows - 2, ui, ctx);
  const side = boxRows(sideW, rows, { bg: P.panel, border: P.border, focused: ui.focus === 'sidebar' }, sideLines);
  overlayBlock(grid, 0, 0, side);

  // header
  const headerLine = buildHeader(state, chatW - 4, ui, ctx);
  const header = boxRows(chatW, headerH, { bg: P.panel, border: P.border }, [headerLine]);
  overlayBlock(grid, chatX, 0, header);

  // banner
  if (banner) {
    const bLine = buildBanner(banner, chatW - 4, ctx.tick);
    const bBg = { busy: P.raised, done: P.bannerDone, switched: P.bannerInfo, warn: P.bannerWarn, err: P.bannerErr, info: P.bannerInfo }[banner.key] || P.raised;
    const bannerBox = boxRows(chatW, 3, { bg: bBg, border: mix(bBg, P.borderHi, 0.5) }, [bLine]);
    overlayBlock(grid, chatX, headerH, bannerBox);
  }

  // conversation pane — one blank row at the top so text never hugs the border
  const chatInnerW = M.chatInnerW, textH = M.textH;
  const visibleMsgs = (state.conversation || []).filter((m) => m && !m.hidden &&
    ((m.role === 'system' && String(m.text || '').trim()) ||
     ((m.role === 'user' || m.role === 'assistant') && (String(m.text || '').trim() || m.streaming))));
  const idle = !visibleMsgs.length && !(state.generating || state.switching || state.resetting);
  const chatScroll = (ui.chat && ui.chat.scroll) | 0;
  let textLines, scrolled = 0;
  if (idle) {
    textLines = welcomeLines(state, chatInnerW, textH, ctx);
    for (let i = 0; i < textH; i++) textLines[i] = textLines[i] || fitRuns([], chatInnerW);
    textLines = textLines.slice(0, textH);
  } else {
    const allLines = buildTranscript(state, chatInnerW, ctx);
    const total = allLines.length;
    const maxScroll = Math.max(0, total - textH);
    scrolled = Math.max(0, Math.min(maxScroll, chatScroll));
    const start = Math.max(0, total - textH - scrolled);
    const slice = allLines.slice(start, start + textH);
    textLines = [];
    // Short conversations sit on the bottom edge, like a chat should.
    if (scrolled === 0) for (let i = textH - slice.length; i > 0; i--) textLines.push([]);
    for (const l of slice) textLines.push(l);
    while (textLines.length < textH) textLines.push([]);
    textLines = textLines.slice(0, textH);
  }
  const paneLines = [[], ...textLines];
  const chatTitle = currentChatTitle(state);
  const more = scrolled > 0 ? '↑ ' + scrolled + ' more line' + (scrolled === 1 ? '' : 's') : '';
  const chatBox = boxRows(chatW, chatH, {
    bg: P.panel, border: P.border, title: chatTitle, titleRight: more || (idle ? '' : ''),
    titleBg: P.panel, titleFg: P.text,
  }, paneLines);
  overlayBlock(grid, chatX, chatY, chatBox);

  // composer
  let compContent = buildComposerContent(state, ui, M.compInnerW, ctx);
  if (compContent.length > composerH - 2) {
    // Trimmed for a short terminal: keep the top input lines and the toolbar row.
    compContent = [...compContent.slice(0, Math.max(0, composerH - 3)), compContent[compContent.length - 1]];
  }
  const compBox = boxRows(chatW, composerH, { bg: P.raised, border: P.border, focused: ui.focus === 'composer' && !ui.overlay }, compContent);
  overlayBlock(grid, chatX, compY, compBox);

  // status row (a toast temporarily replaces it, so nothing is ever covered)
  const toast = ui.toast && ui.toast.msg ? ui.toast : null;
  if (toast) {
    const tone = toast.tone === 'error' ? ['#3a1e1a', P.red] : toast.tone === 'ok' ? ['#1b2a1e', P.green] : toast.tone === 'info' ? ['#2d2019', P.accent2] : ['#30251a', P.amber];
    const glyph = toast.tone === 'error' ? '✗ ' : toast.tone === 'ok' ? '✓ ' : toast.tone === 'info' ? '● ' : '● ';
    const msg = clipRuns([run(glyph + String(toast.msg), { fg: tone[1], b: true })], Math.max(8, cols - 8));
    const w = Math.min(cols, runsWidth(msg) + 6);
    const pad = Math.max(0, Math.floor((cols - w) / 2));
    overlayBlock(grid, 0, rows - 1, [withBase(fitRuns([run(' '.repeat(pad) + '  ', null), ...msg, run('  ', null)], cols), { bg: tone[0] })]);
  } else {
    const statusRow = buildStatusRow(state, ui, cols, ctx);
    overlayBlock(grid, 0, rows - 1, [statusRow]);
  }

  // overlay (palette / help / confirm)
  const modal = ui.overlay ? renderModal(ui, state, cols, rows, ctx) : null;
  if (modal) {
    overlayBlock(grid, modal.bx + 2, modal.by + 1, shadowBlock(modal.bw, modal.bh));
    const mBg = modal.kind === 'confirm' ? P.raised : P.panel;
    const mBox = boxRows(modal.bw, modal.bh, { bg: mBg, border: P.borderHi, title: modal.title, titleFg: P.accent2, titleBg: mBg, titleRight: modal.kind === 'palette' ? '' : '' }, modal.content);
    overlayBlock(grid, modal.bx, modal.by, mBox);
  }

  const plain = grid.map((row) => row.map((r) => r.t).join(''));
  const ansi = grid.map((row) => emitRow(row));
  return { rows: ansi, plain };
}

/** Render a frame to a single printable string (used by --snapshot and tests). */
function frameToString(frame, color) {
  if (color === false || !COLOR) return frame.plain.join('\n');
  return frame.rows.join('\n');
}

/* ════════════════════════════════════════════════════════════════════════════
 *  Local server client
 * ════════════════════════════════════════════════════════════════════════════ */
// Switching accounts, opening a sign-in window and resetting a chat all drive
// a real browser under the hood and routinely take longer than the 8 s default
// — a short timeout rejected the call before the app had finished the work.
const API_TIMEOUT_MS = 8000;
const API_SLOW_MS = 90000;
function api(port, method, pathname, body, timeoutMs) {
  return new Promise((resolve, reject) => {
    const payload = body === undefined ? null : Buffer.from(JSON.stringify(body), 'utf8');
    const headers = { Origin: 'http://127.0.0.1:' + port, Accept: 'application/json' };
    if (payload) { headers['Content-Type'] = 'application/json'; headers['Content-Length'] = payload.length; }
    const req = http.request({ host: '127.0.0.1', port, method, path: pathname, headers, timeout: timeoutMs || API_TIMEOUT_MS }, (res) => {
      let buf = '';
      res.setEncoding('utf8');
      res.on('data', (c) => { buf += c; });
      res.on('error', reject);
      res.on('end', () => {
        let data = null;
        try { data = buf ? JSON.parse(buf) : null; } catch { data = null; }
        if (res.statusCode >= 200 && res.statusCode < 300) resolve(data || {});
        else reject(new Error((data && data.error) || ('The app answered with HTTP ' + res.statusCode + '.')));
      });
    });
    req.on('timeout', () => req.destroy(new Error('The app did not answer in time.')));
    req.on('error', reject);
    if (payload) req.write(payload);
    req.end();
  });
}
function tuiClientId() { return 'tui-' + Date.now().toString(36) + '-' + Math.random().toString(36).slice(2, 10); }

/** Subscribe to /api/events. Returns { close() }. Reconnects on its own. */
function subscribeEvents(port, onState, onStatus) {
  let closed = false, req = null, buf = '', retryTimer = null, retryDelay = 600, idleTimer = null;
  const IDLE_MS = 75000; // server pings every 15s; three missed means a dead socket
  const clearIdle = () => { if (idleTimer) { clearTimeout(idleTimer); idleTimer = null; } };
  const schedule = () => {
    clearIdle();
    if (closed) return;
    onStatus && onStatus('connecting');
    if (retryTimer) return;
    retryTimer = setTimeout(() => { retryTimer = null; connect(); }, retryDelay);
    retryDelay = Math.min(4000, Math.round(retryDelay * 1.6));
  };
  const armIdle = () => {
    clearIdle();
    if (closed) return;
    idleTimer = setTimeout(() => {
      idleTimer = null;
      // A half-open TCP connection never fires 'close' or 'error'; destroy it so
      // the normal reconnect path runs and the TUI does not freeze on stale data.
      try { if (res) res.destroy(); } catch { /* ignore */ }
      try { if (req) req.destroy(); } catch { /* ignore */ }
      schedule();
    }, IDLE_MS);
  };
  let res = null;
  const connect = () => {
    if (closed) return;
    req = http.request({ host: '127.0.0.1', port, path: '/api/events', method: 'GET', headers: { Accept: 'text/event-stream', Origin: 'http://127.0.0.1:' + port } }, (r) => {
      if (r.statusCode !== 200) { r.resume(); schedule(); return; }
      res = r;
      buf = ''; retryDelay = 600;
      armIdle();
      r.setEncoding('utf8');
      onStatus && onStatus('on');
      r.on('data', (chunk) => {
        armIdle();
        buf += chunk;
        let idx;
        while ((idx = buf.indexOf('\n\n')) >= 0) {
          const block = buf.slice(0, idx); buf = buf.slice(idx + 2);
          const data = block.split('\n').filter((l) => l.startsWith('data:')).map((l) => l.slice(5).trim()).join('\n');
          if (!data) continue;
          try { onState(JSON.parse(data)); } catch { /* ignore malformed frame */ }
        }
      });
      r.on('end', schedule); r.on('close', schedule); r.on('error', schedule);
    });
    req.on('error', schedule);
    req.end();
  };
  connect();
  return { close() { closed = true; clearIdle(); if (retryTimer) clearTimeout(retryTimer); try { req && req.destroy(); } catch { /* ignore */ } } };
}

/* ════════════════════════════════════════════════════════════════════════════
 *  Demo state (for `--demo`, snapshot tests and README screenshots)
 * ════════════════════════════════════════════════════════════════════════════ */
function demoState(now) {
  const H = 3600e3, M = 60e3, D = 24 * H;
  return {
    app: 'claude-auto-switcher', version: TUI_VERSION_NUM, versionName: TUI_VERSION,
    accounts: [
      { Id: 'a1', Name: 'Main', Email: 'sigmaboit@yahoo.com', Type: 'claude', Status: 'limited', LimitedUntil: new Date(now + 2 * H + 14 * M).toISOString(), isCurrent: true, view: { state: 'limited' } },
      { Id: 'a2', Name: 'Backup', Email: 'backup.work@gmail.com', Type: 'google', Status: 'ready', isCurrent: false, view: { state: 'ready' } },
      { Id: 'a3', Name: 'Night owl', Email: 'night.owl@proton.me', Type: 'claude', Status: 'expired', isCurrent: false, view: { state: 'expired' } },
    ],
    currentId: 'a1',
    settings: { autoSwitch: true },
    switching: null,
    notice: { id: 3, kind: 'switched', title: 'Switched to Backup', body: 'Main is out of usage. The next reply carries the conversation over.', at: now - 3000 },
    lastTurn: null, generating: false, phase: '', resetting: '',
    conversation: [
      { id: 'm1', role: 'user', text: 'Can you refactor the upload endpoint in server.js so it streams files instead of buffering them in memory?', ts: now - 9 * M },
      { id: 'm2', role: 'assistant', accountName: 'Main', streaming: false, ts: now - 9 * M + 8000, text: "Sure — here's the plan:\n\n1. Replace the `multer.memoryStorage` middleware with a streaming pass-through.\n2. Pipe the request **straight into the S3 upload**.\n3. Abort the S3 upload when the client disconnects.\n\n```js\nconst upload = multer({ storage: multer.diskStorage({ destination: '/tmp/uploads' }) });\n```\n\nWant me to start with the route handler?" },
      { id: 'm3', role: 'system', text: 'Switched to Backup — Main is out of usage. The conversation carries over with your next message.', ts: now - 5 * M },
      { id: 'm4', role: 'user', text: 'Also make sure errors come back as JSON instead of HTML.', ts: now - 5 * M + 2000 },
    ],
    chatHistory: [
      { id: 'c1', title: 'Refactor upload endpoint', updatedAt: now - 120000 },
      { id: 'c2', title: 'Postgres migration plan', updatedAt: now - 26 * H },
      { id: 'c3', title: 'Regex for log timestamps', updatedAt: now - 3 * D },
    ],
    currentChatId: 'c1',
    logs: [], browser: '', dataDir: '',
  };
}

/* ════════════════════════════════════════════════════════════════════════════
 *  Plain mode — for pipes, scripts and terminals that want a transcript
 * ════════════════════════════════════════════════════════════════════════════ */
// Slash commands print through this sink; runPlain() points it at its own
// output stream so tests and embedders never have to steal process.stdout.
let plainSink = null;
function plainOut() { return plainSink || process.stdout; }

async function runPlain(port, opts) {
  opts = opts || {};
  const out = opts.out || process.stdout;
  const inp = opts.in || process.stdin;
  const prevSink = plainSink;
  plainSink = out;
  // Colour only when a terminal will render it. Inside cas.exe stdout is a pipe
  // and CAS_TTY=1 marks a console; redirected output stays plain text.
  const useColor = COLOR && (out.isTTY === true || process.env.CAS_TTY === '1');
  const c = (t, s) => (useColor ? sgr(s) + t + RESET : t);
  const W = () => Math.max(50, Math.min(100, (out.columns || 90) - 2));
  const say = (s) => out.write(s + '\n');
  let state = null, closed = false;
  const printed = new Set();
  const pending = new Map(); // streaming assistant id -> last text
  let lastNoticeId = null, sawNotice = false, lastBusy = false, lastInputAt = Date.now();

  say(c('✻ Claude Switcher', { fg: P.accent, b: true }) + c('  ·  terminal mode  ·  /help for commands', { fg: P.dim }));

  const flushAssistant = (m) => {
    if (printed.has(m.id)) return;
    printed.add(m.id);
    pending.delete(m.id);
    say('');
    say(c('✻ Claude', { fg: P.accent2, b: true }) + (m.accountName ? c('  via ' + m.accountName, { fg: P.dim }) : '') + (m.ts ? c('  ' + fmtClock(m.ts), { fg: P.faint }) : ''));
    const body = mdLines(String(m.text || ''), W() - 2);
    for (const l of body) say('  ' + l.map((r) => c(r.t, r.s)).join(''));
    say('');
  };
  const absorb = (nextState) => {
    state = nextState;
    const msgs = (state.conversation || []).filter((m) => m && !m.hidden && ['user', 'assistant', 'system'].includes(m.role));
    for (const m of msgs) {
      const text = String(m.text || '');
      if (!text.trim()) continue;
      if (m.role === 'assistant' && m.streaming) { pending.set(m.id, text); continue; }
      if (printed.has(m.id)) continue;
      if (m.role === 'user') {
        printed.add(m.id);
        say('');
        say(c('▎ You', { fg: P.accent, b: true }) + c('  ' + fmtClock(m.ts || Date.now()), { fg: P.faint }));
        for (const l of wrapRuns([run(text, { fg: P.text })], W() - 2)) say('  ' + l.map((r) => c(r.t, r.s)).join(''));
      } else if (m.role === 'system') {
        printed.add(m.id);
        say(c('── ' + text + ' ──', { fg: P.dim, i: true }));
      } else {
        flushAssistant(m);
      }
    }
    // an assistant message that vanished mid-stream (error / retry) is simply forgotten
    for (const id of [...pending.keys()]) if (!msgs.some((m) => m.id === id && m.streaming)) pending.delete(id);
    const n = state.notice;
    if (n && n.id) {
      if (sawNotice && n.id !== lastNoticeId) {
        const k = noticeBannerKind(n);
        say(c((k.icon || '•') + ' ', { fg: k.tone, b: true }) + c(n.title || '', { fg: k.tone, b: true }) + (n.body ? c(' — ' + n.body, { fg: P.dim }) : ''));
      }
      lastNoticeId = n.id; sawNotice = true;
    }
    const busy = !!(state.generating || state.switching || state.resetting);
    if (busy && !lastBusy) say(c('… ' + phaseLabel(state), { fg: P.accent }));
    lastBusy = busy;
  };

  const demo = !!opts.demo;
  const sub = demo ? { close() {} } : subscribeEvents(port, absorb, (st) => { if (st === 'connecting') say(c('… reconnecting', { fg: P.faint })); });
  if (demo) {
    say(c('demo mode — nothing is sent to Claude', { fg: P.faint, i: true }));
    absorb(demoState(Date.now()));
  } else {
    try { absorb(await api(port, 'GET', '/api/state')); } catch (e) { say(c('Could not reach the app: ' + e.message, { fg: P.red })); }
  }

  const rl = require('readline').createInterface({ input: inp, output: out, terminal: !!inp.isTTY, prompt: '' });
  const prompt = () => { if (inp.isTTY) { out.write(c('› ', { fg: P.accent, b: true })); } };
  if (inp.isTTY) prompt();
  let queue = Promise.resolve();
  rl.on('line', (line) => {
    queue = queue.then(async () => {
      const text = line.trim();
      if (text) {
        try {
          if (text.startsWith('/')) {
            if (demo && !/^\/(help|exit|quit)\b/i.test(text)) say(c('demo mode — commands are read-only here', { fg: P.amber }));
            else await runPlainCommand(text, port, state);
          } else if (demo) {
            say(c('demo mode — nothing is sent to Claude', { fg: P.amber }));
          } else {
            await api(port, 'POST', '/api/chat/send', { text, clientId: tuiClientId() });
          }
        } catch (e) { say(c('✗ ' + e.message, { fg: P.red })); }
      }
      if (inp.isTTY) prompt();
    });
  });
  await new Promise((resolve) => rl.on('close', resolve));
  // Piped input closes the stream before queued commands finish; let them run
  // to completion before closing the SSE connection.
  try { await queue; } catch { /* already reported */ }
  closed = true; sub.close(); void closed; void lastInputAt;
  plainSink = prevSink;
}

async function runPlainCommand(text, port, state) {
  const [cmd, ...rest] = text.split(/\s+/);
  const arg = rest.join(' ');
  const accts = (state && state.accounts) || [];
  const findAcc = (q) => {
    q = String(q || '').trim().toLowerCase();
    if (!q) return null;
    return accts.find((a) => a.Name.toLowerCase() === q) || accts.find((a) => a.Name.toLowerCase().startsWith(q)) || accts.find((a) => String(a.Email || '').toLowerCase().includes(q)) || null;
  };
  switch (cmd) {
    case '/help': return printPlainHelp();
    case '/quit': case '/exit': process.exit(0); return;
    case '/new': { await api(port, 'POST', '/api/chat/new', {}); return; }
    case '/chats': {
      const list = (state && state.chatHistory) || [];
      if (!list.length) return printPlain('No past conversations yet.');
      list.forEach((c, i) => printPlain(String(i + 1).padStart(2) + '. ' + (c.title || 'Untitled') + (c.id === state.currentChatId ? '  (open)' : '')));
      return printPlain('Reopen one with: /open <number>');
    }
    case '/open': case '/chat': {
      const list = (state && state.chatHistory) || [];
      const n = parseInt(arg, 10);
      if (!(n >= 1 && n <= list.length)) return printPlain('Usage: /open <number>  (see /chats)');
      await api(port, 'POST', '/api/chat/restore', { id: list[n - 1].id });
      return printPlain('Opened: ' + (list[n - 1].title || 'Untitled'));
    }
    case '/accounts':
      if (!accts.length) return printPlain('No accounts yet — use /add <name>.');
      accts.forEach((a) => printPlain((a.isCurrent ? '▸ ' : '  ') + a.Name + '  ·  ' + shortStatus(a, state, Date.now()) + (a.Email ? '  ·  ' + a.Email : '')));
      return;
    case '/use': {
      const a = findAcc(arg);
      if (!a) return printPlain('No account matched. See /accounts.');
      const r = await api(port, 'POST', '/api/accounts/' + a.Id + '/use', {}, API_SLOW_MS);
      if (r && r.login) return printPlain('Sign-in window opened for ' + a.Name + ' — finish in the browser, then /use ' + a.Name + '.');
      return printPlain(r && r.already ? a.Name + ' is already active.' : 'Switched to ' + a.Name + '.');
    }
    case '/login': { const a = findAcc(arg); if (!a) return printPlain('No account matched. See /accounts.'); await api(port, 'POST', '/api/accounts/' + a.Id + '/login', {}, API_SLOW_MS); return printPlain('Sign-in window opened for ' + a.Name + '.'); }
    case '/reset': { const a = findAcc(arg); if (!a) return printPlain('No account matched. See /accounts.'); await api(port, 'POST', '/api/accounts/' + a.Id + '/reset', {}, API_SLOW_MS); return printPlain(a.Name + ': limit flag cleared.'); }
    case '/add': {
      const parts = arg.split(/\s+/).filter(Boolean);
      let type = 'claude';
      if (parts.length > 1 && /^(claude|google)$/i.test(parts[parts.length - 1])) type = parts.pop().toLowerCase();
      const name = parts.join(' ') || ('Account ' + (accts.length + 1));
      await api(port, 'POST', '/api/accounts', { Name: name, Type: type }, API_SLOW_MS);
      return printPlain('Added ' + name + ' — finish signing in in the browser window that just opened.');
    }
    case '/model': {
      const raw = String(arg || '').trim();
      if (!raw) { printPlain('Model: ' + (((state && state.settings) || {}).modelPreference || 'default')); printPlain('Choices: ' + modelChoices(state).join(', ')); return printPlain('Use: /model <name>'); }
      const pick = matchChoice(modelChoices(state), raw, true);
      if (!pick) throw new Error('Unknown model "' + raw + '". Choices: ' + modelChoices(state).join(', '));
      await api(port, 'POST', '/api/settings', { modelPreference: pick });
      return printPlain('Model set to ' + (pick === 'default' ? 'Claude default' : pick) + ' — applies to new replies.');
    }
    case '/effort': {
      const raw = String(arg || '').trim();
      if (!raw) { printPlain('Effort: ' + (((state && state.settings) || {}).effortPreference || 'default')); printPlain('Choices: ' + effortChoices(state).join(', ')); return printPlain('Use: /effort <level>'); }
      const pick = matchChoice(effortChoices(state), raw, true);
      if (!pick) throw new Error('Unknown effort "' + raw + '". Choices: ' + effortChoices(state).join(', '));
      await api(port, 'POST', '/api/settings', { effortPreference: pick });
      return printPlain('Effort set to ' + (pick === 'default' ? 'Claude default' : pick) + ' — applies to new replies.');
    }
    case '/auto': {
      const a = String(arg || '').trim().toLowerCase();
      if (a && !/^(on|off|0|1|true|false|yes|no|toggle)$/.test(a)) throw new Error('Usage: /auto [on|off]');
      let on;
      if (!a || a === 'toggle') {
        let cur = false;
        try { const st = await api(port, 'GET', '/api/state'); cur = !!(st && st.settings && st.settings.autoSwitch); } catch { /* default off */ }
        on = !cur;
      } else on = /^(on|1|true|yes)$/.test(a);
      await api(port, 'POST', '/api/settings', { autoSwitch: on });
      return printPlain('Auto-switch ' + (on ? 'on' : 'off') + '.');
    }
    case '/stop': await api(port, 'POST', '/api/chat/stop', {}); return printPlain('Stopped.');
    case '/app': case '/window': await api(port, 'POST', '/api/shell/open', {}); return;
    case '/clear': if (plainOut().isTTY !== false) plainOut().write('\x1b[2J\x1b[H'); return;
    default: throw new Error('Unknown command ' + cmd + '. Try /help.');
  }
}
function printPlain(s) { plainOut().write(s + '\n'); }
function printPlainHelp() {
  printPlain('Commands:');
  for (const c of COMMANDS) printPlain('  ' + c.cmd.padEnd(34) + c.desc);
  printPlain('Shortcuts:');
  for (const [k, d] of SHORTCUTS) printPlain('  ' + k.padEnd(14) + d);
}

/* ════════════════════════════════════════════════════════════════════════════
 *  Interactive controller
 * ════════════════════════════════════════════════════════════════════════════ */
const DEMO_REPLY = "This is the terminal demo, so I'm not talking to Claude here — but everything else is real:\n\n- Panels, **bold**, `inline code` and lists are rendered right in your terminal\n- The spinner, streaming caret and status chips update live\n- Run `cas` to use your real accounts\n\n```sh\ncas            # full-screen chat in this terminal\ncas --plain    # line mode for scripts and pipes\n```";

class TuiApp {
  constructor(opts) {
    opts = opts || {};
    this.port = opts.port || APP_PORT;
    this.demo = !!opts.demo;
    this.out = opts.out || process.stdout;
    this.stdin = opts.in || process.stdin;
    // Tests drive a TuiApp by feeding bytes/Ui events directly; they turn the
    // process-wide streams off so raw mode and listeners never leak into the run.
    this.attachStreams = opts.attachStreams !== false;
    this.animations = opts.animations !== false;
    this.bellOn = opts.bell !== false;
    this.onExit = opts.onExit || (() => process.exit(0));
    this.state = null;
    this.ui = {
      input: '', cursor: 0, focus: 'composer',
      side: { kind: 'chats', sel: 0 }, overlay: null,
      chat: { scroll: 0, stick: true }, conn: this.demo ? 'demo' : 'connecting', tick: 0, toast: null,
      hist: [], histIdx: -1, draft: '',
    };
    this.cols = opts.cols || this.out.columns || 100; this.rows = opts.rows || this.out.rows || 30;
    this.lastPlain = null; this.lastAnsi = null; this.forceClear = false; this.renderTimer = null;
    this.spinTimer = null; this.slowTimer = null; this.toastTimer = null; this.noticeTimer = null;
    this.doneIds = new Set(); this.sawState = false; this.lastNoticeId = null;
    this.lastCtrlC = 0; this.stopped = false; this.sub = null;
    this.queued = null;
    this.demoTimers = [];
    if (this.demo) this.installDemo(demoState(Date.now()));
  }

  installDemo(state) {
    this.state = state;
    this.ui.conn = 'demo';
    this.sawState = true;
    this.lastNoticeId = state.notice ? state.notice.id : null;
    for (const m of state.conversation) if (m.role === 'assistant' && !m.streaming) this.doneIds.add(m.id);
  }

  busy() { const s = this.state; return !!(s && (s.generating || s.switching || s.resetting)); }

  /* ── state intake ─────────────────────────────────────────────────────── */
  onState(next) {
    if (!next || typeof next !== 'object' || Array.isArray(next)) return;
    // Normalise missing collections/settings so a partial or older state frame
    // never crashes rendering on `state.settings.autoSwitch` or `.map` calls.
    const base = (this.demo ? demoState(Date.now()) : {});
    next = {
      ...base,
      ...next,
      settings: { ...(base.settings || {}), ...(next.settings && typeof next.settings === 'object' && !Array.isArray(next.settings) ? next.settings : {}) },
      accounts: Array.isArray(next.accounts) ? next.accounts : (base.accounts || []),
      chatHistory: Array.isArray(next.chatHistory) ? next.chatHistory : (base.chatHistory || []),
      conversation: Array.isArray(next.conversation) ? next.conversation : (base.conversation || []),
    };
    const prev = this.state;
    const first = !this.sawState;
    this.sawState = true;
    this.state = next;
    if (this.ui.conn !== 'on') this.ui.conn = 'on';
    // conversation completions
    for (const m of next.conversation || []) {
      if (!m || m.role !== 'assistant' || m.streaming) continue;
      if (!String(m.text || '').trim() || this.doneIds.has(m.id)) continue;
      this.doneIds.add(m.id);
      if (!first && prev) this.chime('done');
    }
    // notices
    const n = next.notice;
    if (n && n.id) {
      if (this.lastNoticeId == null) this.lastNoticeId = n.id;
      else if (n.id !== this.lastNoticeId) {
        this.lastNoticeId = n.id;
        if (n.kind === 'switched') this.chime('switched');
        else if (n.kind === 'limit' || n.kind === 'exhausted' || n.kind === 'expired' || n.kind === 'error') this.chime('warn');
      }
    }
    // a chat that was switched or reset snaps back to the newest message
    if (!prev || prev.currentChatId !== next.currentChatId) { this.ui.chat.scroll = 0; this.ui.chat.stick = true; }
    else if (this.ui.chat.stick) this.ui.chat.scroll = 0;
    this.armNoticeTimer();
    this.syncTimers();
    // A message queued while Claude was answering goes out as soon as the
    // app reports idle again (and the account is usable).
    this.flushQueue();
    this.scheduleRender();
  }

  /** Send the queued message once nothing is in flight. */
  flushQueue() {
    if (this.queued && !this.busy()) {
      const q = this.queued; this.queued = null;
      this.act(() => this.deliver(q));
    }
  }

  setConn(status) {
    if (this.ui.conn === status) return;
    if (this.demo) return;
    this.ui.conn = status;
    if (status === 'on' && this.ui.toast && /^Waiting for Claude/.test(this.ui.toast.msg)) this.ui.toast = null;
    if (status === 'connecting' && !this.sawState) this.scheduleRender();
  }

  armNoticeTimer() {
    if (this.noticeTimer) { clearTimeout(this.noticeTimer); this.noticeTimer = null; }
    const n = this.state && this.state.notice;
    if (!n || !n.at) return;
    const k = noticeBannerKind(n);
    const left = n.at + k.ttl - Date.now();
    if (left > 0 && left < 60000) this.noticeTimer = setTimeout(() => { this.noticeTimer = null; this.renderNow(); }, left + 60);
  }

  needSpin() {
    const s = this.state, ui = this.ui;
    if (!s || !this.animations) return false;
    if (s.generating || s.switching || s.resetting) return true;
    if (ui.overlay) return false;
    if (ui.conn === 'connecting') return true;
    const spec = bannerSpec(s, Date.now(), ui);
    return !!(spec && spec.spin);
  }

  syncTimers() {
    const need = this.needSpin();
    if (need && !this.spinTimer) {
      this.spinTimer = setInterval(() => {
        if (this.stopped) return;
        this.ui.tick = (this.ui.tick + 1) % 100000;
        this.renderNow();
      }, 90);
    } else if (!need && this.spinTimer) {
      clearInterval(this.spinTimer); this.spinTimer = null;
    }
  }

  chime(kind) {
    if (!this.bellOn) return;
    if (kind === 'done') this.write('\x07');
    else if (kind === 'switched') this.write('\x07');
    else if (kind === 'warn') this.write('\x07');
  }

  write(s) { try { this.out.write(s); } catch { /* ignore */ } }

  /* ── lifecycle ────────────────────────────────────────────────────────── */
  async start() {
    if (!this.demo) {
      let gotLive = false;
      this.sub = subscribeEvents(this.port, (s) => { gotLive = true; this.onState(s); }, (st) => this.setConn(st));
      try {
        const snap = await api(this.port, 'GET', '/api/state', undefined, 4000);
        // An SSE frame may already be newer than this snapshot; never overwrite it.
        if (!gotLive) this.onState(snap);
      } catch (e) { if (!gotLive) { this.ui.conn = 'connecting'; this.toast('Waiting for Claude Switcher on port ' + this.port + '…', 'info'); } }
    } else if (!this.state) {
      // Demo mode drives the real key handlers and actions against sample data.
      this.state = demoState(Date.now());
    }
    if (this.out.columns) this.cols = this.out.columns;
    if (this.out.rows) this.rows = this.out.rows;
    if (this.attachStreams) {
      // Paint the warm base under the erase too, so a fresh screen never flashes
      // the terminal's default background between clears.
      const _bg = rgb(P.bg);
      this.write('\x1b[?1049h\x1b[?2004h\x1b[?25l\x1b[48;2;' + _bg[0] + ';' + _bg[1] + ';' + _bg[2] + 'm\x1b[2J\x1b[H');
      const inp = this.stdin;
      if (inp.isTTY) { try { inp.setRawMode(true); } catch { /* ignore */ } }
      inp.resume(); if (inp.setEncoding) inp.setEncoding('utf8');
      this.inBuf = ''; this.escTimer = null;
      this._onData = (chunk) => this.feed(chunk);
      inp.on('data', this._onData);
      if (this.out.on) {
        this._onResize = () => this.handleResize(this.out.columns, this.out.rows);
        this.out.on('resize', this._onResize);
      }
    }
    this.forceClear = true;
    this.renderNow();
    this.syncTimers();
    this.slowTimer = setInterval(() => { if (!this.stopped) this.renderNow(); }, 15000);
  }

  /* ── input parser: raw terminal bytes → keys, OSC resize reports ──────── */
  feed(chunk) {
    if (this.stopped) return;
    this.inBuf = (this.inBuf || '') + String(chunk);
    this.parseInput();
  }

  parseInput() {
    if (this.escTimer) { clearTimeout(this.escTimer); this.escTimer = null; }
    let buf = this.inBuf || '';
    const pendingEsc = () => {
      this.inBuf = buf;
      this.escTimer = setTimeout(() => {
        this.escTimer = null;
        const b = this.inBuf; this.inBuf = '';
        if (b === '\x1b') this.onKey('', { name: 'escape' });
        else if (b) { this.inBuf = b; this.parseInput(); }
      }, 40);
    };
    while (buf.length) {
      // Bracketed paste: everything up to ESC[201~ is literal text, newlines
      // included; control bytes inside a paste never trigger shortcuts.
      if (this.pasteBuf !== null && this.pasteBuf !== undefined) {
        const end = buf.indexOf('\x1b[201~');
        if (end < 0) {
          // hold back a trailing partial marker
          const keep = Math.min(buf.length, 5);
          const tail = buf.slice(buf.length - keep);
          const cut = /\x1b(\[?2?0?1?~?)?$/.test(tail) ? buf.length - tail.replace(/.*(\x1b(?:\[(?:2(?:0(?:1)?)?)?)?)$/, '$1').length : 0;
          const take = cut > 0 ? buf.slice(0, buf.length - cut) : buf;
          this.inBuf = buf.slice(take.length);
          const ins = take.replace(/\r\n?/g, '\n');
          if (ins) this.onKey(ins, { name: '', text: ins, paste: true });
          return;
        }
        const ins = buf.slice(0, end).replace(/\r\n?/g, '\n');
        if (ins) this.onKey(ins, { name: '', text: ins, paste: true });
        buf = buf.slice(end + 6);
        this.pasteBuf = null;
        continue;
      }
      if (buf[0] === '\x1b') {
        // OSC 9999 resize report from the console proxy: ESC ] 9999 ; cols ; rows BEL
        let m = /^\x1b\]9999;(\d+);(\d+)(?:\x07|\x1b\\)/.exec(buf);
        if (m) { buf = buf.slice(m[0].length); this.handleResize(parseInt(m[1], 10), parseInt(m[2], 10)); continue; }
        if (buf.startsWith('\x1b]')) { // some other OSC — swallow when complete
          const end = buf.search(/\x07|\x1b\\/);
          if (end < 0) { pendingEsc(); return; }
          buf = buf.slice(end + (buf[end] === '\x1b' ? 2 : 1)); continue;
        }
        // CSI: ESC [ params final
        m = /^\x1b\[([0-9;?]*)([A-Za-z~])/.exec(buf);
        if (m) { buf = buf.slice(m[0].length); this.handleCsi(m[1], m[2]); continue; }
        // SS3: ESC O <letter>
        m = /^\x1bO([A-Za-z])/.exec(buf);
        if (m) { buf = buf.slice(m[0].length); this.handleCsi('', m[1]); continue; }
        if (buf.length === 1) { pendingEsc(); return; }
        if (/^\x1b(\[[0-9;?]*|O)?$/.test(buf)) { pendingEsc(); return; }
        // unknown sequence: drop the ESC and keep the rest
        buf = buf.slice(1); continue;
      }
      const code = buf.charCodeAt(0);
      if (code === 0x0d) { buf = buf.slice(buf[1] === '\n' ? 2 : 1); this.onKey('', { name: 'enter' }); continue; }
      // Ctrl+J (LF without a preceding CR) is a soft newline, not Send.
      if (code === 0x0a) { buf = buf.slice(1); this.onKey('', { name: 'enter', ctrl: true, soft: true }); continue; }
      if (code === 0x09) { buf = buf.slice(1); this.onKey('', { name: 'tab' }); continue; }
      if (code === 0x7f || code === 0x08) { buf = buf.slice(1); this.onKey('', { name: 'backspace' }); continue; }
      if (code >= 1 && code <= 26) { const letter = String.fromCharCode(96 + code); buf = buf.slice(1); this.onKey('', { name: letter, ctrl: true }); continue; }
      if (code < 32) { buf = buf.slice(1); continue; }
      // plain text run (newlines inside a pasted run become soft newlines, not Enter)
      let j = 0;
      while (j < buf.length) { const c = buf.charCodeAt(j); if ((c < 32 && c !== 10) || c === 0x7f) break; j++; }
      const text = buf.slice(0, j).replace(/\r\n?/g, '\n');
      buf = buf.slice(j);
      if (text) this.onKey(text, { name: '', text });
    }
    this.inBuf = buf;
  }

  handleCsi(params, final) {
    const p = String(params || '');
    if (final === '~') {
      const first = parseInt(p.split(';')[0], 10);
      if (first === 200) { this.pasteBuf = ''; return; }
      if (first === 201) { this.pasteBuf = null; return; }
      // xterm modifyOtherKeys: CSI 27 ; mod ; code ~
      if (first === 27) {
        const parts = p.split(';').map((n) => parseInt(n, 10));
        const mod = parts[1] || 1, code = parts[2] || 0;
        if (code === 13 && (mod === 2 || mod === 3 || mod === 4)) { this.onKey('', { name: 'enter', shift: true }); return; }
      }
    }
    // Kitty / CSI-u keyboard protocol: CSI code ; mod u
    if (final === 'u') {
      const parts = p.split(';').map((n) => parseInt(n, 10));
      const rawCode = parts[0], code = Number.isFinite(rawCode) && rawCode > 0 && rawCode <= 0x10ffff ? rawCode : 0;
      const mod = (Number.isFinite(parts[1]) && parts[1] > 0 ? parts[1] : 1) - 1;
      const shift = !!(mod & 1), alt = !!(mod & 2), ctrl = !!(mod & 4);
      if (code === 13) { this.onKey('', { name: 'enter', shift, alt, ctrl }); return; }
      if (code === 9) { this.onKey('', { name: 'tab', shift }); return; }
      if (code === 27) { this.onKey('', { name: 'escape' }); return; }
      if (code === 127 || code === 8) { this.onKey('', { name: 'backspace', alt, ctrl }); return; }
      if (code > 0 && code < 32) {
        // Ctrl+letter arrives as code 1..26; keep the key name ("c", "p", "o"…)
        // so shortcuts such as Ctrl+C / Ctrl+P match the legacy byte path.
        const letter = String.fromCharCode(code + 96);
        this.onKey('', { name: letter, text: '', ctrl: true, alt, shift });
        return;
      }
      if (code >= 32) {
        const ch = String.fromCodePoint(code);
        this.onKey(ctrl ? '' : ch, { name: '', text: ch, ctrl, alt, shift });
        return;
      }
      return;
    }
    const name = final === 'A' ? 'up' : final === 'B' ? 'down' : final === 'C' ? 'right' : final === 'D' ? 'left' :
      final === 'H' ? 'home' : final === 'F' ? 'end' : final === 'Z' ? 'tab' :
      final === '~' ? ({ 1: 'home', 7: 'home', 4: 'end', 8: 'end', 3: 'delete', 5: 'pageup', 6: 'pagedown' }[parseInt(p, 10)] || '') :
      final === 'P' ? 'f1' : '';
    if (name) this.onKey('', { name, shift: final === 'Z' });
  }

  handleResize(cols, rows) {
    const c = Number.isFinite(cols) ? Math.max(20, Math.floor(cols)) : this.cols;
    const r = Number.isFinite(rows) ? Math.max(6, Math.floor(rows)) : this.rows;
    if (c === this._lastCols && r === this._lastRows) return;
    this._lastCols = c; this._lastRows = r;
    this.cols = c; this.rows = r; this.forceClear = true;
    this.renderNow();
  }

  stop() {
    if (this.stopped) return;
    this.stopped = true;
    for (const t of [this.spinTimer, this.slowTimer, this.toastTimer, this.noticeTimer, this.renderTimer]) if (t) { clearInterval(t); clearTimeout(t); }
    for (const t of this.demoTimers) clearTimeout(t);
    if (this.sub) this.sub.close();
    if (this.attachStreams) {
      try { if (this.stdin.isTTY) this.stdin.setRawMode(false); } catch { /* ignore */ }
      try { if (this._onData) { this.stdin.removeListener('data', this._onData); this.stdin.pause(); } } catch { /* ignore */ }
      try { if (this._onResize && this.out.removeListener) this.out.removeListener('resize', this._onResize); } catch { /* ignore */ }
      this.write('\x1b[0m\x1b[?2004l\x1b[?25h\x1b[?1049l');
    }
  }

  quit() { this.stop(); this.onExit(0); }

  /* ── rendering ────────────────────────────────────────────────────────── */
  scheduleRender() {
    if (this.stopped || this.renderTimer) return;
    this.renderTimer = setTimeout(() => { this.renderTimer = null; this.renderNow(); }, 16);
  }

  renderNow() {
    if (this.stopped) return;
    // Before the first real state arrives show an empty live state, never demo
    // data — fabricated accounts and chats would look real on screen.
    const state = this.state || {
      accounts: [], chatHistory: [], conversation: [], settings: { autoSwitch: false, cooldownMinutes: 300 },
      currentId: null, generating: false, switching: null, resetting: null, notice: null, logs: [],
    };
    const frame = renderFrame(state, this.ui, this.cols, this.rows, { now: Date.now(), tick: this.ui.tick });
    if (this.attachStreams) {
      let out = '';
      if (this.forceClear || this.lastAnsi === null || this.lastAnsi.length !== frame.rows.length) {
        const bg = rgb(P.bg);
        out += '\x1b[0;48;2;' + bg[0] + ';' + bg[1] + ';' + bg[2] + 'm\x1b[2J';
        for (let r = 0; r < frame.rows.length; r++) out += '\x1b[' + (r + 1) + ';1H' + frame.rows[r];
      } else {
        for (let r = 0; r < frame.rows.length; r++) {
          if (frame.rows[r] !== this.lastAnsi[r]) out += '\x1b[' + (r + 1) + ';1H' + frame.rows[r];
        }
      }
      if (out) this.write(out);
    }
    this.forceClear = false;
    this.lastAnsi = frame.rows; this.lastPlain = frame.plain; this.lastFrame = frame;
  }

  /* ── toasts ───────────────────────────────────────────────────────────── */
  toast(msg, tone) {
    this.ui.toast = { msg: String(msg), tone: tone || 'warn', at: Date.now() };
    if (this.toastTimer) clearTimeout(this.toastTimer);
    this.toastTimer = setTimeout(() => { this.toastTimer = null; if (this.ui.toast) { this.ui.toast = null; this.renderNow(); } }, 4000);
    this.scheduleRender();
  }

  /* ── input ────────────────────────────────────────────────────────────── */
  onKey(str, key) {
    key = key || {};
    if (key.ctrl && String(key.name || '').toLowerCase() === 'c') return this.onCtrlC();
    if (this.ui.overlay) return this.overlayKey(str, key);
    const name = key.name || '';
    if (key.ctrl && name === 'p') { this.openPalette('command'); return; }
    if (key.ctrl && name === 'o') { this.openPalette('chats'); return; }
    if (key.ctrl && name === 'n') { this.act(() => this.newChat()); return; }
    if (name === 'tab') { this.toggleFocus(); return; }
    if (name === 'pageup') { this.scrollBy(-this.pageStep()); return; }
    if (name === 'pagedown') { this.scrollBy(this.pageStep()); return; }
    // The sidebar gets Esc first so it can hand focus back to the composer;
    // in the composer Esc stops a reply that is still running.
    if (this.ui.focus === 'sidebar') return this.sidebarKey(str, key);
    if (name === 'escape') {
      if (this.busy()) this.act(() => this.stopReply());
      return;
    }
    this.composerKey(str, key);
  }

  pageStep() { return Math.max(3, Math.floor((this.rows - 14) / 2)); }

  scrollBy(delta) {
    const s = this.state;
    if (!s || this.cols < 44 || this.rows < 14) return;
    const ctx = { now: Date.now(), tick: this.ui.tick };
    const M = layoutMetrics(s, this.ui, this.cols, this.rows, ctx);
    const total = buildTranscript(s, M.chatInnerW, ctx).length;
    const maxScroll = Math.max(0, total - M.textH);
    const cur = Math.max(0, Math.min(maxScroll, this.ui.chat.scroll | 0));
    const next = Math.max(0, Math.min(maxScroll, cur + delta));
    this.ui.chat.scroll = next;
    this.ui.chat.stick = next === 0;
    this.scheduleRender();
  }

  toggleFocus() {
    if (this.ui.focus === 'composer') {
      this.ui.focus = 'sidebar';
      this.ui.side.kind = 'chats';
      const chats = (this.state && this.state.chatHistory) || [];
      const idx = chats.findIndex((c) => c.id === this.state.currentChatId);
      this.ui.side.sel = Math.max(0, idx);
    } else this.ui.focus = 'composer';
    this.scheduleRender();
  }

  sideList() {
    const s = this.state || {};
    return this.ui.side.kind === 'accounts' ? (s.accounts || []) : (s.chatHistory || []);
  }

  sidebarKey(str, key) {
    const name = key.name || '';
    const list = this.sideList();
    const side = this.ui.side;
    if (name === 'up' || str === 'k') { side.sel = Math.max(0, (side.sel | 0) - 1); this.scheduleRender(); return; }
    if (name === 'down' || str === 'j') { side.sel = Math.min(Math.max(0, list.length - 1), (side.sel | 0) + 1); this.scheduleRender(); return; }
    if (name === 'left' || name === 'right') {
      if ((name === 'left' && side.kind === 'accounts') || (name === 'right' && side.kind === 'chats')) {
        side.kind = side.kind === 'chats' ? 'accounts' : 'chats';
        side.sel = 0; this.scheduleRender();
      }
      return;
    }
    if (name === 'enter' || name === 'return') {
      const item = list[Math.max(0, side.sel | 0)];
      if (!item) return;
      this.ui.focus = 'composer';
      if (side.kind === 'accounts') {
        if (!item.isCurrent) this.act(() => this.useAccount(item.Id));
        else { this.toast(item.Name + ' is already active.', 'info'); this.scheduleRender(); }
      } else { if (item.id !== this.state.currentChatId) this.act(() => this.restoreChat(item.id)); else this.scheduleRender(); }
      return;
    }
    if (name === 'escape') { this.ui.focus = 'composer'; this.scheduleRender(); return; }
  }

  /* ── composer editing ─────────────────────────────────────────────────── */
  insert(text) {
    const ui = this.ui;
    ui.input = ui.input.slice(0, ui.cursor) + text + ui.input.slice(ui.cursor);
    ui.cursor += text.length;
    this.scheduleRender();
  }

  composerKey(str, key) {
    const ui = this.ui, name = key.name || '';
    const input = ui.input, cur = ui.cursor;
    // Cursor movement and deletion step whole code points, never through the
    // middle of a surrogate pair (emoji and other astral characters).
    const prevCp = (s, i) => {
      if (i <= 0) return 0;
      const lo = s.charCodeAt(i - 1);
      if (lo >= 0xdc00 && lo <= 0xdfff && i >= 2) {
        const hi = s.charCodeAt(i - 2);
        if (hi >= 0xd800 && hi <= 0xdbff) return i - 2;
      }
      return i - 1;
    };
    const nextCp = (s, i) => {
      if (i >= s.length) return s.length;
      const hi = s.charCodeAt(i);
      if (hi >= 0xd800 && hi <= 0xdbff && i + 1 < s.length) {
        const lo = s.charCodeAt(i + 1);
        if (lo >= 0xdc00 && lo <= 0xdfff) return i + 2;
      }
      return i + 1;
    };
    if (name === 'enter' || name === 'return') {
      // Shift+Enter, Ctrl+Enter, Alt+Enter and Ctrl+J insert a soft newline;
      // plain Enter sends.
      if (key.shift || key.ctrl || key.alt || key.meta || key.soft) { this.insert('\n'); return; }
      this.act(() => this.submit()); return;
    }
    if (key.ctrl) {
      const k = name.toLowerCase();
      if (k === 'a') { const p = input.lastIndexOf('\n', cur - 1) + 1; ui.cursor = p; this.scheduleRender(); return; }
      if (k === 'e') { const n = input.indexOf('\n', cur); ui.cursor = n < 0 ? input.length : n; this.scheduleRender(); return; }
      if (k === 'u') { const p = input.lastIndexOf('\n', cur - 1) + 1; ui.input = input.slice(0, p) + input.slice(cur); ui.cursor = p; this.scheduleRender(); return; }
      if (k === 'k') { const n = input.indexOf('\n', cur); ui.input = input.slice(0, cur) + (n < 0 ? '' : input.slice(n)); this.scheduleRender(); return; }
      if (k === 'w') {
        let p = cur; while (p > 0 && /\s/.test(input[p - 1])) p--; while (p > 0 && !/\s/.test(input[p - 1])) p--;
        ui.input = input.slice(0, p) + input.slice(cur); ui.cursor = p; this.scheduleRender(); return;
      }
      if (k === 'l') { this.forceClear = true; this.renderNow(); return; }
      return;
    }
    if (name === 'backspace') {
      if (cur > 0) { const p = prevCp(input, cur); ui.input = input.slice(0, p) + input.slice(cur); ui.cursor = p; this.scheduleRender(); }
      return;
    }
    if (name === 'delete') {
      if (cur < input.length) { const q = nextCp(input, cur); ui.input = input.slice(0, cur) + input.slice(q); this.scheduleRender(); }
      return;
    }
    if (name === 'left') { if (cur > 0) { ui.cursor = prevCp(input, cur); this.scheduleRender(); } return; }
    if (name === 'right') { if (cur < input.length) { ui.cursor = nextCp(input, cur); this.scheduleRender(); } return; }
    if (name === 'home') { ui.cursor = input.lastIndexOf('\n', cur - 1) + 1; this.scheduleRender(); return; }
    if (name === 'end') { const n = input.indexOf('\n', cur); ui.cursor = n < 0 ? input.length : n; this.scheduleRender(); return; }
    if (name === 'up' || name === 'down') {
      if (input.includes('\n')) {
        const before = input.slice(0, cur);
        const lineStart = before.lastIndexOf('\n') + 1;
        const col = strWidth(before.slice(lineStart));
        if (name === 'up') {
          if (lineStart > 0) {
            const prevStart = input.lastIndexOf('\n', lineStart - 2) + 1;
            const prevLine = input.slice(prevStart, lineStart - 1);
            let p = prevStart, seen = 0;
            for (const ch of prevLine) { const w = chWidth(ch); if (seen + w > col) break; seen += w; p += ch.length; }
            ui.cursor = p;
            this.scheduleRender();
          }
        } else {
          const nl = input.indexOf('\n', cur);
          if (nl >= 0) {
            const nextStart = nl + 1;
            const nextEnd = input.indexOf('\n', nextStart) < 0 ? input.length : input.indexOf('\n', nextStart);
            const nextLine = input.slice(nextStart, nextEnd);
            let p = nextStart, seen = 0;
            for (const ch of nextLine) { const w = chWidth(ch); if (seen + w > col) break; seen += w; p += ch.length; }
            ui.cursor = p;
            this.scheduleRender();
          }
        }
        return;
      }
      return this.historyKey(name === 'up' ? -1 : 1);
    }
    if (name === 'tab') { this.toggleFocus(); return; }
    if (name === 'escape') return;
    if (str && !key.ctrl && !key.meta) {
      const clean = str.replace(/\r\n?/g, '\n');
      // ignore stray control characters
      if (/^[\x00-\x1f]+$/.test(clean) && clean !== '\n') return;
      // "/" on an empty composer opens the command palette, same as typing
      // "/" in opencode's prompt. Typing a full command into the filter and
      // pressing Enter runs it as typed.
      if (clean === '/' && !input) { this.openPalette('command'); return; }
      this.insert(clean);
    }
  }

  historyKey(dir) {
    const ui = this.ui, h = ui.hist || [];
    if (!h.length) return;
    if (dir < 0) {
      if (ui.histIdx === -1) { ui.draft = ui.input; ui.histIdx = h.length - 1; }
      else if (ui.histIdx > 0) ui.histIdx--;
      ui.input = h[ui.histIdx]; ui.cursor = ui.input.length;
    } else {
      if (ui.histIdx === -1) return;
      ui.histIdx++;
      if (ui.histIdx >= h.length) { ui.histIdx = -1; ui.input = ui.draft || ''; }
      else ui.input = h[ui.histIdx];
      ui.cursor = ui.input.length;
    }
    this.scheduleRender();
  }

  /* ── speaking to the app ──────────────────────────────────────────────── */
  async refresh() {
    if (this.demo) return;
    try { this.onState(await api(this.port, 'GET', '/api/state')); } catch { /* the stream will catch us up */ }
  }

  /** Run an async action from a key handler; surface failures as a toast. */
  act(fn) {
    Promise.resolve().then(fn).catch((e) => this.toast(e && e.message ? e.message : String(e)));
  }

  async submit() {
    const ui = this.ui;
    const text = String(ui.input || '');
    const trimmed = text.trim();
    if (!trimmed) return;
    if (trimmed.startsWith('/')) {
      ui.hist.push(trimmed); ui.histIdx = -1; ui.draft = '';
      ui.input = ''; ui.cursor = 0;
      this.scheduleRender();
      await this.runSlash(trimmed);
      return;
    }
    if (this.busy()) {
      // Enter while Claude is answering queues the message instead of dropping
      // it; deliver() fires from onState once the reply/switch finishes.
      const more = this.queued ? this.queued + '\n\n' + trimmed : trimmed;
      this.queued = more.slice(-MAX_QUEUED_CHARS);
      ui.hist.push(trimmed); ui.histIdx = -1; ui.draft = '';
      ui.input = ''; ui.cursor = 0;
      this.toast('Queued — sends when the current reply finishes.', 'info');
      this.scheduleRender();
      return;
    }
    ui.hist.push(trimmed); ui.histIdx = -1; ui.draft = '';
    ui.input = ''; ui.cursor = 0;
    await this.deliver(trimmed);
  }

  /** Send one user message to the app (or the demo channel). */
  async deliver(trimmed) {
    const ui = this.ui;
    if (!(this.state.accounts || []).length) { this.toast('No accounts yet — type /add to sign in first.'); return; }
    ui.chat.scroll = 0; ui.chat.stick = true;
    this.scheduleRender();
    if (this.demo) return this.demoSend(trimmed);
    try {
      await api(this.port, 'POST', '/api/chat/send', { text: trimmed, clientId: tuiClientId() });
      await this.refresh();
    } catch (e) {
      // hand the text back so nothing is lost
      if (!this.ui.input) { this.ui.input = trimmed; this.ui.cursor = trimmed.length; }
      this.toast(e.message, 'error');
    }
  }

  async runSlash(text) {
    if (this.demo && !/^\/(help|quit|exit|clear|new|chats|accounts|auto|stop|model|effort|use|login|reset)$/.test(text.split(/\s+/)[0])) {
      this.toast('Demo mode is offline — run `cas` to control the real app.', 'info');
      return;
    }
    const parts = text.trim().split(/\s+/);
    const cmd = parts[0].toLowerCase(), arg = parts.slice(1).join(' ');
    switch (cmd) {
      case '/help': case '/?': this.openPalette('help'); return;
      case '/model': await this.setModel(arg); return;
      case '/effort': await this.setEffort(arg); return;
      case '/new': await this.newChat(); return;
      case '/chats': this.openPalette('chats'); return;
      case '/open': case '/chat': {
        const list = (this.state && this.state.chatHistory) || [];
        const n = parseInt(arg, 10);
        if (!(n >= 1 && n <= list.length)) return this.toast('Usage: /open <number> — see /chats.', 'info');
        await this.restoreChat(list[n - 1].id);
        return;
      }
      case '/accounts': this.openPalette('accounts'); return;
      case '/add': await this.addAccount(arg); return;
      case '/use': if (!arg) { this.openPalette('accounts'); return; } await this.useAccountByName(arg); return;
      case '/login': { if (!arg) { this.openPalette('accounts', { pick: 'login' }); return; } const a = this.findAccount(arg); if (!a) return this.toast('No account matches "' + arg + '" — /accounts lists them.'); await this.loginAccount(a.Id); return; }
      case '/reset': { if (!arg) { this.openPalette('accounts', { pick: 'reset' }); return; } const a = this.findAccount(arg); if (!a) return this.toast('No account matches "' + arg + '" — /accounts lists them.'); await this.resetAccount(a.Id); return; }
      case '/auto': await this.setAuto(arg); return;
      case '/stop': await this.stopReply(); return;
      case '/app': case '/window': await this.openApp(); return;
      case '/clear': this.forceClear = true; this.renderNow(); return;
      case '/quit': case '/exit': this.quit(); return;
      default: this.toast('Unknown command ' + cmd + ' — try /help.');
    }
  }

  findAccount(q) {
    q = String(q || '').trim().toLowerCase();
    if (!q) return null;
    const list = (this.state && this.state.accounts) || [];
    return list.find((a) => a.Id === q) || list.find((a) => a.Name.toLowerCase() === q) || list.find((a) => a.Name.toLowerCase().startsWith(q)) || list.find((a) => String(a.Email || '').toLowerCase().includes(q)) || null;
  }

  /* ── actions ──────────────────────────────────────────────────────────── */
  async newChat() {
    if (this.busy()) return this.toast('Wait for the current reply to finish first.');
    if (this.state && !(this.state.conversation || []).length && !this.state.currentChatId) return;
    if (this.demo) { this.state.conversation = []; this.state.currentChatId = null; this.ui.chat.scroll = 0; this.ui.chat.stick = true; this.demoNotice('info', 'New chat', 'Started a fresh conversation.'); return; }
    await api(this.port, 'POST', '/api/chat/new', {}, API_SLOW_MS);
    this.ui.chat.scroll = 0; this.ui.chat.stick = true;
    await this.refresh();
  }

  async restoreChat(id) {
    if (this.busy()) { this.toast('Wait for the current reply to finish first.'); return; }
    if (this.demo) { this.ui.chat.scroll = 0; this.ui.chat.stick = true; this.scheduleRender(); return; }
    await api(this.port, 'POST', '/api/chat/restore', { id }, API_SLOW_MS);
    this.ui.chat.scroll = 0; this.ui.chat.stick = true;
    await this.refresh();
  }

  async sendMessage(text) {
    if (this.busy()) { this.toast('Claude is still answering — press Esc to stop, or wait a moment.'); return; }
    if (this.demo) return this.demoSend(text);
    await api(this.port, 'POST', '/api/chat/send', { text, clientId: tuiClientId() });
    await this.refresh();
  }

  async stopReply() {
    if (!this.busy()) { this.toast('Nothing is running right now.', 'info'); return; }
    if (this.demo) { this.state.generating = false; this.state.phase = ''; this.ui.toast = null; this.syncTimers(); this.scheduleRender(); return; }
    try { await api(this.port, 'POST', '/api/chat/stop', {}); this.toast('Stopping…', 'info'); } catch (e) { this.toast(e.message); }
  }

  async openApp() {
    if (this.demo) return this.toast('Demo mode is offline.', 'info');
    await api(this.port, 'POST', '/api/shell/open', {});
  }

  async useAccount(id) {
    if (this.demo) return this.toast('Demo mode is offline — run `cas` to control the real app.', 'info');
    const a = (this.state.accounts || []).find((x) => x.Id === id);
    const name = a ? a.Name : 'the account';
    this.toast('Switching to ' + name + '…', 'info');
    try {
      const r = await api(this.port, 'POST', '/api/accounts/' + encodeURIComponent(id) + '/use', {}, API_SLOW_MS);
      await this.refresh();
      // The server opens a sign-in window instead of switching when the
      // account needs a login; claiming "Now using …" there was a lie.
      if (r && r.login) this.toast('Sign-in window opened for ' + name + ' — finish in the browser, then /use ' + name + '.', 'info');
      else if (r && r.already) this.toast(name + ' is already active and live.', 'info');
      else this.toast('Now using ' + name + '.', 'ok');
    } catch (e) { this.toast(e.message, 'error'); }
  }

  async useAccountByName(arg) {
    const a = this.findAccount(arg);
    if (!a) return this.toast('No account matches "' + arg + '" — /accounts lists them.');
    if (a.isCurrent) return this.toast(a.Name + ' is already active.', 'info');
    await this.useAccount(a.Id);
  }

  async loginAccount(id) {
    if (this.demo) return this.toast('Demo mode is offline — run `cas` to control the real app.', 'info');
    const a = (this.state.accounts || []).find((x) => x.Id === id);
    try { await api(this.port, 'POST', '/api/accounts/' + encodeURIComponent(id) + '/login', {}, API_SLOW_MS); await this.refresh(); this.toast('Sign-in window opened for ' + (a ? a.Name : 'the account') + ' — finish in the browser.', 'info'); }
    catch (e) { this.toast(e.message, 'error'); }
  }

  async resetAccount(id) {
    if (this.demo) return this.toast('Demo mode is offline — run `cas` to control the real app.', 'info');
    const a = (this.state.accounts || []).find((x) => x.Id === id);
    try { await api(this.port, 'POST', '/api/accounts/' + encodeURIComponent(id) + '/reset', {}, API_SLOW_MS); await this.refresh(); this.toast((a ? a.Name : 'Account') + ': limit flag cleared — it will be checked again.', 'ok'); }
    catch (e) { this.toast(e.message, 'error'); }
  }

  /* ── model + effort preference ────────────────────────────────────────── */
  async setModel(arg) {
    const raw = String(arg || '').trim();
    if (!raw) { this.openPalette('models'); return; }
    const list = modelChoices(this.state);
    const cur = ((this.state && this.state.settings) || {}).modelPreference || 'default';
    const pick = matchChoice(list, raw, true);
    if (!pick) { this.toast('Unknown model "' + raw + '" — type /model to pick from the list.'); return; }
    const label = pick === 'default' ? 'Claude default' : pick;
    if (pick === cur) { this.toast('Model is already ' + label + '.'); return; }
    await this.savePreference('modelPreference', pick, 'Model set to ' + label);
  }

  async setEffort(arg) {
    const raw = String(arg || '').trim();
    if (!raw) { this.openPalette('effort'); return; }
    const list = effortChoices(this.state);
    const cur = ((this.state && this.state.settings) || {}).effortPreference || 'default';
    const pick = matchChoice(list, raw, true);
    if (!pick) { this.toast('Unknown effort "' + raw + '" — use low, medium, high, extra, max or default.'); return; }
    const label = pick === 'default' ? 'Claude default' : pick;
    if (pick === cur) { this.toast('Effort is already ' + label + '.'); return; }
    await this.savePreference('effortPreference', pick, 'Effort set to ' + label);
  }

  async savePreference(key, value, msg) {
    if (!this.state) this.state = {};
    if (!this.state.settings) this.state.settings = {};
    if (this.demo) { this.state.settings[key] = value; this.toast(msg + ' (demo).', 'ok'); return; }
    // Optimistic local echo so the toolbar reflects the pick immediately; the
    // next SSE state is the source of truth if the app rejects the value.
    const prev = this.state.settings[key];
    this.state.settings[key] = value;
    this.scheduleRender();
    try {
      await api(this.port, 'POST', '/api/settings', { [key]: value });
      await this.refresh();
      this.toast(msg + ' — applies to new replies.', 'ok');
    } catch (e) {
      this.state.settings[key] = prev;
      this.scheduleRender();
      this.toast(e.message, 'error');
    }
  }

  async addAccount(arg) {
    if (this.demo) { this.toast('Demo mode is offline.', 'info'); return; }
    const parts = String(arg || '').split(/\s+/).filter(Boolean);
    let type = 'claude';
    if (parts.length > 1 && /^(claude|google)$/i.test(parts[parts.length - 1])) type = parts.pop().toLowerCase();
    const name = parts.join(' ').slice(0, 80) || ('Account ' + ((this.state.accounts || []).length + 1));
    this.toast('Opening a sign-in window for ' + name + '…', 'info');
    try {
      await api(this.port, 'POST', '/api/accounts', { Name: name, Type: type }, API_SLOW_MS);
      await this.refresh();
      this.toast('Added ' + name + ' — finish signing in in the browser window.', 'ok');
    } catch (e) { this.toast(e.message, 'error'); }
  }

  async setAuto(arg) {
    if (this.demo) return;
    const a = String(arg || '').trim().toLowerCase();
    // A typo must not silently toggle auto-switch either way.
    if (a && !/^(on|off|0|1|true|false|yes|no|toggle)$/.test(a)) return this.toast('Usage: /auto [on|off]', 'warn');
    const cur = !!(this.state.settings && this.state.settings.autoSwitch);
    let on;
    if (!a || a === 'toggle') on = !cur;
    else on = /^(on|1|true|yes)$/.test(a);
    try { await api(this.port, 'POST', '/api/settings', { autoSwitch: on }); await this.refresh(); this.toast('Auto-switch ' + (on ? 'on' : 'off') + '.', 'ok'); }
    catch (e) { this.toast(e.message, 'error'); }
  }

  /* ── overlay (palette / help / confirm) ───────────────────────────────── */
  openPalette(type, opts) {
    this.ui.overlay = { type, query: '', sel: 0, ...(opts || {}) };
    this.ui.chat.scroll = this.ui.chat.scroll | 0;
    this.scheduleRender();
  }

  closeOverlay() { this.ui.overlay = null; this.lastOverlayKey = ''; this.scheduleRender(); }

  confirmDialog(opts) {
    this.ui.overlay = { type: 'confirm', title: opts.title || 'Confirm', message: opts.message || '', yesLabel: opts.yesLabel || 'Confirm', noLabel: opts.noLabel || 'Cancel', onYes: opts.onYes };
    this.scheduleRender();
  }

  overlayKey(str, key) {
    const ov = this.ui.overlay, name = key.name || '';
    if (ov.type === 'confirm') {
      if (name === 'escape' || name === 'enter' || name === 'return' || str === 'n' || str === 'N') { this.closeOverlay(); return; }
      if (str === 'y' || str === 'Y') { const fn = ov.onYes; this.closeOverlay(); if (fn) this.act(fn); }
      return;
    }
    if (name === 'escape') { this.closeOverlay(); return; }
    if (name === 'enter' || name === 'return') {
      const items = paletteItems(ov, this.state, { now: Date.now() });
      const it = items[Math.max(0, Math.min(items.length - 1, ov.sel | 0))];
      if (!it || it.muted || it.key) { this.closeOverlay(); return; }
      this.closeOverlay();
      if (it.chatId) { this.act(() => this.restoreChat(it.chatId)); return; }
      if (it.accountId) {
        const acc = ((this.state && this.state.accounts) || []).find((a) => a.Id === it.accountId);
        if (ov.pick === 'login') { this.act(() => this.loginAccount(it.accountId)); return; }
        if (ov.pick === 'reset') { this.act(() => this.resetAccount(it.accountId)); return; }
        if (acc && acc.isCurrent) { this.toast(acc.Name + ' is already active.', 'info'); return; }
        this.act(() => this.useAccount(it.accountId)); return;
      }
      if (it.cmd) {
        if (/[\[<]/.test(it.cmd)) {
          const base = it.cmd.replace(/\s*[\[<].*$/, '');
          this.ui.focus = 'composer';
          this.ui.input = base + ' '; this.ui.cursor = this.ui.input.length;
          this.scheduleRender();
        } else this.act(() => this.runSlash(it.cmd));
      }
      return;
    }
    const items = paletteItems(ov, this.state, { now: Date.now() });
    const count = Math.max(1, items.length);
    if (name === 'up' || (key.ctrl && name === 'p')) { ov.sel = (Math.max(0, ov.sel | 0) - 1 + count) % count; this.scheduleRender(); return; }
    if (name === 'down' || (key.ctrl && name === 'n')) { ov.sel = ((ov.sel | 0) + 1) % count; this.scheduleRender(); return; }
    if (name === 'pageup') { ov.sel = Math.max(0, (ov.sel | 0) - 5); this.scheduleRender(); return; }
    if (name === 'pagedown') { ov.sel = Math.min(count - 1, (ov.sel | 0) + 5); this.scheduleRender(); return; }
    if (name === 'backspace') { ov.query = String(ov.query || '').slice(0, -1); ov.sel = 0; this.scheduleRender(); return; }
    if (str && !key.ctrl && !key.meta) {
      const clean = str.replace(/[\x00-\x1f]/g, '');
      if (!clean) return;
      ov.query = (ov.query || '') + clean; ov.sel = 0; this.scheduleRender();
    }
  }

  onCtrlC() {
    const now = Date.now();
    if (now - this.lastCtrlC < 1500) { this.quit(); return; }
    this.lastCtrlC = now;
    if (this.busy() && !this.demo) { this.act(() => this.stopReply()); this.toast('Stopping the reply — press Ctrl+C again to quit.', 'info'); return; }
    this.toast('Press Ctrl+C again to quit.', 'info');
  }

  /* ── demo mode ────────────────────────────────────────────────────────── */
  demoNotice(kind, title, body) {
    const id = (this.state.notice ? this.state.notice.id : 0) + 1;
    this.state.notice = { id, kind, title, body, at: Date.now() };
    this.lastNoticeId = id;
    this.armNoticeTimer();
    this.scheduleRender();
  }

  demoSend(text) {
    const s = this.state, now = Date.now();
    const uid = 'd' + now;
    s.conversation.push({ id: uid, role: 'user', text, ts: now });
    s.generating = true; s.phase = 'thinking.';
    const aid = 'd' + (now + 1);
    const msg = { id: aid, role: 'assistant', text: '', ts: now, streaming: true, accountName: 'Backup' };
    s.conversation.push(msg);
    this.syncTimers(); this.scheduleRender();
    const words = DEMO_REPLY.split(/(\s+)/);
    let i = 0;
    const step = () => {
      if (this.stopped) return;
      i += 1;
      msg.text = words.slice(0, i).join('');
      if (i < words.length) { this.demoTimers.push(setTimeout(step, 28)); return; }
      msg.streaming = false; s.generating = false; s.phase = '';
      this.doneIds.add(aid);
      this.demoNotice('done', 'Done - Backup finished answering', '');
      this.chime('done');
      this.flushQueue();
      this.syncTimers(); this.renderNow();
    };
    this.demoTimers.push(setTimeout(step, 450));
  }
}
/* ════════════════════════════════════════════════════════════════════════════
 *  CLI
 * ════════════════════════════════════════════════════════════════════════════ */
const USAGE = `Claude Switcher — terminal interface

  cas [options]

Options:
  --plain            line mode: read lines from stdin, print the conversation
  --demo             run the interface with sample data (no app needed)
  --port <n>         local app port (default 8787, or SWITCHER_PORT)
  --no-animations    disable spinner and streaming caret animation
  --no-color         plain text output without colour
  --no-bell          do not ring the terminal bell on swaps and replies
  --snapshot <file>  render one frame to a file and exit (testing)
  --cols <n> --rows <n>  frame size for --snapshot
  --state <demo|empty|busy|switching|palette|help|chats|accounts>
                     state to draw for --snapshot
  --help, --version

Inside the interface: /help lists every command, "/" or Ctrl+P opens the
command palette, /model and /effort pick the model and thinking effort,
Ctrl+O reopens a past conversation, Tab browses chats and accounts, PgUp/PgDn
scroll, Esc stops a reply or closes a dialog.
`;

function parseArgs(argv) {
  // cas.exe reports the console size through CAS_COLS / CAS_ROWS; --cols and
  // --rows override them (snapshots, tests).
  const envCols = parseInt(process.env.CAS_COLS, 10), envRows = parseInt(process.env.CAS_ROWS, 10);
  const o = {
    plain: false, demo: false, snapshot: null,
    cols: envCols > 0 ? envCols : 108, rows: envRows > 0 ? envRows : 32,
    color: null, state: 'demo', help: false, version: false, port: null, animations: true, bell: true, query: '',
  };
  const takesValue = new Set(['--snapshot', '--cols', '--rows', '--state', '--port', '--query']);
  const bad = (msg) => { if (!o.error) o.error = msg; };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    // A value flag must be followed by a real value: `--port --demo` must not
    // swallow `--demo`, and a bare `--snapshot` must not silently launch the TUI.
    const next = () => {
      const v = argv[i + 1];
      if (v === undefined || (v.startsWith('-') && v.length > 1)) { bad('Missing value for ' + a); return null; }
      i++;
      return v;
    };
    if (a === '--plain') o.plain = true;
    else if (a === '--demo') o.demo = true;
    else if (a === '--help' || a === '-h' || a === '/?') o.help = true;
    else if (a === '--version' || a === '-V') o.version = true;
    else if (a === '--no-color') o.color = false;
    else if (a === '--no-animations') o.animations = false;
    else if (a === '--no-bell') o.bell = false;
    else if (takesValue.has(a)) {
      const v = next();
      if (v === null) continue;
      if (a === '--snapshot') o.snapshot = v;
      else if (a === '--state') o.state = v || o.state;
      else if (a === '--query') o.query = v;
      else if (a === '--cols') { const n = parseInt(v, 10); if (n > 0) o.cols = n; else bad('Invalid value for --cols: ' + v); }
      else if (a === '--rows') { const n = parseInt(v, 10); if (n > 0) o.rows = n; else bad('Invalid value for --rows: ' + v); }
      else if (a === '--port') { const n = parseInt(v, 10); if (Number.isInteger(n) && n >= 1 && n <= 65535) o.port = n; else bad('Invalid value for --port: ' + v); }
    }
    else if (a === '--') break;
    // Unknown arguments are ignored safely (existing behaviour).
  }
  return o;
}

/** Build the state + ui for a named --snapshot state. */
function snapshotScene(name, now, query) {
  const s = demoState(now);
  const ui = { input: '', cursor: 0, focus: 'composer', side: { kind: 'chats', sel: 0 }, overlay: null, chat: { scroll: 0, stick: true }, conn: 'demo', tick: 3 };
  switch (name) {
    case 'empty': {
      s.accounts = []; s.chatHistory = []; s.conversation = []; s.currentChatId = null; s.notice = null; s.settings.autoSwitch = true;
      break;
    }
    case 'noaccounts': {
      s.accounts = []; s.chatHistory = []; s.conversation = []; s.currentChatId = null; s.notice = null;
      break;
    }
    case 'busy': {
      s.accounts[0].Status = 'ready'; s.accounts[0].LimitedUntil = null; s.accounts[0].view = { state: 'ready' };
      s.notice = null;
      s.conversation = s.conversation.slice(0, 2);
      s.conversation.push({ id: 'm3', role: 'user', text: 'Also make sure errors come back as JSON instead of HTML.', ts: now - 4000 });
      s.conversation.push({ id: 'm4', role: 'assistant', accountName: 'Main', streaming: true, ts: now - 3000, text: "Good call. I'll wrap every failure path in a small helper:\n\n```js\nconst fail = (res, code, message) => res.status(code).json({ error: message });\n```\n\nThen each `catch` block becomes a single `fail(res, 500, ...)` call, and the S3 abort callback maps to" });
      s.generating = true; s.phase = 'thinking.';
      break;
    }
    case 'switching': {
      s.generating = false; s.switching = { from: 'a1', to: 'a2', stage: 'Opening Backup' };
      s.accounts[1].isCurrent = true; s.accounts[0].isCurrent = false; s.currentId = 'a2';
      s.notice = null;
      break;
    }
    case 'palette': {
      ui.overlay = { type: 'command', query: query || '', sel: 0 };
      break;
    }
    case 'help': {
      ui.overlay = { type: 'help', query: '', sel: 0 };
      break;
    }
    case 'chats': {
      ui.overlay = { type: 'chats', query: query || '', sel: 1 };
      break;
    }
    case 'accounts': {
      ui.overlay = { type: 'accounts', query: query || '', sel: 1 };
      break;
    }
    case 'confirm': {
      ui.overlay = { type: 'confirm', title: 'Start a new chat?', message: 'This conversation stays in your chat history, so nothing is lost.', yesLabel: 'Start new chat', noLabel: 'Cancel' };
      break;
    }
    case 'typing': {
      ui.input = 'Can you also add a retry with exponential backoff when the S3 upload fails midway?'; ui.cursor = ui.input.length;
      break;
    }
    case 'toast': {
      ui.toast = { msg: 'Claude is still answering — press Esc to stop, or wait a moment.', tone: 'warn', at: now };
      break;
    }
    default: break;
  }
  return { state: s, ui };
}

function writeSnapshot(opts, now) {
  const scene = snapshotScene(opts.state, now, opts.query);
  const prevColor = COLOR;
  if (opts.color === false) COLOR = false;
  const frame = renderFrame(scene.state, scene.ui, opts.cols, opts.rows, { now, tick: 3 });
  COLOR = prevColor;
  const text = opts.color === false ? frame.plain.join('\n') : frame.rows.join('\n');
  require('fs').writeFileSync(opts.snapshot, text + '\n', 'utf8');
  return frame;
}

function main(argv) {
  const opts = parseArgs(argv || process.argv.slice(2));
  if (opts.error) { process.stderr.write('cas: ' + opts.error + '\n'); process.exit(2); }
  if (opts.help) { process.stdout.write(USAGE); return 0; }
  if (opts.version) { process.stdout.write('cas ' + TUI_VERSION + ' (Claude Switcher terminal)\n'); return 0; }
  if (opts.color === false) COLOR = false;
  else if (process.env.NO_COLOR) COLOR = false;
  const port = opts.port || APP_PORT;
  if (opts.snapshot) { writeSnapshot(opts, Date.now()); return 0; }
  // cas.exe proxies the console: stdin/stdout are pipes, size arrives via env
  // and later as OSC 9999 reports (see feed()).
  const proxied = process.env.CAS_TUI === '1';
  const interactive = proxied || (!!process.stdout.isTTY && !!process.stdin.isTTY && typeof process.stdout.columns === 'number');
  if (opts.plain || (!interactive && !opts.demo)) {
    runPlain(port, { out: process.stdout, in: process.stdin, demo: !!opts.demo }).catch((e) => { process.stderr.write('cas: ' + (e && e.message ? e.message : e) + '\n'); process.exit(1); });
    return null;
  }
  if (opts.demo && !interactive) {
    // Piped demo: print one frame so scripts and CI can inspect the interface.
    // Escape codes only when a console is on the other end of the pipe (cas.exe).
    const scene = snapshotScene(opts.state, Date.now(), opts.query);
    const frame = renderFrame(scene.state, scene.ui, opts.cols, opts.rows, { now: Date.now(), tick: 3 });
    const consoleOut = COLOR && (!!process.stdout.isTTY || process.env.CAS_TTY === '1');
    process.stdout.write(frameToString(frame, consoleOut) + '\n');
    return null;
  }
  const app = new TuiApp({
    port, demo: opts.demo && !opts.plain, animations: opts.animations, bell: opts.bell,
    cols: parseInt(process.env.CAS_COLS, 10) || undefined, rows: parseInt(process.env.CAS_ROWS, 10) || undefined,
    onExit: (code) => { try { if (process.stdin.isTTY) process.stdin.setRawMode(false); } catch { /* ignore */ } process.exit(code || 0); },
  });
  // Restore the terminal (raw mode, alt screen, cursor) on every exit path,
  // including a closed console window or SIGTERM from the launcher.
  let exiting = false;
  const shutdown = (code) => {
    if (exiting) return;
    exiting = true;
    try { app.stop(); } catch { /* ignore */ }
    try { if (process.stdin.isTTY) process.stdin.setRawMode(false); } catch { /* ignore */ }
    process.exit(code || 0);
  };
  process.once('SIGINT', () => shutdown(130));
  process.once('SIGTERM', () => shutdown(143));
  process.once('SIGHUP', () => shutdown(129));
  if (process.platform === 'win32') process.once('SIGBREAK', () => shutdown(130));
  process.once('uncaughtException', (e) => { try { app.stop(); } catch { /* ignore */ } process.stderr.write('cas: ' + (e && e.stack ? e.stack : e) + '\n'); shutdown(1); });
  process.once('unhandledRejection', (e) => { try { app.stop(); } catch { /* ignore */ } process.stderr.write('cas: ' + (e && e.stack ? e.stack : e) + '\n'); shutdown(1); });
  app.start().catch((e) => { try { app.stop(); } catch { /* ignore */ } process.stderr.write('cas: ' + (e && e.message ? e.message : e) + '\n'); shutdown(1); });
  return app;
}

module.exports = {
  renderFrame, frameToString, buildTranscript, buildSidebar, buildComposerContent, buildHeader, buildStatusRow,
  buildBanner, bannerSpec, bannerKindOf: noticeBannerKind,
  mdLines, mdInline, wrapRuns, clipRuns, fitRuns, alignLR, sliceCols, overlayRuns, overlayBlock, boxRows,
  strWidth, chWidth, stripAnsi, emitRow, run, withBase, sgr, mix, P, COLOR,
  statusOf, shortStatus, untilText, fmtSpan, fmtWhen, fmtClock, phaseLabel,
  paletteItems, snapshotScene, demoState, parseArgs, COMMANDS, SHORTCUTS, TuiApp, runPlain,
  writeSnapshot, main, USAGE, spinner,
};

if (require.main === module) main(process.argv.slice(2));
