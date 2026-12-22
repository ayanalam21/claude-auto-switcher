'use strict';
// Reset-time parsing + building the continuation prompt that gets sent on the new account.

const LIMIT_LINE_RE = /(you(?:'ve| have)?\s*(?:reached|hit)\s+(?:your|the)\s+(?:usage |message |daily |weekly |5-hour |session )?limit|(?:usage|message|rate) limit reached|you(?:'re| are)\s+out of (?:extra )?usage|claude ai usage limit reached|limit reached[\s·\-–—]+resets?)/i;

/**
 * Try to work out when the limit lifts from the page text.
 * Returns a Date or null.
 */
function parseReset(text, now = new Date()) {
  if (!text) return null;

  // Claude Code style: "Claude AI usage limit reached|1734567890"
  let m = /usage limit reached\|(\d{10,13})/.exec(text);
  if (m) {
    const n = Number(m[1]);
    return new Date(n < 1e12 ? n * 1000 : n);
  }

  // "Resets in 2 hr 15 min" / "resets in 45 minutes" / "resets in 3h"
  m = /resets?\s+in\s+(?:(\d+)\s*(?:h|hr|hrs|hour|hours))?\s*(?:(\d+)\s*(?:m|min|mins|minute|minutes))?/i.exec(text);
  if (m && (m[1] || m[2])) {
    const ms = ((Number(m[1]) || 0) * 60 + (Number(m[2]) || 0)) * 60000;
    if (ms > 0) return new Date(now.getTime() + ms);
  }

  // "Resets at 3:00 PM" / "resets 3pm" / "resets at 15:00" /
  // "Your free messages return tomorrow at 4:00 AM"
  m = /(?:resets?\s+(?:at\s+)?|returns?\s+(tomorrow\s+)?(?:at\s+)?)(\d{1,2})(?::(\d{2}))?\s*(am|pm)?\b/i.exec(text);
  if (m) {
    const tomorrow = !!m[1];
    const h = Number(m[2]);
    const min = Number(m[3] || 0);
    const ampm = m[4] ? m[4].toLowerCase() : null;
    if (h <= 23 && min <= 59) {
      const candidates = [];
      if (ampm) {
        if (h >= 1 && h <= 12) {
          let hh = h % 12;
          if (ampm === 'pm') hh += 12;
          candidates.push([hh, min]);
        }
      } else if (h >= 13) {
        candidates.push([h, min]);
      } else {
        candidates.push([h, min], [h + 12, min]);
      }
      let best = null;
      for (const [hh, mm] of candidates) {
        const d = new Date(now);
        d.setHours(hh, mm, 0, 0);
        if (tomorrow) d.setDate(d.getDate() + 1);
        else if (d.getTime() <= now.getTime()) {
          // A banner that still says "resets at 3:00 PM" a few seconds after
          // 3:00 must mean "now", not tomorrow. Only roll forward when the
          // clock time is genuinely in the past (e.g. overnight).
          if (now.getTime() - d.getTime() > 15 * 60000) d.setDate(d.getDate() + 1);
        }
        if (!best || d.getTime() < best.getTime()) best = d;
      }
      if (best) return best;
    }
  }
  return null;
}

const isLimitNoise = (text) => LIMIT_LINE_RE.test(text || '') && (text || '').length < 400;

/**
 * Build the single message that restores context on the new account.
 * transcript: { messages: [{role:'user'|'assistant', text}] }
 */
function buildHandoff(transcript, settings) {
  let msgs = (transcript && Array.isArray(transcript.messages) ? transcript.messages : [])
    .filter((x) => x && typeof x.text === 'string' && x.text.trim().length)
    .map((x) => ({ role: x.role === 'user' ? 'user' : 'assistant', text: x.text.trim() }));

  // Drop trailing limit/error notices that got scraped as assistant messages.
  while (msgs.length && msgs[msgs.length - 1].role === 'assistant' && isLimitNoise(msgs[msgs.length - 1].text)) {
    msgs.pop();
  }

  let pending = null;
  if (msgs.length && msgs[msgs.length - 1].role === 'user') pending = msgs.pop();

  const format = (list) => list.map((x) => (x.role === 'user' ? 'User: ' : 'Assistant: ') + x.text).join('\n\n');

  const cut = (s, max) => {
    if (s.length <= max) return s;
    let i = s.length - max;
    // Never split a surrogate pair (emoji etc.) at the cut.
    const code = s.charCodeAt(i);
    if (code >= 0xdc00 && code <= 0xdfff) i++;
    return s.slice(i);
  };

  const set = settings || {};
  let transcriptText = format(msgs);
  const rawLimit = Number(set.handoffChars);
  const limit = Number.isFinite(rawLimit) ? Math.max(2000, rawLimit) : 30000;
  if (transcriptText.length > limit) {
    const marker = '[... earlier messages truncated ...]\n\n';
    transcriptText = marker + cut(transcriptText, Math.max(0, limit - marker.length));
  }
  if (!transcriptText) transcriptText = '(no earlier messages)';

  // Single-pass token substitution: values (transcript, pending request) that
  // happen to contain {{request}} / {{transcript}} must not be substituted again.
  const fill = (template, map) => String(template || '').replace(/\{\{(request|transcript)\}\}/g, (m, key) => (
    Object.prototype.hasOwnProperty.call(map, key) ? map[key] : m
  ));

  const requestText = pending
    ? fill(set.requestPendingPrompt, { request: pending.text })
    : set.requestNonePrompt;

  const body = fill(set.handoffPrompt, {
    transcript: transcriptText,
    request: pending ? pending.text : '',
  });

  return { text: (body + '\n\n' + requestText).trim(), pending, messageCount: msgs.length };
}

module.exports = { parseReset, buildHandoff, isLimitNoise };
